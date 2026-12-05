// 晨间简报（morning brief）—— 第②步「主动」：定时汇总他眼前的事，生成一份给他看。
//
// 借鉴 Anthropic Claude Duet 的 morning brief：每早一份、只报不做、可溯源、可关。
// 只借机制，不借「自作主张」——
//
// 四条红线：
//   1. **只报不做**。这里只读现有数据（plan / goal / calendar / dream），产出一段文字。
//      绝不在简报里触发任何工具、动作、审批。要「做」是第③步 forecast 的事，且另走闸门。
//   2. **每条都带依据**。条目写明来自哪（目标/日程/任务/作息）和原始事实，
//      他能查「你凭什么这么说」，不做黑箱判断。
//   3. **只用真实数据、不编造**。没有来源就不写那一段；所有输入读失败就当空。
//   4. **失败静默 + 幂等**。材料为空跳过；当天已有不覆盖；模型没接上用模板渲染。
//
// 本文件只做纯函数与编排，不碰中枢、不碰总线、不碰模型实例。接线在 hub/index.js。

import { readFile, writeFile, mkdir, access } from 'node:fs/promises';
import path from 'node:path';

export const SOURCES = Object.freeze(['goal', 'calendar', 'plan', 'dream']);

export function dateKey(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

const sameDay = (a, b) => a && b
  && a.getFullYear() === b.getFullYear()
  && a.getMonth() === b.getMonth()
  && a.getDate() === b.getDate();

const hhmm = (d) => `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;

// 优先级：越靠前越该先看。给排序用，不改内容。
export const PRIORITY = Object.freeze({ overdue: 0, today: 1, due: 2, active: 3, plan: 4, routine: 5 });

/**
 * 把各来源的原始数据收成「条目」数组（纯函数，可单测）。
 * 每条：{ key, priority, source, title, detail, evidence }
 *   source   来源名（goal/calendar/plan/dream）
 *   title    短标题
 *   detail   给他看的一句话
 *   evidence 原始事实（可溯源，不加工成结论）
 *
 * inputs 形状（都由 hub 侧传进来，读失败传空）：
 *   goals: { overdue:[], due:[], active:[] }  —— 每项 { id, title, status, dueAt }
 *   calendar: [ { start:Date|string, end, allDay, summary, location } ]  —— 今天/明天的
 *   plan: { title, total, done, step:{text,status} } | null
 *   routine: [ { day, summary } ]  —— sleep dream 的最近作息
 *   now: Date
 */
export function collectItems(inputs = {}) {
  const items = [];
  const now = inputs.now instanceof Date ? inputs.now : new Date();
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const tomorrow = new Date(today.getTime() + 86_400_000);

  const goalList = (arr, key, prio, label) => {
    for (const g of (Array.isArray(arr) ? arr : [])) {
      const title = String(g?.title ?? '').trim().slice(0, 60);
      if (!title) continue;
      items.push({
        key: `${key}:${String(g?.id ?? title)}`,
        priority: prio,
        source: 'goal',
        title: `${label}：${title}`,
        detail: label === '过期目标' ? `「${title}」已经过了期限，要不要收个尾？` : `目标「${title}」该看一眼了。`,
        evidence: `目标 ${String(g?.id ?? '')} 状态=${String(g?.status ?? '')}${g?.dueAt ? ` 期限=${new Date(g.dueAt).toISOString()}` : ''}`,
      });
    }
  };
  goalList(inputs.goals?.overdue, 'overdue', PRIORITY.overdue, '过期目标');
  goalList(inputs.goals?.due, 'due', PRIORITY.due, '该看的目标');

  // 日历：只挑今天、明天的，按开始时间。
  for (const e of (Array.isArray(inputs.calendar) ? inputs.calendar : [])) {
    let s = e?.start;
    if (typeof s === 'string' || typeof s === 'number') s = new Date(s);
    if (!(s instanceof Date) || Number.isNaN(s.getTime())) continue;
    const isToday = sameDay(s, today);
    const isTomorrow = sameDay(s, tomorrow);
    if (!isToday && !isTomorrow) continue;
    const when = e?.allDay ? '全天' : hhmm(s);
    const name = String(e?.summary ?? '(无标题)').trim().slice(0, 60);
    items.push({
      key: `cal:${when}:${name}`,
      priority: isToday ? PRIORITY.today : PRIORITY.due,
      source: 'calendar',
      title: `${isToday ? '今天' : '明天'} ${when}：${name}`,
      detail: `${isToday ? '今天' : '明天'} ${when} 有「${name}」${e?.location ? `，在 ${String(e.location).slice(0, 30)}` : ''}。`,
      evidence: `日程 start=${s.toISOString()} allDay=${!!e?.allDay} summary=${name}`,
    });
  }

  // 当前任务表：未完成的那一步。
  const plan = inputs.plan;
  if (plan && typeof plan === 'object' && plan.step && String(plan.step.text ?? '').trim()) {
    const step = String(plan.step.text).trim().slice(0, 80);
    items.push({
      key: `plan:${String(plan.title ?? '')}:${String(plan.step.i ?? '')}`,
      priority: PRIORITY.plan,
      source: 'plan',
      title: `手上的事：${String(plan.title ?? '').slice(0, 30)}`,
      detail: `「${String(plan.title ?? '').slice(0, 30)}」还没做完，下一步是「${step}」。`,
      evidence: `任务 ${String(plan.title ?? '')} 进度 ${Number(plan.done) || 0}/${Number(plan.total) || 0} 下一步#${String(plan.step.i ?? '')}=${step} 状态=${String(plan.step.status ?? '')}`,
    });
  }

  // 作息最近一条：只作背景，不催、不判断。
  const recent = (Array.isArray(inputs.routine) ? inputs.routine : [])
    .filter((d) => d?.summary)
    .sort((a, b) => String(a?.day ?? '').localeCompare(String(b?.day ?? '')));
  if (recent.length) {
    const last = recent[recent.length - 1];
    const summary = String(last.summary).replace(/\s+/g, ' ').slice(0, 100);
    items.push({
      key: `routine:${String(last.day ?? '')}`,
      priority: PRIORITY.routine,
      source: 'dream',
      title: '你最近的状态',
      detail: `你昨天${summary.startsWith('你') ? summary.slice(1) : summary}`,
      evidence: `作息档案 ${String(last.day ?? '')}：${summary}`,
    });
  }

  items.sort((a, b) => a.priority - b.priority || String(a.key).localeCompare(String(b.key)));
  return items;
}

