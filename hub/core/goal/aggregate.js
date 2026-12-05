// Goal 聚合 —— V2 T4.3（Phase 4）
//
// 目标不是记忆的一个分类字段，是独立领域对象（计划 §Phase 4 / P4）。
// 它有自己的状态机：
//
//   PROPOSED → CONFIRMED → ACTIVE → { PAUSED, COMPLETED, ABANDONED, EXPIRED }
//
// 一条硬规矩：**模型只能提（PROPOSED / 进度建议），不能确认、不能完成、不能放弃。**
// 「她认为他在准备考试」永远停在 PROPOSED，得他点头才进 CONFIRMED。
//
// 这个文件只放「形状 + 转移规则」，不碰文件、不碰中枢。

import { randomUUID } from 'node:crypto';

export const STATUS = Object.freeze({
  PROPOSED: 'PROPOSED',
  CONFIRMED: 'CONFIRMED',
  ACTIVE: 'ACTIVE',
  PAUSED: 'PAUSED',
  COMPLETED: 'COMPLETED',
  ABANDONED: 'ABANDONED',
  EXPIRED: 'EXPIRED',
});

export const TERMINAL = Object.freeze([STATUS.COMPLETED, STATUS.ABANDONED, STATUS.EXPIRED]);

// 谁能触发哪些转移。'user' 是他本人（壳/菜单/他说一句都算）；'hub' 只用于系统到期；
// 'brain' / 'model' 只能提目标与进度，不能改状态。
// 转移表用**无原型**对象：普通对象字面量的原型是 Object.prototype，
// `op:'toString'/'constructor'` 这类继承属性会穿过 `!map[key]` 守卫，
// 把 status 写成一个函数（复核 Phase4-3-3 #1，可达）。
const TRANSITIONS = Object.assign(Object.create(null), {
  [STATUS.PROPOSED]: { confirm: STATUS.CONFIRMED, abandon: STATUS.ABANDONED },
  [STATUS.CONFIRMED]: { activate: STATUS.ACTIVE, abandon: STATUS.ABANDONED, expire: STATUS.EXPIRED },
  [STATUS.ACTIVE]: { pause: STATUS.PAUSED, complete: STATUS.COMPLETED, abandon: STATUS.ABANDONED, expire: STATUS.EXPIRED },
  [STATUS.PAUSED]: { resume: STATUS.ACTIVE, complete: STATUS.COMPLETED, abandon: STATUS.ABANDONED, expire: STATUS.EXPIRED },
});

// 哪些 op 只有用户能做（模型一条都不行）
const USER_ONLY = new Set(['confirm', 'activate', 'pause', 'resume', 'complete', 'abandon']);

export class GoalError extends Error {
  constructor(message, code) {
    super(message);
    this.name = 'GoalError';
    this.code = code;
  }
}

function clamp01(n, dflt = 0.5) {
  const x = Number(n);
  if (!Number.isFinite(x)) return dflt;
  return Math.min(1, Math.max(0, x));
}

export function isModelSource(by) {
  const s = String(by ?? '').toLowerCase();
  return s === 'brain' || s === 'model' || s === 'llm';
}

// 合法的来源声明。**没有默认值**：调用方必须说清是谁在操作，
// 漏传一律拒 —— 否则「模型只能提」这条规矩就靠每个调用方记得声明（复核 #6）。
export const SOURCES = Object.freeze(['user', 'hub', 'system', 'brain', 'model', 'llm']);

export function normalizeSource(by) {
  const s = String(by ?? '').trim().toLowerCase();
  if (!s) throw new GoalError('必须声明来源（by）——不许默认成用户', 'BAD_SOURCE');
  if (!SOURCES.includes(s)) throw new GoalError(`不认识的来源：${by}`, 'BAD_SOURCE');
  return s;
}

function numOrNull(v) {
  if (v == null || v === '') return null;
  const n = Number(v);
  if (Number.isFinite(n)) return n;
  const p = Date.parse(String(v));
  return Number.isFinite(p) ? p : null;
}

export function createGoal({
  title, detail = '', source = 'user', priority = 0.5, dueAt = null, checkAt = null, by = null, now = Date.now(),
} = {}) {
  const t = String(title ?? '').replace(/\s+/g, ' ').trim().slice(0, 200);
  if (!t) throw new GoalError('目标要有内容', 'EMPTY_TITLE');
  const src = normalizeSource(by);
  return {
    id: randomUUID(),
    title: t,
    detail: String(detail ?? '').slice(0, 500),
    source: String(source ?? 'user').slice(0, 40),   // 落盘是整条快照，来源不许无限长（复核 #8）
    status: STATUS.PROPOSED,
    priority: clamp01(priority, 0.5),
    progress: 0,
    dueAt: numOrNull(dueAt),
    checkAt: numOrNull(checkAt),
    createdAt: now,
    updatedAt: now,
    confirmedAt: null,
    closedAt: null,
    revisions: [{ at: now, action: 'created', by: src, note: '' }],
  };
}

