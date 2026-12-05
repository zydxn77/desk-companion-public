// Personality Candidate 数据模型 + 分类/范围 —— V2 T8.1 / T8.2
//
// 一条候选长这样（§16.5）：
//   { id, feature, category, description, source, evidenceRefs, confidence,
//     contextScope, modelContextScope, status, createdAt, revisions }
//
// 三条硬规矩：
//   1. **字段名 `feature` 定死**（不用 trait，避免和类别 Trait 混淆）；
//   2. `category` 是权威分类，只有 §16.1 里那几类；
//   3. `modelConfidence` 只作参考字段，**永不参与门槛判定**（§16.3：模型自评不作门槛）。

import { randomUUID } from 'node:crypto';

export const CATEGORIES = Object.freeze(['identity', 'trait', 'thinking_style', 'value', 'preference', 'self_model', 'expression_style']);

export const STATUS = Object.freeze(['proposed', 'validated', 'rejected', 'approved', 'applied', 'superseded']);

// T8.2：稳定特征 / 短期状态 / 情境倾向 —— 只有 stable 才可能进人格
export const SCOPES = Object.freeze(['stable', 'short_term', 'situational']);

export const SOURCE_KINDS = Object.freeze(['memory', 'claim', 'observation', 'reflection', 'user']);

const FEATURE_RE = /^[a-z][a-z0-9_]{2,40}$/;

export class EvolutionError extends Error {
  constructor(message, code = 'BAD_CANDIDATE') {
    super(message);
    this.name = 'EvolutionError';
    this.code = code;
  }
}

// T8.2：情境标签的规则来源。模型的标签只进 modelContextScope，不计门槛（§16.3）。
const CONTEXT_RULES = Object.freeze([
  { label: 'technical_analysis', re: /代码|报错|部署|接口|数据库|bug|测试|脚本|算法|架构|编译|日志/i },
  { label: 'problem_solving', re: /怎么办|排查|修|解决|原因|为什么|卡住|方案/i },
  { label: 'daily_chat', re: /吃了|睡了|天气|早安|晚安|累|困|周末|下雨|冷|热/i },
  { label: 'planning', re: /计划|安排|目标|进度|截止|下周|明天|提醒|还钱|交/i },
  { label: 'emotion_support', re: /难受|烦|焦虑|害怕|低落|压力|不想|撑不住|陪/i },
]);

export function deriveContextScope({ channel = 'desktop', text = '', tags = [] } = {}) {
  const labels = [];
  for (const t of Array.isArray(tags) ? tags : []) {
    const s = String(t ?? '').trim();
    if (s) labels.push({ label: s, from: 'human' });
  }
  for (const r of CONTEXT_RULES) {
    if (r.re.test(String(text ?? ''))) labels.push({ label: r.label, from: 'rule' });
  }
  // 渠道也是一个情境维度（桌面 vs QQ 私聊）
  if (String(channel).startsWith('qq:private')) labels.push({ label: 'qq_private', from: 'rule' });
  const seen = new Set();
  const out = [];
  for (const l of labels) {
    if (seen.has(l.label)) continue;
    seen.add(l.label);
    out.push(l);
  }
  return out;
}

// T8.2：范围判定 —— 只按「证据在时间上有多散、情境多不多」判，不看单次表达的情绪强度。
// 「stable」用**该类别的门槛跨度**（preference 14 天、trait 28 天…），不是一律 28 天 ——
// 否则一条合了 preference 门槛（3 条 / 14 天）的候选永远进不了人格。
const SPAN_BY_CATEGORY = Object.freeze({
  preference: 14, trait: 28, thinking_style: 28, value: 56, expression_style: 28, self_model: 28,
});
const MIN_BY_CATEGORY = Object.freeze({
  preference: 3, trait: 5, thinking_style: 8, value: 10, expression_style: 5, self_model: 8,
});

