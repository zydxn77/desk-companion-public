// X13：账户级花费（含 DSH）—— 用余额日初基线算，不依赖任何一方的内部账
//
// 为什么这样做：DeepSeek 的余额是**账户级**的，DSH、灵溪、任何用这把 key 的调用都会扣它。
// 灵溪的 token-usage.json 只记她自己；要算「今天总共花了多少」，只能看余额变化。
//
// 规则：
//   - 换日：start = 当前余额（今天从这一刻起算）
//   - 充值/退费（余额比上次记录还高）：基线重设为当前，避免把充值当成「负消耗」
//   - 记录丢失：start = 当前
//   - 消耗 = max(0, start - now)
//
// 诚实说明：它算的是「从今天第一次刷新余额起」到现在的增量；那之前已经花掉的，这里看不见。

export const emptyAcct = () => ({ day: '', start: null, now: null });

export function updateAccount(prev, { day, total, now = Date.now() } = {}) {
  const acct = { ...emptyAcct(), ...(prev ?? {}) };
  const t = Number(total);
  if (!Number.isFinite(t)) return { acct, spent: 0 };
  if (!acct.day || acct.day !== String(day)) {
    acct.day = String(day);
    acct.start = t;
  } else if (acct.start == null) {
    acct.start = t;
  } else if (acct.now != null && t > Number(acct.now) + 1e-9) {
    // 余额涨了 = 充值/退费：把基线抬到当前，今天从这一刻重新算
    acct.start = t;
  }
  acct.now = t;
  acct.at = now;
  // 钱按分算：浮点直接减会出 0.2699999999999996
  const spent = Math.max(0, Math.round((Number(acct.start) - t) * 100) / 100);
  return { acct, spent };
}