// 唯一的转移入口：不合法就抛，别让调用方自己改 status
export function applyTransition(goal, op, { by, note = '', now = Date.now(), progress, nextCheckAt = null } = {}) {
  if (!goal) throw new GoalError('没有这个目标', 'NO_GOAL');
  const src = normalizeSource(by);
  const key = String(op ?? '');
  // 终态不许再动（进度也不行：复核 #7）
  if (TERMINAL.includes(goal.status)) {
    throw new GoalError(`目标已经是终态（${goal.status}），不能再动`, 'TERMINAL');
  }
  // 进度建议：模型也能提（这是「提」，不是「确认」），但只动 progress，
  // 而且要排在终态检查之后 —— 已关闭的目标不许被改回去。
  if (key === 'progress') {
    const p = clamp01(progress, goal.progress);
    goal.progress = p;
    goal.updatedAt = now;
    goal.revisions.push({ at: now, action: 'progress', by: src, note: String(note).slice(0, 200), progress: p });
    return goal;
  }
  // 「看一眼」：把 checkAt 推到下次（或清掉），并记 nudgedAt —— 不改状态。
  // nudgedAt 是给「过期目标」用的：过期的判据是 dueAt，那个字段创建后不改，
  // 光推 checkAt 压不住它，会永远占住主动行为的「按目标说」分支（复核 Phase4-全量 #1）。
  if (key === 'checked') {
    if (isModelSource(src)) throw new GoalError('模型不能改目标的检查时间', 'MODEL_CANNOT_TRANSITION');
    const next = numOrNull(nextCheckAt);
    goal.checkAt = next;
    goal.nudgedAt = now;
    goal.updatedAt = now;
    goal.revisions.push({ at: now, action: 'checked', by: src, note: String(note).slice(0, 200), nextCheckAt: next });
    return goal;
  }
  if (isModelSource(src)) {
    throw new GoalError('模型不能确认、暂停或完成用户的目标（只能提）', 'MODEL_CANNOT_TRANSITION');
  }
  const from = goal.status;
  // 不认识的 status（坏数据、旧版本枚举、半行修复残留）不能当成「终态」含糊过去：
  // 那样所有 op 都抛 TERMINAL，目标永久卡死且理由错（复核 Phase4-4 #6）。
  if (!Object.prototype.hasOwnProperty.call(TRANSITIONS, from)) {
    throw new GoalError(`目标状态不认识：${from}（只能确认过一次再动）`, 'BAD_STATUS');
  }
  const map = TRANSITIONS[from];
  if (!map) throw new GoalError(`目标已经是终态（${from}），不能再动`, 'TERMINAL');
  if (!map[key]) throw new GoalError(`${from} 不能 ${key}`, 'BAD_TRANSITION');
  // 双保险：只认转移表**自己的**键（防 Object.prototype 上的同名属性）
  if (!Object.prototype.hasOwnProperty.call(map, key)) {
    throw new GoalError(`${from} 不能 ${key}`, 'BAD_TRANSITION');
  }
  if (USER_ONLY.has(key) && src !== 'user') {
    throw new GoalError('这个操作只有用户能做', 'USER_ONLY');
  }
  if (key === 'expire' && !['user', 'hub', 'system'].includes(src)) {
    throw new GoalError('到期只能由系统或用户触发', 'USER_ONLY');
  }
  goal.status = map[key];
  goal.updatedAt = now;
  if (key === 'confirm') goal.confirmedAt = now;
  if (TERMINAL.includes(goal.status)) goal.closedAt = now;
  goal.revisions.push({ at: now, action: key, by: src, note: String(note).slice(0, 200) });
  return goal;
}

// 该检查的目标（T4.6 主动行为会用它；这里先只提供判据）
export function isCheckDue(goal, now = Date.now()) {
  if (!goal || TERMINAL.includes(goal.status)) return false;
  if (goal.status === STATUS.PROPOSED) return false;   // 没被确认的，不去打扰他
  return Number(goal.checkAt ?? 0) > 0 && Number(goal.checkAt) <= now;
}

// 已经过了期限还开着的（PROPOSED 不算：没被确认的目标不提醒他）
// 注意：这里**不**排除「刚提过的」。dueAt 创建后不可变，过期目标会一直在；
// 要不要跳过刚提过的，由调用方用 wasNudgedRecently(goal, now, withinMs) 决定（见 hub/life.js）。
export function isOverdue(goal, now = Date.now()) {
  if (!goal || TERMINAL.includes(goal.status)) return false;
  if (goal.status === STATUS.PROPOSED) return false;
  return Number(goal.dueAt ?? 0) > 0 && Number(goal.dueAt) < now;
}

export function wasNudgedRecently(goal, now = Date.now(), withinMs = 0) {
  const at = Number(goal?.nudgedAt ?? 0);
  return at > 0 && now - at < withinMs;
}
