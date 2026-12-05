// 基础陪玩（解说型）—— 2026-12-05
//
// 做什么：画面明显变化时让她像旁边的朋友那样说一句短评，带点情绪。
// 和「团本指挥」的区别：那个是 DBM 报点（录机制 → 命中 → 喊固定口令），
// 这个是开箱即用、不录档案、只在画面变化时说一句，出口同为 TTS。
//
// 不做什么：不做战术判断、不碰键鼠、不常驻录屏。只读屏幕 + 说话。
//
// 本文件只放纯逻辑（提示词 / SILENT 解析 / 保守频控），不碰中枢、模型、总线。
// 接线在 hub/index.js；循环骨架在 core/raid/watch-loop.js 那套的独立实例。

export const DEFAULT_MIN_GAP_MS = 30_000;   // 两次出声最短间隔（保守版 30 秒）
export const DEFAULT_DAILY_CAP = 20;        // 每天最多主动说几次（保守版 20 次）

const clamp = (n, lo, hi) => Math.min(hi, Math.max(lo, Number.isFinite(Number(n)) ? Number(n) : lo));

/** 解说型提示词。关键：给模型明确的 [SILENT] 出口，否则会把每次小兵死亡都解说一遍。 */
export function buildCommentaryPrompt({ ocr = '', game = '' } = {}) {
  const gameLine = String(game ?? '').trim()
    ? `\n游戏：${String(game).trim().slice(0, 40)}。` : '';
  const ocrLine = String(ocr ?? '').trim()
    ? `\n画面 OCR 读到的字（只作参考）：\n${String(ocr).slice(0, 400)}` : '';
  return [
    '你在陪他打游戏，像个坐在旁边的朋友，偶尔说一句。',
    gameLine,
    '',
    '什么时候说话：',
    '- 只在这几类事发生时开口：精彩操作、团灭、翻盘、夸张失误、BOSS 放大招、结算胜负。',
    '- 平淡的跑图、刷小怪、没变化的画面，一律不说话。',
    '',
    '怎么说：',
    '- 一句话，20 字以内，带点情绪（例：「漂亮！」「好家伙」「诶哟」）。',
    '- 像朋友的反应，不要像解说员播报，不要复述画面内容。',
    '- 不要每件事都评价，不要连着说，不要一直唱衰他。',
    '- 不骂人、不人身攻击。',
    '',
    '最重要：',
    '- 没有任何值得说的事，或者拿不准，就只输出 [SILENT]。',
    '- 你的回答只能是一句短评，或者 [SILENT]。不要解释，不要加引号。',
    ocrLine,
  ].filter((x) => x !== undefined).join('\n');
}

/** 宽松解析沉默标记：[SILENT]、<SILENT>、「SILENT」、silent 都算。 */
export function isSilent(text) {
  const s = String(text ?? '').trim().toLowerCase();
  if (!s) return true;
  // 常见包裹符号都认（含全角括号）；允许后面带一句括注说明，如 [SILENT]（画面平静）
  return /^[\[<\(（「『\s]*silent[\]>\)）」』\s]*(?:[。.!！~～\s]|[（(].{0,20}[)）])*$/.test(s);
}

/** 把模型回答清成一句可播的短评；返回 null 表示不该出声。 */
export function parseCommentary(text, { maxChars = 40 } = {}) {
  if (isSilent(text)) return null;
  let s = String(text ?? '').trim();
  // 去掉模型爱加的包裹：引号、markdown 粗体、列表符号
  s = s.replace(/^[\s"'“”‘’`*_#>\[\]<（）()「」\-—]+/, '').replace(/[\s"'“”‘’`*_#>\[\]<（）()「」\-—]+$/, '');
  // 多行只取第一行非空
  s = s.split(/\r?\n/).map((x) => x.trim()).filter(Boolean)[0] ?? '';
  if (!s || isSilent(s)) return null;
  // 限长：宁可截短，不念长篇
  const cap = clamp(maxChars, 8, 200);
  if (s.length > cap) s = `${s.slice(0, cap - 1)}…`;
  return s;
}

/**
 * 保守频控：30 秒最短间隔 + 每天上限 20 次。
 * 纯逻辑，时间可注入，便于单测。
 *   allow(t)  → 这一轮要不要问模型（冷却/上限都挡在问模型之前，省 token）
 *   record(t) → 出声后记账
 */
export function makePlayPacer({
  minGapMs = DEFAULT_MIN_GAP_MS,
  dailyCap = DEFAULT_DAILY_CAP,
  now = () => Date.now(),
  log = () => {},
} = {}) {
  const gap = clamp(minGapMs, 0, 600_000);
  const cap = clamp(dailyCap, 0, 500);
  let lastAt = 0;
  let hasLast = false;
  let day = '';
  let count = 0;

  const dayKey = (t) => {
    const d = new Date(t);
    if (Number.isNaN(d.getTime())) return 'invalid';
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  };

  function roll(t) {
    const k = dayKey(t);
    if (k !== day) { day = k; count = 0; }
  }

  function allow(t = now()) {
    roll(t);
    if (cap <= 0) return { ok: false, reason: 'cap', remaining: 0 };
    if (count >= cap) return { ok: false, reason: 'cap', remaining: 0 };
    if (hasLast && t - lastAt < gap) {
      return { ok: false, reason: 'gap', remaining: cap - count, waitMs: Math.max(0, gap - (t - lastAt)) };
    }
    return { ok: true, remaining: cap - count };
  }

  function record(t = now()) {
    roll(t);
    lastAt = t;
    hasLast = true;
    count += 1;
    log('info', 'play', `今日已解说 ${count}/${cap} 次`);
    return { count, remaining: Math.max(0, cap - count) };
  }

  function state(t = now()) {
    roll(t);
    return { day, count, cap, remaining: Math.max(0, cap - count), lastAt: hasLast ? lastAt : null };
  }

  function reset() { lastAt = 0; hasLast = false; day = ''; count = 0; }

  return Object.freeze({ allow, record, state, reset });
}
