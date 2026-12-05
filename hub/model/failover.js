// 主备切换 —— V2 B5 完整版
//
// 一个 provider 挂了换下一个：只在**可重试**的错误上换（timeout / network / rate_limit / model_unavailable）。
// auth（密钥错）、bad_response（协议不懂）、aborted（用户取消）**不换** ——
// 换过去只会把同一个错误再犯一遍，还会掩盖真正的问题（密钥坏了要吵，不是悄悄换线路）。
//
// 语义边界：
//   · 每次请求独立选路，不做「一次失败就永久降级」—— 下一次仍然从主开始（主恢复了要用回主）；
//   · 换线成功后记一条 warn 日志（谁在兜底），不静默；
//   · 全部失败就抛**最后一个**错误，保留 kind 供上层分类。

const RETRYABLE = new Set(['timeout', 'network', 'rate_limit', 'model_unavailable']);

export function createFailoverProvider({ providers = [], log = null, label = (p, i) => p?.name ?? `#${i}` } = {}) {
  const list = (Array.isArray(providers) ? providers : []).filter(Boolean);
  if (!list.length) throw new Error('主备切换至少需要一个 provider');
  if (list.length === 1) return list[0];

  return {
    name: 'failover',
    async complete(req) {
      let lastError = null;
      for (let i = 0; i < list.length; i++) {
        const p = list[i];
        try {
          const out = await p.complete(req);
          if (i > 0) log?.write?.('warn', 'model', `主线路失败，已切到备用 ${label(p, i)}（第 ${i + 1} 条）`);
          return out;
        } catch (err) {
          lastError = err;
          const kind = String(err?.kind ?? '');
          if (!RETRYABLE.has(kind)) throw err;          // 不可重试：照原样抛
          if (i === list.length - 1) break;
          log?.write?.('warn', 'model', `${label(p, i)} 失败（${kind}），换下一条`);
        }
      }
      throw lastError;
    },

    // X8：流式也要能切。规矩：**已经出了字就不能重来**（会把半句话重复两遍），
    // 只有「一个字都还没出」时的失败才换下一条。
    async stream(req, onDelta) {
      let lastError = null;
      for (let i = 0; i < list.length; i++) {
        const p = list[i];
        let got = false;
        try {
          const out = await p.stream(req, (d) => { got = true; onDelta?.(d); });
          if (i > 0) log?.write?.('warn', 'model', `主线路失败，已切到备用 ${label(p, i)}（第 ${i + 1} 条）`);
          return out;
        } catch (err) {
          if (got) throw err;                          // 已经出字：原样抛，不重来
          const kind = String(err?.kind ?? '');
          if (!RETRYABLE.has(kind)) throw err;
          lastError = err;
          if (i === list.length - 1) break;
          log?.write?.('warn', 'model', `${label(p, i)} 失败（${kind}），换下一条`);
        }
      }
      throw lastError ?? new Error('没有可用的模型线路');
    },
  };
}

export { RETRYABLE };
