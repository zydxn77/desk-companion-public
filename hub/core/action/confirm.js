// 确认（危险动作放行前的最后一道人话闸）—— V2 T2.3
//
// 两件事，都从 brain 适配器里搬过来：
//   1. `isConfirmReply()`：判定「用户这一句是不是在同意」。
//   2. `PendingConfirms`：按会话暂存「等你确认」的动作。
//
// 为什么值得单独一个文件：这条谓词一旦放松，用户一句「好像不行」就能触发生效的危险动作
// （2026-11-14 交叉验证 #1）。它属于治理规则，不该埋在某个适配器的 if 里。
// 放行的仍然只有 correlationId —— 真正的执行判定在 ActionManager（它认 confirming 状态）。

// 整句只能是这几种说法，且不含否定/犹豫词。
// 宁可少认（让用户再说一遍），也不能把否决当同意。
const CONFIRM_REPLY = /^(确认|确认执行|好|好的|可以|可以的|执行|执行吧|行)[。！!，,~～\s]*$/;
const NEGATED = /(不|别|算了|等下|等等|再说|再想|先别|取消|停|不行|不要)/;

export function isConfirmReply(text) {
  const t = String(text ?? '').trim();
  if (!t || t.length > 8) return false;
  return CONFIRM_REPLY.test(t) && !NEGATED.test(t);
}

export class PendingConfirms {
  #map = new Map();
  #onOverwrite;

  // onOverwrite(old, session)：同一个会话又排了一个新的危险动作时，
  // 旧的那个得撤掉（否则它在 ActionManager 里还挂着一个能确认 60 秒的 cid）。
  constructor({ onOverwrite = null } = {}) {
    this.#onOverwrite = typeof onOverwrite === 'function' ? onOverwrite : null;
  }

  hold(session, entry) {
    const old = this.#map.get(session);
    if (old && this.#onOverwrite) {
      try { this.#onOverwrite(old, session); } catch { /* 撤销失败不该挡住新的一条 */ }
    }
    this.#map.set(session, entry);
    return entry;
  }

  peek(session) { return this.#map.get(session) ?? null; }

  // 取出并删掉：一次确认只能用一次
  take(session) {
    const e = this.#map.get(session) ?? null;
    this.#map.delete(session);
    return e;
  }

  has(session) { return this.#map.has(session); }
  // 快照：停适配器时要把还挂着的确认一并撤掉，不能只丢引用
  entries() { return [...this.#map.entries()]; }
  clear() { this.#map.clear(); }
  get size() { return this.#map.size; }
}