export const BRIEF_SYSTEM = [
  '把下面的条目写成一小段晨间问候，像清晨顺口跟他提几句今天的事。',
  '只用给出的条目，不许编造任何没写在这里的事情、时间、心情。',
  '每条只说一次，先说重要的；语气平和，不催促、不命令。第一人称是我，称呼他为你。',
  '不要分点列表、不要标题、不要日期；控制在三四句以内。',
].join('\n');

/** 给模型的提示词：条目 + 溯源都要给，但要求只输出问候正文。 */
export function buildBriefPrompt({ items = [], now } = {}) {
  const lines = (Array.isArray(items) ? items : []).map((it, i) => {
    const p = `P${Number(it.priority) || 0}`;
    return `${i + 1}. [${p}/${it.source}] ${it.detail}（依据：${it.evidence}）`;
  });
  lines.push('', '写成三四句晨间问候，只许用上面的事实，不许加别的事。');
  return lines.join('\n');
}

// 读模型输出：取前几行非空文字，压到 480 字内，去掉「简报/早上好：」这类前缀。
export function parseBriefText(raw) {
  const text = String(raw ?? '').trim();
  if (!text) return '';
  const lines = text.split(/\r?\n/).map((s) => s.trim()).filter(Boolean).slice(0, 6);
  return lines.join('\n').replace(/^(早上好|晨间简报|简报|好吧|好的)[：:，,\s]*/, '').slice(0, 480).trim();
}

