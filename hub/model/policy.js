// 模型层预算与降级 —— V2 B5 最小版
//
// 三条规矩（§14.1 B5 最小版）：
//   1. **按用途分预算**：chat / reflection / evolution 各自有输出上限、超时、每日 token 额度。
//      额度用完：对话给保守回话，演化/反思**直接放弃**（宁可少说，不可错说）。
//   2. **超时**：每类的 timeoutMs 取「配置与预算的较小值」，到期由 provider 自己抛（不另起计时器）。
//   3. **简单降级**：主 provider 故障时给一句保守回话，不装没事、不编内容。
//      哪些错降级、哪些错照原样抛：见 TRANSIENT —— 密钥不对（auth）必须吵，不能假装是「网络抖了」。
//
// 与 B3 的接口：`estimateInput()` 直接复用 `core/context/token-estimator.js`，
// 全链路只有一个估算口径（B5 验收：有用例证明同一模块）。

import { estimateTokens } from '../core/context/token-estimator.js';

export const PURPOSES = Object.freeze(['chat', 'reflection', 'evolution', 'summary']);

export const DEFAULT_MODEL_LIMITS = Object.freeze({
  chat: { maxOutputTokens: 1024, timeoutMs: 60_000 },
  reflection: { maxOutputTokens: 512, timeoutMs: 30_000 },
  evolution: { maxOutputTokens: 512, timeoutMs: 45_000 },
  // 2026-11-28 会话摘要：六分区压缩，比 reflection 更短、更快。
  summary: { maxOutputTokens: 400, timeoutMs: 25_000 },
});

// 每日额度（token）。初值给得宽：它不是省钱阀，是「别让后台演化把对话的钱烧光」的护栏。
export const DEFAULT_DAILY_CAPS = Object.freeze({
  chat: 400_000,
  reflection: 80_000,
  evolution: 40_000,
  summary: 40_000,
});

// 可以降级的错误：都是「这会儿不行」，不是「配置错了」
const TRANSIENT = new Set(['timeout', 'network', 'rate_limit', 'model_unavailable']);

const DAY = (ms) => new Date(ms).toISOString().slice(0, 10);

export function createModelPolicy({ limits = {}, dailyCaps = {}, now = () => Date.now() } = {}) {
  const merged = Object.fromEntries(PURPOSES.map((p) => [p, { ...DEFAULT_MODEL_LIMITS[p], ...(limits?.[p] ?? {}) }]));
  const caps = Object.fromEntries(PURPOSES.map((p) => [p, Math.max(0, Number(dailyCaps?.[p] ?? DEFAULT_DAILY_CAPS[p]) || 0)]));
  const usage = { chat: 0, reflection: 0, evolution: 0, summary: 0 };
  let day = DAY(now());
  const roll = () => {
    const key = DAY(now());
    if (key !== day) {
      day = key;
      usage.chat = 0;
      usage.reflection = 0;
      usage.evolution = 0;
      usage.summary = 0;
    }
  };
  const norm = (p) => (PURPOSES.includes(p) ? p : 'chat');

  return {
    limitsFor(purpose) { return { ...merged[norm(purpose)] }; },

    // 额度检查：额度 0 视为「不限」
    canUse(purpose) {
      roll();
      const p = norm(purpose);
      const cap = caps[p];
      if (cap > 0 && usage[p] >= cap) return { ok: false, reason: `${p} 今天的额度用完了（${usage[p]}/${cap} token）` };
      return { ok: true, remaining: cap > 0 ? cap - usage[p] : null };
    },

    record(purpose, tokens) {
      roll();
      const p = norm(purpose);
      const n = Number(tokens);
      if (Number.isFinite(n) && n > 0) usage[p] += n;
      return usage[p];
    },

    stats() { roll(); return { day, usage: { ...usage }, caps: { ...caps } }; },

    // 与 B3 同一口径（用例会断言这两者相等）
    estimateInput(text) { return estimateTokens(text); },

    // 故障降级：只对 transient 生效；其余情况返回 null，让调用方照原样抛
    degradeFor(err) {
      const kind = String(err?.kind ?? '');
      if (!TRANSIENT.has(kind)) return null;
      return {
        text: '……模型那边断了。这一句我不猜，你等我一会儿再说。',
        kind,
      };
    },

    // 类型判断对外（测试与日志用）
    isTransient(err) { return TRANSIENT.has(String(err?.kind ?? '')); },
  };
}
