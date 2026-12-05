// 事件环 —— V2 T4.4 的「接入事件」半边（Phase 5）
//
// 之前上下文里只有「她记得什么」（记忆）与「他在做什么」（目标），没有「刚才发生了什么」。
// 这一层订阅总线，留最近 N 条**对说话有用**的事件：
//   action  —— 有结果的动作（终态才留），带 origin（谁发起的）
//   notice  —— 她自己发过的提醒/通知（标题是固定词的，改用正文）
//   session —— 他切到了哪个应用（**合并**：每隔一两秒就一份快照，不合并会把环冲满）
// metric / stream 不进上下文：那是仪表盘用的，塞进提示词只会稀释。
//
// 例外（2026-11-15）：**`env.*` 的 metric** 进「环境」小账本，不进事件环。
//   推演：天气这种「现在外面的世界是什么样」是回答问题必需的事实（「晚上要带伞吗」），
//   但它每半小时刷一次，进事件环会把 action/notice 挤掉。所以单独按 id 留**最新一条**。
//   约定：适配器想让某个 metric 进上下文，把 id 写成 `env.<域>.<量>` 就行 ——
//   核心不认识任何具体适配器的名字。

const KEEP = new Set(['action', 'notice', 'session']);
const ACTION_TERMINAL = ['done', 'failed', 'cancelled', 'unknown', 'timeout'];
const SESSION_COALESCE_MS = 10 * 60_000;   // 同一应用十分钟内只留一条
const SESSION_MAX = 8;                      // 环里最多 8 条 session，防挤掉 action/notice
const FIXED_NOTICE_TITLES = new Set(['灵溪', '便笺']);   // 这些标题没有信息量，改用 text

export class EventRing {
  #ring = [];
  #env = new Map();     // `env.*` 的 metric：id → 最新一条
  #cap;
  #unsub = null;
  #bus;
  #keep;

  constructor({ bus, cap = 80, keep = KEEP } = {}) {
    this.#bus = bus;
    this.#cap = Math.max(1, Number(cap) || 80);
    this.#keep = keep;
    if (bus?.subscribe) {
      this.#unsub = bus.subscribe((ev) => this.#onEvent(ev));
    }
  }