/** 模板渲染（模型没接上时用）：只列条目正文，不加工。 */
export function templateBrief({ items = [], now } = {}) {
  const arr = Array.isArray(items) ? items : [];
  if (!arr.length) return '';
  const d = now instanceof Date ? now : new Date();
  const head = `早上好，${d.getMonth() + 1}月${d.getDate()}日。`;
  return `${head}\n${arr.map((it) => it.detail).join('\n')}`.slice(0, 480);
}

// 可溯源文本：给「为什么这么报」用，工具 view 可返回。
export function renderEvidence(items = []) {
  return (Array.isArray(items) ? items : [])
    .map((it, i) => `${i + 1}. [${it.source}] ${it.title}\n   依据：${it.evidence}`)
    .join('\n');
}

// —— 编排器 ——
export function makeBriefer({
  dir,
  now = () => Date.now(),
  generate = null,          // (args) => string；没接上用模板渲染
  collect = async () => ({}), // () => inputs（goal/calendar/plan/routine）
  maxChars = 480,
  log = () => {},
  readText = (p) => readFile(p, 'utf8'),
  writeJson = async (p, obj) => { await mkdir(path.dirname(p), { recursive: true }); await writeFile(p, `${JSON.stringify(obj, null, 2)}\n`, 'utf8'); },
} = {}) {
  if (!dir) throw new Error('晨间简报需要 dir');

  async function exists(day) {
    try { await access(path.join(dir, `${day}.json`)); return true; } catch { return false; }
  }

  async function latest() {
    try { return JSON.parse(await readText(path.join(dir, 'latest.json'))); } catch { return null; }
  }

  async function view({ includeEvidence = false } = {}) {
    const row = await latest();
    if (!row?.text) return { ok: true, text: '', day: row?.day ?? '' };
    let text = String(row.text);
    // latest 是给上下文用的小快照（不含 items）；要依据就读当天完整档案。
    if (includeEvidence) {
      let full = row;
      try { full = JSON.parse(await readText(path.join(dir, `${String(row.day)}.json`))) ?? row; } catch { /* 退回快照 */ }
      if (Array.isArray(full?.items)) text = `${text}\n\n【依据】\n${renderEvidence(full.items)}`;
    }
    return { ok: true, text, day: String(row.day ?? ''), generatedAt: row.generatedAt };
  }

  // 生成某天的简报。只报不做：这里只读、只写自己的档案，绝不触发任何工具。
  async function run({ day = '', force = false } = {}) {
    const key = day || dateKey(new Date(Number(now())));
    if (!force && await exists(key)) return { ok: false, skipped: 'already', day: key };

    let inputs = {};
    try { inputs = (await collect()) ?? {}; } catch (err) {
      log('warn', `晨间简报：材料没取全，用能取到的（${String(err?.message ?? err)}）`);
    }
    // 注入 now，让 collectItems 判断「今天/明天」用的是这次整理的时间。
    const items = collectItems({ ...inputs, now: new Date(Number(now())) });
    if (!items.length) return { ok: false, skipped: 'empty', day: key };

    const fallback = templateBrief({ items, now: new Date(Number(now())) });
    let text = fallback;
    let byModel = false;
    if (typeof generate === 'function') {
      try {
        const out = parseBriefText(await generate({ system: BRIEF_SYSTEM, prompt: buildBriefPrompt({ items }), maxTokens: 320 }));
        if (out && out.length >= 8) { text = out; byModel = true; }
      } catch (err) {
        log('warn', `晨间简报：模型没接上，用模板（${String(err?.message ?? err)}）`);
      }
    }
    text = text.slice(0, Number(maxChars) || 480);

    const row = {
      version: 1, day: key, generatedAt: new Date(Number(now())).toISOString(),
      text, byModel, items,
    };
    await writeJson(path.join(dir, `${key}.json`), row);
    await writeJson(path.join(dir, 'latest.json'), { day: key, updatedAt: row.generatedAt, text, byModel });
    log('info', `晨间简报：${key}（${items.length} 条，${byModel ? '模型' : '模板'}，只报不做）`);
    return { ok: true, day: key, text, count: items.length, byModel, items };
  }

  return { run, view, latest, exists, dir, collectItems, renderEvidence };
}

export default makeBriefer;
