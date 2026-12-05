// 人格演化门面 —— V2 T8.1–T8.9（机制）
//
// 一条候选的一生：
//   propose（提） → addEvidence（收证据） → evaluate（跨时间/跨情境/矛盾/门槛）
//   → approve / reject（**人工**） → apply（留审计；不改正文）
//
// 为什么 apply 不改 current.md：§16.6 的红线是「人格变化必须可审计、可回滚、留 diff」，
// 而正文是她的身份本体。自动改正文 = 机器把她变成另一个人，没有那一刀能接受。
// 所以 apply 只做两件事：① 给当前正本拍一张版本快照（留 diff 的依据）；② 写一条带 traceId 的审计。
// 真正的文字改动仍走 `tools/persona.mjs propose → promote`（人工）。

import path from 'node:path';
import { store as defaultStore } from '../../store/index.js';
import { makeCandidate, canEnterPersona, classifyScope, CATEGORIES } from './candidate.js';
import { addRef as addEvidenceRef, summarize } from './evidence.js';
import { evaluate as evaluateCandidate, thresholdsFor, MIN_CONFIDENCE } from './validation.js';
import { makeCandidateStore } from './store.js';
import { makeVersions } from './versions.js';

export function createPersonalityEvolution({
  dataDir, store = defaultStore, now = () => Date.now(), thresholds = {},
  agentsFile = null,
} = {}) {
  if (!dataDir) throw new Error('createPersonalityEvolution 需要 dataDir');
  const dir = path.join(dataDir, 'personality');
  const candidates = makeCandidateStore({ dir, store, now });
  const versions = makeVersions({ dir, agentsFile, now });

  const api = {
    dir,
    versions,
    thresholds,
    async load() { return candidates.load(); },
    list: (opts) => candidates.list(opts),
    get: (id) => candidates.get(id),

    // 提一条候选（来源必须是 memory/claim/observation/reflection/user，且能指回去）
    // T8.1 红线：**提出来的一律是 proposed / short_term / 置信 0**。
    // 调用方不许把「已批准」当输入塞进来 —— 批准只能走 approve（人工），数据层自己也要守（2026-11-15 审核）。
    async propose(input) {
      const c = makeCandidate({
        ...input,
        status: 'proposed',
        scope: 'short_term',
        confidence: 0,
        at: now(),
      });
      await candidates.save(c);
      await candidates.audit({
        action: 'candidate.proposed', candidateId: c.id, feature: c.feature, category: c.category,
        source: c.source, traceId: input.traceId ?? null,
      });
      return { ...c };
    },

    // 收一条证据（只认 1 对 1 会话；外部 ≤50%；identity/value 拒外部）
    async addEvidence(id, refInput) {
      const c = candidates.get(id);
      if (!c) throw Object.assign(new Error(`没有这条候选：${id}`), { code: 'NO_CANDIDATE' });
      if (['approved', 'applied'].includes(c.status)) throw Object.assign(new Error('已经批准的候选不再收证据'), { code: 'CANDIDATE_LOCKED' });
      const r = addEvidenceRef(c, { ...refInput, at: refInput?.at ?? now() });
      if (!r.ok) return r;
      const s = summarize(c, { now: now() });
      c.scope = classifyScope({
        category: c.category, spanDays: s.spanDays, independent: s.independent, contexts: s.contexts, now: now(),
      });
      c.revisions = [...(c.revisions ?? []), { at: now(), action: 'evidence.added', ref: r.ref.ref, independent: r.ref.independent }];
      await candidates.save(c);
      await candidates.audit({
        action: 'candidate.evidence', candidateId: c.id, ref: { kind: r.ref.kind, ref: r.ref.ref, session: r.ref.session, external: r.ref.external, independent: r.ref.independent },
        traceId: refInput?.traceId ?? null,
      });
      return { ok: true, candidate: c, evidence: s };
    },

    // 评估（不落状态，调用方看清楚再 approve/reject）
    evaluate(id, { cognition = null } = {}) {
      const c = candidates.get(id);
      if (!c) throw Object.assign(new Error(`没有这条候选：${id}`), { code: 'NO_CANDIDATE' });
      return evaluateCandidate(c, { now: now(), cognition, thresholds, minConfidence: MIN_CONFIDENCE });
    },

    // 人工批准：只接受 validated（或被明确 force 的人工判断，留痕）与 stable 范围
    async approve(id, { by = 'user', force = false, reason = '', traceId = null, cognition = null } = {}) {
      const c = candidates.get(id);
      if (!c) throw Object.assign(new Error(`没有这条候选：${id}`), { code: 'NO_CANDIDATE' });
      const d = evaluateCandidate(c, { now: now(), cognition, thresholds, minConfidence: MIN_CONFIDENCE });
      if (!force && d.status !== 'validated') {
        throw Object.assign(new Error(`候选没过门槛，不能批准（${d.reasons[0] ?? d.status}）`), { code: 'NOT_VALIDATED', decision: d });
      }
      c.status = 'approved';
      c.confidence = d.confidence;
      c.scope = d.suggestedScope ?? c.scope;
      c.approval = { by: String(by), at: now(), force: Boolean(force), reason: String(reason ?? '') };
      c.revisions = [...(c.revisions ?? []), { at: now(), action: 'approved', by: String(by), force: Boolean(force) }];
      await candidates.save(c);
      await candidates.audit({
        action: 'candidate.approved', candidateId: c.id, feature: c.feature, category: c.category,
        confidence: c.confidence, scope: c.scope, force: Boolean(force), reason, by: String(by), traceId,
        evidence: d.evidence,
      });
      return { candidate: c, decision: d };
    },

    async reject(id, { by = 'user', reason = '', traceId = null } = {}) {
      const c = candidates.get(id);
      if (!c) throw Object.assign(new Error(`没有这条候选：${id}`), { code: 'NO_CANDIDATE' });
      c.status = 'rejected';
      c.revisions = [...(c.revisions ?? []), { at: now(), action: 'rejected', by: String(by), note: String(reason ?? '') }];
      await candidates.save(c);
      await candidates.audit({ action: 'candidate.rejected', candidateId: c.id, reason, by: String(by), traceId });
      return c;
    },

    // 落到版本库：只对 approved 生效；不改正文，只拍快照 + 审计（T8.8/T8.9）
    async apply(id, { traceId = null, why = '' } = {}) {
      const c = candidates.get(id);
      if (!c) throw Object.assign(new Error(`没有这条候选：${id}`), { code: 'NO_CANDIDATE' });
      // 入库前再核一次「谁批准的」：门面不暴露 approve/apply 只是第一层，数据层也要有第二层
      if (c.approval?.by !== 'user') {
        throw Object.assign(new Error('没有人工批准记录，不能入库'), { code: 'NOT_APPROVED_BY_USER' });
      }
      const gate = canEnterPersona(c);
      if (!gate.ok) throw Object.assign(new Error(`不能入库：${gate.reason}`), { code: 'NOT_APPLICABLE' });
      const snap = await versions.snapshot({ action: 'candidate-applied', why: why || `候选 ${c.feature} 通过`, traceId });
      c.status = 'applied';
      c.appliedAt = now();
      c.revisions = [...(c.revisions ?? []), { at: now(), action: 'applied', version: snap.name }];
      await candidates.save(c);
      await candidates.audit({
        action: 'candidate.applied', candidateId: c.id, feature: c.feature, category: c.category,
        confidence: c.confidence, version: snap.name, approvedBy: c.approval?.by ?? null, traceId,
        // 说清楚：这一步**没有改正文**，只是给当前正本拍了快照（正文改动要人写）
        textChanged: false,
      });
      return { candidate: c, snapshot: snap };
    },

    // T7.7：认知结果 → 候选（只提，不自动改人格）
    async proposeFromClaims({ claims = [], cognition = null, session = 'desktop', traceId = null } = {}) {
      const out = [];
      for (const claim of claims) {
        if (!claim?.id || !claim.text) continue;
        if (claim.invalidatedAt) continue;                 // 失效的认知不当证据
        const category = guessCategory(claim.text);
        const feature = featureFromClaim(claim);
        const c = await api.propose({
          feature,
          category,
          description: claim.text.slice(0, 300),
          source: { kind: 'claim', ref: claim.id },
          // 候选的「证据回收」走 addEvidence（1 对 1 会话校验），这里先建立引用
          evidenceRefs: [claim.id, ...(claim.memoryRefs ?? [])],
          contextScope: claim.contextScope ?? [],
          status: 'proposed',
          scope: 'short_term',
          traceId,
        });
        // 把 claim 自己作为一条证据收进来（来源 claim；会话由调用方给，非 1 对 1 会被拒）
        try {
          await api.addEvidence(c.id, { kind: 'claim', ref: claim.id, session, at: claim.createdAt ?? now(), contextScope: claim.contextScope ?? [], traceId });
        } catch (err) {
          // 会话不是 1 对 1（群聊等）→ 候选留着，但证据不收；这是有意的
          await candidates.audit({ action: 'candidate.evidence.rejected', candidateId: c.id, code: err.code ?? 'UNKNOWN', traceId });
        }
        // 返回**存进去之后**的那一份（propose 返回的是副本，证据加在库里那份上）
        out.push(candidates.get(c.id) ?? c);
      }
      return out;
    },

    audit: (entry) => candidates.audit(entry),
    latestAudit: (n) => candidates.latestAudit(n),
    summarize: (id) => summarize(candidates.get(id), { now: now() }),
    thresholdsFor: (category) => thresholdsFor(category, thresholds),
  };

  return api;
}

// 关键词规则：只用来**提议**类别，真正的分类由证据门槛与人工批准决定
function guessCategory(text) {
  const t = String(text ?? '');
  if (/喜欢|偏好|讨厌|爱|受不了|习惯用/.test(t)) return 'preference';
  if (/总是|每次|一贯|习惯|倾向于/.test(t)) return 'trait';
  return 'trait';
}

function featureFromClaim(claim) {
  const base = String(claim.text ?? '').trim().slice(0, 40);
  let h = 0;
  for (let i = 0; i < base.length; i++) h = (h * 31 + base.charCodeAt(i)) | 0;
  const slug = (claim.id ?? '').replace(/[^a-z0-9]/gi, '').slice(-6).toLowerCase();
  return `claim_${slug || (h >>> 0).toString(16)}`;
}

export { CATEGORIES };
export * from './candidate.js';
export * from './evidence.js';
export * from './validation.js';
