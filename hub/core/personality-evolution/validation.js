// 人格验证：跨时间 / 跨情境 / 矛盾检测 / 分类门槛 —— V2 T8.4–T8.7
//
// 这一层回答「这条候选够不够格变成她的一部分」。它**不做批准**（§16.3：起步全部人工），
// 只给出 validated / rejected + 依据，让人去点那一下。
//
// 数字都是初值、可配置（§16.3 要求「门槛值必须可配置，不写死」）：
//
//   类别            最少独立证据   最短跨度   情境数
//   preference           3          14 天     不限
//   trait                5          28 天     不限
//   thinking_style       8          28 天     ≥2
//   value               10          56 天     ≥2
//   identity         永远人工（不做自动门槛）
//   expression_style     5          28 天     不限
//
// 另外三条（全部是硬条件）：
//   · 新鲜度：最新一条证据距现在 ≤7 天；与最短跨度**同时满足**，不是取其一；
//   · 外部证据 ≤50% 且不计入最少条数（evidence.js 已经挡住超限）；
//   · Identity / Value 不得采用外部证据（evidence.js 挡）。
//
// 置信度公式（T8.7 文档化）：
//   0.35 + 0.05×min(独立证据,10) + 0.10×min(1, 跨度/门槛跨度) + 0.05×(情境达标) + 0.05×(外部证据≥2 且 ≤50% 的一半)
//   − 0.12×每条有效矛盾
//   截到 [0, 0.99]；低于 0.6 阻止更新并留痕。
//   **模型自评（modelConfidence）不参与这个公式**（§16.3）。
//
// ⚠️ G7 前只算「机制完成」：decision.calibrated 恒为 false —— 真实数据上的门槛生效与校准要等 G7（§16.2 数据依赖标注）。

import { EvolutionError, classifyScope } from './candidate.js';
import { summarize } from './evidence.js';

export const FRESH_DAYS = 7;
export const MIN_CONFIDENCE = 0.6;

export const THRESHOLDS = Object.freeze({
  preference: { min: 3, spanDays: 14, contexts: 0 },
  trait: { min: 5, spanDays: 28, contexts: 0 },
  thinking_style: { min: 8, spanDays: 28, contexts: 2 },
  value: { min: 10, spanDays: 56, contexts: 2 },
  identity: { manualOnly: true },
  self_model: { min: 8, spanDays: 28, contexts: 2 },
  expression_style: { min: 5, spanDays: 28, contexts: 0 },
});

export function thresholdsFor(category, overrides = {}) {
  const base = THRESHOLDS[category] ?? THRESHOLDS.trait;
  return { ...base, ...(overrides?.[category] ?? {}) };
}

export function computeConfidence({ evidence, thresholds = {}, conflicts = 0 } = {}) {
  const s = evidence;
  const spanTarget = Number(thresholds.spanDays) || 28;
  const spanFactor = Math.min(1, (Number(s.spanDays) || 0) / spanTarget);
  const contextsOk = thresholds.contexts ? (Number(s.contexts) || 0) >= thresholds.contexts : true;
  const externalBonus = s.outside >= 2 && s.externalRatio <= 0.5 ? 0.05 : 0;
  const raw = 0.35
    + 0.05 * Math.min(Number(s.independent) || 0, 10)
    + 0.10 * spanFactor
    + (contextsOk ? 0.05 : 0)
    + externalBonus
    - 0.12 * Math.max(0, Number(conflicts) || 0);
  return Math.round(Math.max(0, Math.min(0.99, raw)) * 1000) / 1000;
}

// 矛盾检测（T8.6）：证据里引用的 Claim 在认知图里有没有「有效」的 CONTRADICTS 邻居
export function detectConflicts(candidate, cognition) {
  const refs = (candidate?.evidence ?? []).filter((e) => e.kind === 'claim' && !e.external);
  const conflicts = [];
  for (const e of refs) {
    let nb = null;
    try { nb = cognition?.neighbors?.(e.ref) ?? null; } catch { nb = null; }
    for (const other of nb?.CONTRADICTS ?? []) {
      if (other?.invalidated) continue;       // 失效的对端不算有效矛盾
      conflicts.push({ claimRef: e.ref, against: other.id, text: other.text ?? '' });
    }
  }
  return conflicts;
}