  #onEvent(ev) {
    if (!ev || !ev.type) return;
    // env.*：只留最新一条，不进事件环
    if (ev.type === 'metric' && String(ev.payload?.id ?? '').startsWith('env.')) {
      const p = ev.payload ?? {};
      this.#env.set(String(p.id), {
        id: String(p.id),
        label: String(p.label ?? ''),
        value: p.value,
        unit: String(p.unit ?? ''),
        level: String(p.level ?? 'ok'),
        ts: Number(ev.ts ?? Date.now()),
      });
      return;
    }
    if (!this.#keep.has(ev.type)) return;
    const payload = ev.payload ?? {};
    // action 只留终态：pending/executing 是过程噪音
    if (ev.type === 'action' && !ACTION_TERMINAL.includes(String(payload.state ?? ''))) return;

    const ts = Number(ev.ts ?? Date.now());
    if (ev.type === 'session') {
      const key = String(payload.id ?? payload.kind ?? '');
      // 合并：同一应用十分钟内只更新那一条，不再追加
      for (let i = this.#ring.length - 1; i >= 0; i--) {
        const e = this.#ring[i];
        if (e.type !== 'session') continue;
        if (String(e.payload.id ?? e.payload.kind ?? '') === key && ts - e.ts <= SESSION_COALESCE_MS) {
          e.ts = ts;
          e.payload = { ...payload };
          return;
        }
      }
      const sessionCount = this.#ring.filter((e) => e.type === 'session').length;
      if (sessionCount >= SESSION_MAX) {
        const idx = this.#ring.findIndex((e) => e.type === 'session');
        if (idx >= 0) this.#ring.splice(idx, 1);
      }
    }

    this.#ring.push({
      type: ev.type,
      ts,
      source: String(ev.source ?? ''),
      payload: structuredClone(payload),
    });
    if (this.#ring.length > this.#cap) this.#ring.splice(0, this.#ring.length - this.#cap);
  }

  // 环境小账本：`env.*` 的最新值（时间正序按 id 排，不按时间 —— 上下文里要稳定）
  environment({ now = Date.now(), maxAgeMs = 3 * 3600_000 } = {}) {
    return [...this.#env.values()]
      .filter((e) => now - e.ts <= maxAgeMs)
      .sort((a, b) => a.id.localeCompare(b.id))
      .map((e) => ({ ...e }));
  }

  // 最近的事件（时间正序：老的在前）。since 是毫秒时间窗。
  // limit=0 就是「不要」，别被 Math.max 兜成 1（与 selectHistory 的 limit:0 语义对齐）
  recent({ limit = 6, since = 0, kinds = null } = {}) {
    const n = Number(limit);
    if (n === 0) return [];
    const take = Number.isFinite(n) && n > 0 ? Math.floor(n) : 6;
    const kindsSet = kinds ? new Set(kinds) : null;
    return this.#ring
      .filter((e) => (since ? e.ts >= since : true))
      .filter((e) => (kindsSet ? kindsSet.has(e.type) : true))
      .slice(-take)
      .map((e) => structuredClone(e));
  }

  size() { return this.#ring.length; }

  stop() {
    try { this.#unsub?.(); } catch { /* 已经退了 */ }
    this.#unsub = null;
    this.#ring = [];
    this.#env.clear();
  }
}

function hhmm(ts) {
  try {
    const d = new Date(ts);
    return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  } catch { return ''; }
}

function lineOf(e) {
  const p = e.payload ?? {};
  if (e.type === 'action') {
    const what = String(p.label ?? p.id ?? '一件事').slice(0, 40);
    const st = String(p.state ?? '');
    const mine = String(p.origin ?? '') === 'brain';   // 只有 brain 发起的才算「她做的」
    const tail = st === 'done' ? '做成了' : (st === 'failed' ? '没做成' : st);
    return `- ${hhmm(e.ts)} ${mine ? '我刚' : '有一个动作'}「${what}」${tail}${mine ? '' : '（不是我发起的）'}`;
  }
  if (e.type === 'notice') {
    const title = String(p.title ?? '').slice(0, 30);
    const text = String(p.text ?? '').slice(0, 40);
    // 固定标题（「灵溪」「便笺」）没有信息量，改用正文
    const label = (title && !FIXED_NOTICE_TITLES.has(title)) ? title : text;
    if (!label) return null;
    return `- ${hhmm(e.ts)} 我发过一条提醒：「${label}」`;
  }
  if (e.type === 'session') {
    const id = String(p.id ?? p.channel ?? '').slice(0, 30);
    return id ? `- ${hhmm(e.ts)} 他切到了 ${id}` : null;
  }
  return null;
}

// 拼成上下文里的一小段：「刚才发生的事」，最多三条、两小时内
export function buildEventBlock(events = [], { now = Date.now(), maxAgeMs = 2 * 3600_000, max = 3 } = {}) {
  const list = (Array.isArray(events) ? events : [])
    .filter((e) => e && Number(e.ts ?? 0) > 0)
    .filter((e) => now - Number(e.ts) <= maxAgeMs)
    .slice(-max);
  const lines = list.map(lineOf).filter(Boolean);
  if (!lines.length) return '';
  return ['【刚才发生的事】', ...lines].join('\n');
}

// 拼成上下文里的一小段：「现在的环境」—— 只有 env.* 的 metric 会走到这里
export function buildEnvBlock(entries = [], { max = 8 } = {}) {
  const list = (Array.isArray(entries) ? entries : []).filter((e) => e && e.label !== '');
  const lines = list.slice(0, Math.max(1, Number(max) || 8)).map((e) => {
    const value = `${e.value ?? ''}${e.unit ?? ''}`.trim();
    return `- ${e.label}：${value || '—'}`;
  });
  if (!lines.length) return '';
  return ['【现在的环境】', ...lines].join('\n');
}
