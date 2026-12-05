// 解释与记忆候选 —— V2 T3.4
//
// 链路：Observation（看见什么）→ Interpretation（可能意味着什么）→ MemoryCandidate（要不要记住）。
// 三段分开的理由：**看见 ≠ 记住，推断更 ≠ 事实**。
//
// 一条硬底线（2026-11-14 GPT 评审 + 计划 §3 都点名）：
//   来自观察的推断，**无论置信度多高，都不能自动升级为长期记忆**，必须由用户确认。
//   只有用户自己说出来的（userStated）才允许自动落。
//   `canAutoPromote()` 就是这条底线的唯一实现，别在别处另写判断。

import { randomUUID } from 'node:crypto';

export class InterpretError extends Error {
  constructor(message, code) {
    super(message);
    this.name = 'InterpretError';
    this.code = code;
  }
}

export function interpret({ observation, hypothesis, confidence = 0.5, evidence = [] } = {}) {
  if (!observation?.id) throw new InterpretError('解释必须指向一条观察', 'NO_OBSERVATION');
  const h = String(hypothesis ?? '').trim();
  if (!h) throw new InterpretError('解释要有内容', 'EMPTY_HYPOTHESIS');
  const c = Number(confidence);
  if (!Number.isFinite(c) || c < 0 || c > 1) throw new InterpretError('置信度必须在 0–1', 'BAD_CONFIDENCE');
  return {
    id: randomUUID(),
    observationId: observation.id,
    // 记住这条推断是从哪条授权看来的 —— 撤销时靠它把候选一起清掉（复核 #3）
    permissionRef: observation.permissionRef ?? null,
    hypothesis: h,
    confidence: c,
    // 证据要能回到原始观察：留 id 和当时的原文摘要，不留整段数据（数据会过期）
    evidence: [
      { kind: 'observation', ref: observation.id, source: observation.source, type: observation.type, capturedAt: observation.capturedAt },
      ...evidence,
    ],
    createdAt: Date.now(),
  };
}

// 变成「候选记忆」：进入候选队列，**不直接写 facts**
export function toCandidate({ interpretation, text, userStated = false } = {}) {
  const t = String(text ?? interpretation?.hypothesis ?? '').trim();
  if (!t) throw new InterpretError('候选记忆要有内容', 'EMPTY_CANDIDATE');
  return {
    id: randomUUID(),
    text: t,
    source: userStated ? 'user' : 'observation',
    userStated: Boolean(userStated),
    permissionRef: interpretation?.permissionRef ?? null,
    confidence: Number(interpretation?.confidence ?? 0),
    evidence: interpretation?.evidence ?? [],
    requiresConfirmation: !userStated,
    createdAt: Date.now(),
  };
}

// 唯一的升级判据：**只有用户明说的**才能自动进长期记忆。
// 观察推断一律要人确认，哪怕 confidence=0.99。
export function canAutoPromote(candidate) {
  return Boolean(candidate?.userStated === true);
}

// 候选队列（内存）。确认后由调用方写进记忆；拒绝就丢掉。
export class CandidateStore {
  #rows = new Map();
  #limit;

  constructor({ limit = 100 } = {}) { this.#limit = Number(limit) > 0 ? Number(limit) : 100; }

  add(candidate) {
    if (!candidate?.id) throw new InterpretError('候选记忆要有 id', 'BAD_CANDIDATE');
    this.#rows.set(candidate.id, candidate);
    if (this.#rows.size > this.#limit) {
      const olds = [...this.#rows.values()].sort((a, b) => a.createdAt - b.createdAt);
      for (const c of olds.slice(0, this.#rows.size - this.#limit)) this.#rows.delete(c.id);
    }
    return candidate;
  }

  list() { return [...this.#rows.values()]; }
  get(id) { return this.#rows.get(String(id ?? '')) ?? null; }

  take(id) {
    const c = this.get(id);
    if (!c) return null;
    this.#rows.delete(c.id);
    return c;
  }

  reject(id) { return Boolean(this.take(id)); }

  // 撤销授权时调用：这条授权名下（还没被确认的）候选一起清掉
  dropByPermission(permissionRef) {
    const ref = String(permissionRef ?? '');
    let n = 0;
    for (const [id, c] of this.#rows) {
      if (c.permissionRef === ref) { this.#rows.delete(id); n += 1; }
    }
    return n;
  }

  get size() { return this.#rows.size; }
}
