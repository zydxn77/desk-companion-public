// token 估算 —— V2 B3（B5 必须复用同一口径）
//
// 为什么不用真 tokenizer：这里只做**预算**，慢一档差几 token 不影响决策；
// 上一版每次估算都跑分词会把对话拖慢，得不偿失。口径固定成「字符近似」，全链路只认这一个函数：
//
//   · CJK（汉字/假名/全角）≈ 0.75 token/字  —— 经验值（DeepSeek 系中文大约 1 字 ≈ 0.6–0.9 token）
//   · 其它可见字符 ≈ 0.25 token/字（英文约 4 字符 ≈ 1 token）
//   · 非空文本 +1 token（边界开销），每条消息另加 4（role/分隔）
//
// 要换更准的口径（真分词器），只改这一个文件；B5 的 token-usage 统计与 B3 的预算都会跟着变。

const CJK = /[\u2E80-\u9FFF\u3040-\u30FF\uAC00-\uD7AF\uF900-\uFAFF\uFF00-\uFFEF]/;

export function estimateTokens(text) {
  const s = String(text ?? '');
  if (!s) return 0;
  let cjk = 0;
  let other = 0;
  for (const ch of s) {
    if (CJK.test(ch)) cjk += 1;
    else other += 1;
  }
  return Math.ceil(cjk * 0.75 + other * 0.25) + 1;
}

export function estimateMessages(messages = []) {
  return (Array.isArray(messages) ? messages : [])
    .reduce((n, m) => n + estimateTokens(m?.content ?? m?.text ?? '') + 4, 0);
}
