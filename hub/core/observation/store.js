// 观察存储 —— V2 T3.3
//
// 观察（Observation）是**短期**的：它默认会过期，而且默认不进记忆。
//
// 硬规矩：
//   1. 每条观察必须带 `permissionRef`（哪条授权让它被看见的），否则拒收；
//   2. 有效期 = min(自己的 ttl, 授权的 expiresAt) —— **观察不能活得比授权久**
//      （2026-11-14 复核点名要求的不等式，这里落在 add() 里，不靠调用方自觉）；
//   3. 撤销授权时，`dropByPermission()` 要把这条授权名下还没过期的观察一起清掉。
//
// 纯内存 + 注入时钟；落不落盘由调用方决定（V1 阶段不落盘，重启即清，这反而安全）。

import { randomUUID } from 'node:crypto';

const DEFAULT_TTL_MS = 10 * 60 * 1000;

function obsError(message, code) {
  const err = new Error(message);
  err.code = code;
  return err;
}

export class ObservationStore {
  #rows = new Map();
  #now;
  #limit;

  constructor({ now = () => Date.now(), limit = 200 } = {}) {
    this.#now = now;
    this.#limit = Number(limit) > 0 ? Number(limit) : 200;
  }

  add({ source, type, data = {}, permissionRef, ttlMs = DEFAULT_TTL_MS, hardExpiresAt } = {}) {
    if (!permissionRef) throw obsError('观察必须带 permissionRef', 'NO_PERMISSION_REF');
    if (!source || !type) throw obsError('观察要有 source 与 type', 'BAD_OBSERVATION');
    const at = this.#now();
    const ttl = Number(ttlMs);
    if (!Number.isFinite(ttl) || ttl <= 0) throw obsError('ttlMs 必须是正数', 'BAD_TTL');
    let expiresAt = at + ttl;
    // 不许活得比授权久
    if (Number(hardExpiresAt) > 0) expiresAt = Math.min(expiresAt, Number(hardExpiresAt));
    if (!(expiresAt > at)) throw obsError('授权已过期，不能再观察', 'PERMISSION_EXPIRED');
    const obs = {
      id: randomUUID(),
      source: String(source),
      type: String(type),
      capturedAt: at,
      data,
      permissionRef: String(permissionRef),
      expiresAt,
    };
    this.#rows.set(obs.id, obs);
    this.#trim();
    return { ...obs };
  }

  // 读：时间只认自己的时钟。调用方传 at 就能读到「已经过期」的观察（复核 Phase3-1）
  list({ source, type } = {}) {
    const at = this.#now();
    return [...this.#rows.values()]
      .filter((o) => Number(o.expiresAt) > at)
      .filter((o) => (source ? o.source === source : true))
      .filter((o) => (type ? o.type === type : true))
      .map((o) => ({ ...o }));
  }

  get(id) {
    const at = this.#now();
    const o = this.#rows.get(String(id ?? ''));
    if (!o) return null;
    if (!(Number(o.expiresAt) > at)) return null;
    return { ...o };
  }

  purgeExpired() {
    const at = this.#now();
    let n = 0;
    for (const [id, o] of this.#rows) {
      if (!(Number(o.expiresAt) > at)) { this.#rows.delete(id); n += 1; }
    }
    return n;
  }

  // 撤销授权时调用：这条授权名下（含已过期）的观察全部清掉
  dropByPermission(permissionRef) {
    const ref = String(permissionRef ?? '');
    let n = 0;
    for (const [id, o] of this.#rows) {
      if (o.permissionRef === ref) { this.#rows.delete(id); n += 1; }
    }
    return n;
  }

  get size() { return this.#rows.size; }

  #trim() {
    if (this.#rows.size <= this.#limit) return;
    const olds = [...this.#rows.values()].sort((a, b) => a.capturedAt - b.capturedAt);
    for (const o of olds.slice(0, this.#rows.size - this.#limit)) this.#rows.delete(o.id);
  }
}
