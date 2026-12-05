// 控制消息的 ack 等待器（从 main.js 抽出来，方便单测）
export function makeAckWaiter({ timeoutMs = 5000 } = {}) {
  const pending = new Map(); // rid → { resolve, timer }

  const wait = (rid) =>
    new Promise((resolve) => {
      const timer = setTimeout(() => {
        if (pending.has(rid)) {
          pending.delete(rid);
          resolve(null); // 超时：没 ack
        }
      }, timeoutMs);
      pending.set(rid, { resolve, timer });
    });

  const onAck = (msg) => {
    if (!msg || msg.t !== 'ack' || !msg.rid) return false;
    const hit = pending.get(msg.rid);
    if (!hit) return false;
    clearTimeout(hit.timer);
    pending.delete(msg.rid);
    hit.resolve(msg);
    return true;
  };

  const rejectAll = () => {
    for (const [, hit] of pending) {
      clearTimeout(hit.timer);
      hit.resolve(null);
    }
    pending.clear();
  };

  return { wait, onAck, rejectAll, get size() { return pending.size; } };
}
