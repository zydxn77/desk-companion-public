// 控制消息的「重连后按原 rid 补发」队列（§2.2-2）。
//
// 壳发出的控制消息（confirm / cancel / memory:list / fetchChatHistory…）都带 rid，
// 中枢 ack 之前连接断了，这笔就得留着 —— 重连后拿同一个 rid 再发一次。
// 中枢对 rid 是幂等的，所以补发不会造成重复副作用。
//
// 超过 maxAgeMs 的自动丢，免得那笔早就不该重发的东西一直挂在队里。
export function makeResendQueue({ maxAgeMs = 30000, now = () => Date.now() } = {}) {
  const items = new Map(); // rid -> { frame, at, t }

  return {
    /** 记账：这条消息发出去了，等 ack */
    add(rid, frame, kind = '') {
      items.set(String(rid), { frame, at: now(), t: kind });
    },

    /** 收到 ack（或明确失败）：从队里删掉 */
    done(rid) {
      return items.delete(String(rid));
    },

    /** 取这次重连要补发的帧；过期从「第一次发出」算（drain 不续命） */
    drain() {
      const t0 = now();
      const out = [];
      for (const [rid, p] of items) {
        if (t0 - p.at > maxAgeMs) {
          items.delete(rid);
          continue;
        }
        out.push(p.frame);   // 不刷新 p.at：过期从「第一次发出」算，避免反复重连把旧帧一直续命
      }
      return out;
    },

    size() {
      return items.size;
    },

    /** 测试与诊断用 */
    snapshot() {
      return [...items.entries()].map(([rid, p]) => ({ rid, t: p.t, ageMs: now() - p.at }));
    },
  };
}