/**
 * 评估一条候选。返回 decision：
 *   { status:'validated'|'rejected'|'needs_approval', confidence, checks, reasons, conflicts, calibrated:false }
 * 不修改候选（除了建议的 scope），落盘与状态转移由 store 层做。
 */
export function evaluate(candidate, { now = Date.now(), cognition = null, thresholds = {}, minConfidence = MIN_CONFIDENCE } = {}) {
  if (!candidate) throw new EvolutionError('没有候选', 'NO_CANDIDATE');
  // now 允许传函数（测试用 now: () => clock）：统一成毫秒
  const at = typeof now === 'function' ? Number(now()) : Number(now);
  const th = thresholdsFor(candidate.category, thresholds);
  const ev = summarize(candidate, { now: at });
  // 证据里引用的主张如果已经失效（记忆被删/被撤），这条不能再算独立证据。
  // 2026-11-15 审核：原来只看「文件里有没有这条证据」，不看它指向的 Claim 还活着没有。
  let deadClaims = 0;
  if (cognition?.listClaims) {
    const live = new Map(cognition.listClaims().map((c) => [String(c.id), c]));
    for (const e of candidate.evidence ?? []) {
      if (e.kind !== 'claim') continue;
      const c = live.get(String(e.ref));
      if (!c || c.invalidatedAt) deadClaims += 1;
    }
  }
  if (deadClaims) {
    ev.independent = Math.max(0, ev.independent - deadClaims);
    ev.inside = Math.max(0, ev.inside - deadClaims);
  }
  const reasons = [];
  const checks = {};

  if (th.manualOnly || candidate.category === 'identity' || candidate.category === 'value') {
    // 永远人工：不自动验证，但把证据摘要给它
    return {
      status: 'needs_approval',
      confidence: computeConfidence({ evidence: ev, thresholds: { spanDays: th.spanDays ?? 56 }, conflicts: 0 }),
      checks: { manualOnly: true },
      reasons: ['这一类永远人工批准，不做自动门槛'],
      evidence: ev,
      conflicts: [],
      calibrated: false,
    };
  }

  checks.count = ev.independent >= Number(th.min);
  if (!checks.count) reasons.push(`独立证据不够：${ev.independent}/${th.min} 条（外部证据不计）`);
  checks.span = ev.spanDays >= Number(th.spanDays);
  if (!checks.span) reasons.push(`时间跨度不够：${ev.spanDays} 天 / 要 ${th.spanDays} 天`);
  checks.fresh = ev.ageDays != null && ev.ageDays <= FRESH_DAYS;
  if (!checks.fresh) reasons.push(`证据不新鲜：最新一条在 ${ev.ageDays ?? '?'} 天前（要 ≤${FRESH_DAYS} 天）`);
  checks.externalRatio = ev.externalRatio <= 0.5;
  if (!checks.externalRatio) reasons.push(`外部证据占 ${Math.round(ev.externalRatio * 100)}%，要 ≤50%`);
  checks.contexts = Number(th.contexts) ? ev.contexts >= Number(th.contexts) : true;
  if (!checks.contexts) reasons.push(`情境不够：${ev.contexts} 种 / 要 ${th.contexts} 种`);
  if (deadClaims) reasons.push(`有 ${deadClaims} 条证据指向已失效的主张，已从独立证据里扣掉`);

  const conflicts = detectConflicts(candidate, cognition);
  checks.noConflict = conflicts.length === 0;
  if (conflicts.length) reasons.push(`有 ${conflicts.length} 条有效反证，置信按条扣减`);

  const confidence = computeConfidence({ evidence: ev, thresholds: th, conflicts: conflicts.length });
  checks.confidence = confidence >= Number(minConfidence);
  if (!checks.confidence) reasons.push(`置信 ${confidence} 低于阈值 ${minConfidence}，阻止更新`);

  const scope = classifyScope({
    category: candidate.category,
    spanDays: ev.spanDays,
    independent: ev.independent,
    contexts: ev.contexts,
    now,
  });

  const ok = Object.values(checks).every(Boolean);
  return {
    status: ok ? 'validated' : 'rejected',
    confidence,
    checks,
    reasons,
    evidence: ev,
    conflicts,
    suggestedScope: scope,
    // G7 前只有机制：真实数据上的门槛校准未做（§16.2）
    calibrated: false,
  };
}