export function classifyScope({ category, spanDays = 0, independent = 0, contexts = 0, now = Date.now(), firstAt = null, lastAt = null } = {}) {
  if (category === 'identity' || category === 'value') return 'stable';   // 永远人工，不经自动范围判定
  const days = Number(spanDays) || (firstAt && lastAt ? Math.max(0, (lastAt - firstAt) / 86_400_000) : 0);
  const span = SPAN_BY_CATEGORY[category] ?? 28;
  const min = MIN_BY_CATEGORY[category] ?? 5;
  if (days >= span && independent >= min) return 'stable';
  if (days >= 7 && (independent >= 3 || contexts >= 2)) return 'situational';
  return 'short_term';
}

export function makeCandidate({
  feature, category, description = '', source = { kind: 'reflection', ref: '' },
  evidenceRefs = [], contextScope = [], modelContextScope = [],
  confidence = 0, modelConfidence = null, status = 'proposed', scope = 'short_term',
  at = Date.now(),
} = {}) {
  const f = String(feature ?? '').trim();
  if (!FEATURE_RE.test(f)) throw new EvolutionError(`feature 要是小写蛇形（3–41 字符），实际「${f}」`, 'BAD_FEATURE');
  const c = String(category ?? '');
  if (!CATEGORIES.includes(c)) throw new EvolutionError(`不认识的类别：${c}`, 'BAD_CATEGORY');
  if (!SOURCE_KINDS.includes(String(source?.kind ?? ''))) throw new EvolutionError(`候选来源不认识：${source?.kind}`, 'BAD_SOURCE');
  if (!String(source?.ref ?? '').trim()) throw new EvolutionError('候选来源要能指回去（ref）', 'BAD_SOURCE');
  if (!STATUS.includes(String(status))) throw new EvolutionError(`不认识的状态：${status}`, 'BAD_STATUS');
  if (!SCOPES.includes(String(scope))) throw new EvolutionError(`范围只能是 ${SCOPES.join('/')}`, 'BAD_SCOPE');
  const ctx = (Array.isArray(contextScope) ? contextScope : [])
    .map((x) => (typeof x === 'string' ? { label: x, from: 'human' } : x))
    .filter((x) => x?.label)
    .map((x) => ({ label: String(x.label), from: x.from === 'model' ? 'model' : (x.from === 'rule' ? 'rule' : 'human') }));
  const mc = (Array.isArray(modelContextScope) ? modelContextScope : []).map(String);
  const conf = Number(confidence);
  if (!Number.isFinite(conf) || conf < 0 || conf > 1) throw new EvolutionError('confidence 必须在 0–1', 'BAD_CONFIDENCE');
  return {
    id: `pc_${randomUUID()}`,
    feature: f,
    category: c,
    description: String(description ?? '').slice(0, 300),
    source: { kind: String(source.kind), ref: String(source.ref) },
    evidenceRefs: [...new Set((Array.isArray(evidenceRefs) ? evidenceRefs : []).map(String).filter(Boolean))],
    // 证据明细（T8.3 收进来；先给空数组，免得调用方读 .evidence 时撞 undefined）
    evidence: [],
    confidence: conf,
    // 模型自评：只留档，不进门槛
    modelConfidence: modelConfidence == null ? null : Math.max(0, Math.min(1, Number(modelConfidence) || 0)),
    contextScope: ctx,
    modelContextScope: mc,
    scope: String(scope),
    status: String(status),
    createdAt: at,
    revisions: [{ at, action: 'created', by: 'system' }],
  };
}

// 只有 stable 范围 + 人工批准的候选才可能进人格
export function canEnterPersona(candidate) {
  if (!candidate) return { ok: false, reason: '没有候选' };
  if (candidate.status !== 'approved' && candidate.status !== 'applied') return { ok: false, reason: `状态是 ${candidate.status}，要 approved` };
  if (candidate.scope !== 'stable') return { ok: false, reason: `范围是 ${candidate.scope}，要 stable` };
  return { ok: true };
}
