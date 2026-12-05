// 轻量计划 / 断点保存 —— 2026-11-24
//
// 为什么需要：原生 tool calling 让「一步能做对」，但「多步做完一件事」还需要一个
// 落在磁盘上的进度表。Chat history 是流水账，不是任务状态；goal 是长期目标，
// 不是「这一次要做的 5 步」。这里补的是中间那一层：一次任务一张表，关掉壳/崩溃
// 之后还能 `plan_next` 接着做。
//
// 设计约束：
//   1. 只有模型能改步骤状态，但**完成权在人**：plan_done 只是标记「我提议完成了」，
//      要不要真的收尾仍由现有审批闸门决定（跟 goal 的 PROPOSED 一个口径）。
//   2. 落盘走统一 store（原子写 + 备份），不自己写文件。
//   3. 一个会话一张活动表：新任务开新表时，旧表归档、不覆盖。
//   4. 纯数据模块，不 import 中枢任何东西，方便单测。

import { randomUUID } from 'node:crypto';

const STATUSES = Object.freeze(['todo', 'doing', 'done', 'blocked']);
export { STATUSES };

const now = () => new Date().toISOString();

export function createPlanStore({ readJson, writeJson, maxSteps = 20 } = {}) {
  if (typeof readJson !== 'function' || typeof writeJson !== 'function') {
    throw new Error('createPlanStore 需要 readJson / writeJson');
  }

  // 内部形状：{ active: {id,title,session,steps,createdAt,updatedAt}, history: [...] }
  let db = { active: null, history: [] };
  let loaded = false;

  async function load() {
    if (loaded) return db;
    const raw = await readJson().catch(() => null);
    if (raw && typeof raw === 'object') {
      db = {
        active: raw.active && typeof raw.active === 'object' ? raw.active : null,
        history: Array.isArray(raw.history) ? raw.history.slice(-20) : [],
      };
    }
    loaded = true;
    return db;
  }

  async function save() {
    await writeJson(db);
  }

  function view(p) {
    if (!p) return null;
    return {
      id: p.id,
      title: p.title,
      session: p.session ?? 'desktop',
      createdAt: p.createdAt,
      updatedAt: p.updatedAt,
      steps: (p.steps ?? []).map((s) => ({ i: s.i, text: s.text, status: s.status, note: s.note ?? '' })),
    };
  }

  return {
    STATUSES,

    // 列全部（活动表 + 历史摘要）
    async list() {
      await load();
      return {
        active: view(db.active),
        history: db.history.map((p) => ({
          id: p.id, title: p.title, doneAt: p.doneAt,
          archivedReason: p.archivedReason ?? '', note: p.note ?? '',
          steps: (p.steps ?? []).length,
        })),
      };
    },

    async active(session = null) {
      await load();
      if (!db.active) return null;
      if (session && db.active.session && db.active.session !== session) return null;
      return view(db.active);
    },

    // 新建一张表。同一会话已有活动表就归档（不丢），新表接管。
    async create({ title, steps = [], session = 'desktop' } = {}) {
      await load();
      const cleanTitle = String(title ?? '').trim().slice(0, 200);
      if (!cleanTitle) throw Object.assign(new Error('缺 title'), { code: 'BAD_PLAN' });
      const items = (Array.isArray(steps) ? steps : [])
        .map(String)
        .map((s) => s.trim())
        .filter(Boolean)
        .slice(0, maxSteps)
        .map((s, i) => ({ i: i + 1, text: s.slice(0, 300), status: 'todo', note: '' }));
      if (!items.length) throw Object.assign(new Error('至少给一步'), { code: 'BAD_PLAN' });

      if (db.active) {
        db.history.push({ ...db.active, doneAt: now(), archivedReason: 'replaced' });
        db.history = db.history.slice(-20);
      }
      db.active = {
        id: `plan_${randomUUID().slice(0, 8)}`,
        title: cleanTitle,
        session: String(session ?? 'desktop'),
        steps: items,
        createdAt: now(),
        updatedAt: now(),
      };
      await save();
      return view(db.active);
    },

    // 更新某一步状态；i 是 1-based，跟给模型看的序号一致。
    async step({ i, status, note = '' } = {}) {
      await load();
      if (!db.active) throw Object.assign(new Error('没有活动计划'), { code: 'NO_PLAN' });
      const idx = Number(i);
      const row = (db.active.steps ?? []).find((s) => s.i === idx);
      if (!row) throw Object.assign(new Error(`没有第 ${idx} 步`), { code: 'BAD_STEP' });
      const st = String(status ?? '').trim();
      if (!STATUSES.includes(st)) throw Object.assign(new Error(`状态只能是 ${STATUSES.join('/')}`), { code: 'BAD_STATUS' });
      row.status = st;
      if (note) row.note = String(note).slice(0, 200);
      db.active.updatedAt = now();
      await save();
      return view(db.active);
    },

    // 下一步：跳过 done，返回第一个 todo/doing；全做完返回 null。
    // 这是断点恢复的核心 —— 崩溃后一句 plan_next 就知道从哪接。
    async next({ session = null } = {}) {
      await load();
      if (!db.active) return null;
      if (session && db.active.session && db.active.session !== session) return null;
      const pending = (db.active.steps ?? []).find((s) => s.status !== 'done');
      const done = (db.active.steps ?? []).filter((s) => s.status === 'done').length;
      return {
        planId: db.active.id,
        title: db.active.title,
        total: db.active.steps.length,
        done,
        step: pending ? { ...pending } : null,
        finished: !pending,
      };
    },

    // 提议完成：把活动表归档。返回摘要给模型，实际是否收尾仍由审批闸门决定。
    async finish({ note = '' } = {}) {
      await load();
      if (!db.active) throw Object.assign(new Error('没有活动计划'), { code: 'NO_PLAN' });
      const done = view(db.active);
      const row = { ...done, doneAt: now(), archivedReason: 'finished', note: String(note ?? '').slice(0, 200) };
      db.history.push(row);
      db.history = db.history.slice(-20);
      db.active = null;
      await save();
      return { ok: true, plan: row };
    },

    // 放弃：也归档，标注 aborted
    async abort({ note = '' } = {}) {
      await load();
      if (!db.active) return { ok: true, aborted: false };
      db.history.push({ ...db.active, doneAt: now(), archivedReason: 'aborted', note: String(note ?? '').slice(0, 200) });
      db.history = db.history.slice(-20);
      db.active = null;
      await save();
      return { ok: true, aborted: true };
    },
  };
}
