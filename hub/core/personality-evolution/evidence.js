// 证据聚合 —— V2 T8.3
//
// 一个候选可以关联多条 MemoryRef / ClaimRef。这一层只做「收证据 + 判独立」，不做门槛（门槛在 validation.js）。
//
// 硬规矩（§16.3）：
//   · **只取 1 对 1 会话**（desktop / qq:private:*）——群里的话不能拿来形成人格；
//   · **独立证据** = 不同会话、不同日期、且非同一观察的重复解释；
//   · **外部证据**（网页 / 环境观察）不进最少条数，且合计 ≤50%；
//   · **Identity / Value 不得采用外部证据**（连收都不收）。

import { EvolutionError } from './candidate.js';

const EXTERNAL_KINDS = new Set(['web', 'observation']);

export function isOneToOne(session) {
  const s = String(session ?? '');
  return s === 'desktop' || /^qq:private:/.test(s);
}

export function isExternalKind(kind) {
  return EXTERNAL_KINDS.has(String(kind ?? ''));
}

function dayKey(at) {
  return new Date(Number(at) || 0).toISOString().slice(0, 10);
}

export function makeRef({ kind = 'memory', ref, session = 'desktop', at = Date.now(), contextScope = [], quote = '' } = {}) {
  const k = String(kind ?? '');
  if (!['memory', 'claim', 'observation', 'web', 'reflection', 'conversation'].includes(k)) throw new EvolutionError(`证据类别不认识：${k}`, 'BAD_REF');
  if (!String(ref ?? '').trim()) throw new EvolutionError('证据要能指回去（ref）', 'BAD_REF');
  if (!isOneToOne(session)) throw new EvolutionError(`只取 1 对 1 会话的证据（收到 ${session}）`, 'SESSION_NOT_ONE_TO_ONE');
  const ctx = (Array.isArray(contextScope) ? contextScope : [])
    .map((x) => (typeof x === 'string' ? { label: x, from: 'human' } : x))
    .filter((x) => x?.label && x.from !== 'model')   // 模型标签不计门槛，连收都不收进来
    .map((x) => ({ label: String(x.label), from: x.from === 'rule' ? 'rule' : 'human' }));
  return {
    id: `ev_${k}_${String(ref).slice(0, 12)}_${dayKey(at)}`,
    kind: k,
    ref: String(ref),
    session: String(session),
    at: Number(at) || 0,
    day: dayKey(at),
    external: isExternalKind(k),
    contextScope: ctx,
    quote: String(quote ?? '').slice(0, 200),
  };
}

// 收一条证据：拒掉的要给出明确码（调用方/审计才知道为什么没收）
export function addRef(candidate, refInput) {
  if (!candidate) throw new EvolutionError('没有候选', 'NO_CANDIDATE');
  const ref = makeRef(refInput);
  if (!candidate.evidenceRefs) candidate.evidenceRefs = [];
  if (!candidate.evidence) candidate.evidence = [];

  if ((candidate.category === 'identity' || candidate.category === 'value') && ref.external) {
    throw new EvolutionError(`${candidate.category} 类候选不得采用外部资料/环境观察证据`, 'EXT_EVIDENCE_FORBIDDEN');
  }
  // 上限：外部合计 ≤ 50%（加进来就超了就不收）
  const totalAfter = candidate.evidence.length + 1;
  const externalAfter = candidate.evidence.filter((e) => e.external).length + (ref.external ? 1 : 0);
  if (externalAfter / totalAfter > 0.5) {
    throw new EvolutionError(`外部证据不能超过一半（现在 ${externalAfter}/${totalAfter}）`, 'EXT_RATIO_EXCEEDED');
  }
  // 去重：同一条 ref 重复收没有意义
  if (candidate.evidence.some((e) => e.ref === ref.ref && e.kind === ref.kind)) {
    return { ok: false, code: 'DUPLICATE', ref };
  }
  // 独立：不同会话 + 不同日期
  const independent = !candidate.evidence.some((e) => e.session === ref.session && e.day === ref.day);
  candidate.evidence.push({ ...ref, independent });
  if (!candidate.evidenceRefs.includes(ref.ref)) candidate.evidenceRefs.push(ref.ref);
  if (!candidate.evidenceRefs.includes(ref.id)) candidate.evidenceRefs.push(ref.id);
  const labels = new Set(candidate.contextScope.map((x) => x.label));
  for (const c of ref.contextScope) if (!labels.has(c.label)) { candidate.contextScope.push({ ...c }); labels.add(c.label); }
  return { ok: true, ref: { ...ref, independent } };
}

// 汇总（给 validation 用）：数量、独立数、跨度、情境数、外部占比
export function summarize(candidate, { now = Date.now() } = {}) {
  // now 允许传函数（测试里喜欢 now: () => clock），这里统一成毫秒
  const at = typeof now === 'function' ? Number(now()) : Number(now);
  const evs = Array.isArray(candidate?.evidence) ? candidate.evidence : [];
  const inside = evs.filter((e) => !e.external);
  const outside = evs.filter((e) => e.external);
  const independent = inside.filter((e) => e.independent);
  const times = independent.map((e) => Number(e.at) || 0).filter((t) => t > 0).sort((a, b) => a - b);
  const firstAt = times[0] ?? null;
  const lastAt = times.length ? times[times.length - 1] : null;
  const spanDays = firstAt && lastAt ? (lastAt - firstAt) / 86_400_000 : 0;
  // 情境只算规则/人工标签（模型标签在 makeRef 就被丢掉了）
  const labels = new Set();
  for (const e of evs) for (const c of e.contextScope ?? []) if (c.from !== 'model') labels.add(c.label);
  for (const c of candidate?.contextScope ?? []) if (c.from !== 'model') labels.add(c.label);
  return {
    total: evs.length,
    inside: inside.length,
    outside: outside.length,
    independent: independent.length,
    spanDays: Math.round(spanDays * 10) / 10,
    firstAt,
    lastAt,
    ageDays: lastAt ? Math.round(((at - lastAt) / 86_400_000) * 10) / 10 : null,
    contexts: labels.size,
    contextLabels: [...labels],
    externalRatio: evs.length ? outside.length / evs.length : 0,
  };
}
