// 逐句切分 —— 流式 TTS 播报用。
//
// 为什么要切：GSVI 是「整段合成 → 整段播放」，一段话要先等合成完才开口。
// 切成句子后，第一句合成完就播，后面的在后台逐句合成排队 —— 首句延迟大幅下降。
//
// 规则（纯函数，可单测）：
//   1. 先按句末标点（。！？；!?;）切，标点留在句尾，保证语气不断；
//   2. 超过 maxLen 的段落按逗号 / 顿号再切；
//   3. 还是超长就硬切（保护 maxChars，别把合成服务拖死）；
//   4. 空白段丢掉；整段为空返回 []。
//
// 注意：指挥口令要短促，maxLen 默认 40 —— 一长句会被切成几小段轮着喊。

export function splitSentences(text, { maxLen = 40 } = {}) {
  const s = String(text ?? '')
    .replace(/[\r\n]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!s) return [];
  const limit = Math.max(8, Math.floor(Number(maxLen) || 40));

  // 句末切分；标点跟着前一句走
  const rough = s.match(/[^。！？!?；;]+[。！？!?；;]?/g) ?? [s];
  const out = [];
  for (const piece of rough) {
    let seg = piece.trim();
    if (!seg) continue;
    while (seg.length > limit) {
      // 在 limit 内从后往前找逗号 / 顿号，优先在气口断
      let cut = -1;
      for (let i = Math.min(limit, seg.length - 1); i >= 1; i -= 1) {
        if ('，,、'.includes(seg[i])) { cut = i + 1; break; }
      }
      if (cut < 1) cut = limit;
      out.push(seg.slice(0, cut).trim());
      seg = seg.slice(cut).trim();
    }
    if (seg) out.push(seg);
  }
  return out.filter(Boolean);
}

// 普通对话什么时候走流式：超过这个字数就切句播，首句不用等整段合成。
// 短句不切 —— 流式每句之间有约 0.5 秒空档，短回答切了反而更慢。
export const AUTO_STREAM_CHARS = 60;

/**
 * 一条播报是否走流式。纯函数，方便单测。
 * - 调用方显式传 true/false 优先（团本指挥恒 true，未来想强制整段就传 false）；
 * - 没传就按字数：trim 后超过 AUTO_STREAM_CHARS 才切句。
 */
export function shouldStreamSpeech(text, explicit) {
  if (explicit === true || explicit === false) return explicit;
  return String(text ?? '').trim().length > AUTO_STREAM_CHARS;
}

/** 估算整段播报总时长（毫秒），给「说完了」兜底定时器用。 */
export function estimateMs(parts, fallback = 3200) {
  const arr = Array.isArray(parts) ? parts : [parts];
  let total = 0;
  for (const p of arr) total += Math.max(900, String(p ?? '').length * 190);
  return total || fallback;
}
