// ActionRequest —— V2 T2.1
//
// 意图经过解析、规范、校验之后，由**中枢**生成的正式请求。安全相关的字段一律由中枢填，
// 不接受模型提供（模型只能说「我想执行 echo」）。
//
// 字段与语义（对齐计划 §Phase 2 与 2026-11-14 GPT 评审的第 2 条）：
//   id             这次请求的唯一标识（中枢生成）
//   version        请求协议版本，现在是 1
//   action         动作 id（如 'exec.run'）
//   params         参数对象（已规范化）
//   origin         'shell' | 'brain' | 'hub'，**由中枢盖章**，伪造值直接拒
//   createdAt      中枢生成
//   expiresAt      createdAt + ttlMs（中枢算）。过期的请求不许执行
//   idempotencyKey 领域层「是不是同一次执行」的键。
//                  ⚠️ 与 correlationId 的分工：correlationId 管**传输层**（一次请求与其结果、
//                  重连补发、等终态），idempotencyKey 管**领域层**。V1 已用
//                  `correlationId + payloadHash` 做幂等，V2 复用这套，不另起第二套账。
//
// 这条模块只造对象，不执行、不排队、不落盘。

export const ORIGINS = Object.freeze(['shell', 'brain', 'hub']);
export const REQUEST_VERSION = 1;
export const DEFAULT_TTL_MS = 60_000;

// 模型可能塞进意图里的「它不该决定的字段」——一律丢弃并记账，不做静默接受
const MODEL_FORBIDDEN = ['origin', 'expiresAt', 'createdAt', 'id', 'version'];

export class RequestError extends Error {
  constructor(message, code) {
    super(message);
    this.name = 'RequestError';
    this.code = code;
  }
}

function stableJson(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableJson(value[k])}`).join(',')}}`;
}

// 参数指纹：同一个幂等键下面，指纹必须一致，否则视为「同一次执行却换了内容」→ 冲突
export function payloadFingerprint(action, params) {
  return `${action}#${stableJson(params)}`;
}

export function createActionRequest({
  action,
  params = {},
  source,
  id,
  idempotencyKey,
  now = Date.now(),
  ttlMs = DEFAULT_TTL_MS,
  version = REQUEST_VERSION,
  intent = null,
} = {}) {
  if (!ORIGINS.includes(source)) {
    throw new RequestError(`非法 origin：${source}`, 'ORIGIN_REJECTED');
  }
  if (!action || typeof action !== 'string') throw new RequestError('请求缺少 action', 'BAD_REQUEST');
  if (!params || typeof params !== 'object' || Array.isArray(params)) {
    throw new RequestError('params 必须是对象', 'BAD_PARAMS');
  }
  const ttl = Number(ttlMs);
  if (!Number.isFinite(ttl) || ttl <= 0) throw new RequestError('ttlMs 必须是正数', 'BAD_REQUEST');

  // 模型塞进来的安全字段一律丢弃（intent 里出现什么都不认）
  const dropped = [];
  if (intent && typeof intent === 'object') {
    for (const k of MODEL_FORBIDDEN) {
      if (Object.prototype.hasOwnProperty.call(intent, k)) dropped.push(k);
    }
  }

  return {
    id: String(id ?? (globalThis.crypto?.randomUUID?.() ?? `act_${now}_${Math.random().toString(36).slice(2)}`)),
    version: Number(version),
    action,
    params,
    origin: source,                       // 中枢盖章
    createdAt: Number(now),
    expiresAt: Number(now) + ttl,         // 中枢算，不听调用方给的
    idempotencyKey: String(idempotencyKey ?? (globalThis.crypto?.randomUUID?.() ?? `idem_${now}`)),
    dropped,
  };
}

// 同一个幂等键再来一次：内容一致 = 同一次执行（可以复用结果）；不一致 = 冲突
export function checkIdempotency(existing, incoming) {
  if (!existing || !incoming) return { ok: true, reused: false };
  if (existing.idempotencyKey !== incoming.idempotencyKey) return { ok: true, reused: false };
  const a = payloadFingerprint(existing.action, existing.params);
  const b = payloadFingerprint(incoming.action, incoming.params);
  if (a !== b) {
    throw new RequestError('同一个幂等键对应了不同的动作或参数', 'IDEMPOTENCY_CONFLICT');
  }
  return { ok: true, reused: true };
}

// 过期检查（执行前必须问一次）
export function isExpired(request, now = Date.now()) {
  return Number(request?.expiresAt ?? 0) > 0 && Number(now) > Number(request.expiresAt);
}
