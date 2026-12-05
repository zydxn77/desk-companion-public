// 候选观点抽取（B1，2026-11-17）：字幕正文 → proposed 候选（带原句锚点），人工只做接受/拒绝。
//
// 为什么是规则而不是模型：门槛不能由模型判断模型（§16.3）。规则先给出「哪几句像观点」，
// 模型可以以后帮忙改写措辞，但**产出的状态永远是 proposed**，`accepted` 只能人批。
//
// 判据（交接文档 §7-B1）：含数字/比例 + 因果词 + 归属句。
//   数字/比例：优先，因为这是可核对的硬信息；
//   因果词：说明/因为/所以/导致/关键……，这些句子通常在给解释，不是纯叙述；
//   归属：我认为/数据显示/报告……，没有归属的句子要人工补出处；
//   对比（2026-11-17 加）：并非/而是/反而/但是…… —— 纯论证型口播里「并非 A 而是 B」
//     才是论断的骨架；先前只认「不是…而是」，漏掉大量「并非/而是」的句子（实测 176 句里 145 句 0 分）。
//   论断（2026-11-17 加）：本质/等于/无非/只要/就是…… —— 类比型论证靠这些词下判断。
// 只切句、只打分、只列候选；不写成 accepted，不写记忆，不设 contextScope（那是人工标签）。

const NUMBER_RE = /(\d+(\.\d+)?\s*(%|万|亿|倍|个|人|分|年|元|美元|欧元))|(\d{2,})/;
const CAUSE_RE = /(因为|所以|由于|意味着|说明|导致|结果|关键|取决于|原因|不是.+而是)/;
const ATTRIB_RE = /(我认为|我觉得|我说|数据显示|统计|报告|研究|调查|报道|官方|专家|文章|论文)/;
const CONTRAST_RE = /(并非|而是|与其|不如|反而|然而|但是|可是|尽管|固然)/;
const CLAIM_RE = /(本质|其实|等于|无非|说白了|也就是说|换句话说|就是|只要)/;

const CLEAN = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();

export function scoreSentence(sentence) {
  const s = CLEAN(sentence);
  const reasons = [];
  let score = 0;
  if (NUMBER_RE.test(s)) { score += 2; reasons.push('数字/比例'); }
  if (CAUSE_RE.test(s)) { score += 1; reasons.push('因果'); }
  if (ATTRIB_RE.test(s)) { score += 1; reasons.push('归属'); }
  if (CONTRAST_RE.test(s)) { score += 1; reasons.push('对比'); }
  if (CLAIM_RE.test(s)) { score += 1; reasons.push('论断'); }
  return { score, reasons };
}

const PUNCT = /[，,。；;、]/;

// 长句（ASR 一逗到底）取「包含硬信息的子句窗口」，两头加省略号标明是摘录。
// 目的：claim 文本要能读、能被接受；完整原句仍放在证据里。
function excerptAround(text, pos, max = 100) {
  let start = Math.max(0, pos - 50);
  let end = Math.min(text.length, pos + 50);
  for (let i = pos - 1; i >= Math.max(0, pos - 60); i--) {
    if (PUNCT.test(text[i])) { start = i + 1; break; }
  }
  for (let i = pos + 1; i < Math.min(text.length, pos + 90); i++) {
    if (PUNCT.test(text[i])) { end = i + 1; break; }
  }
  if (end - start > max) end = start + max;
  let piece = text.slice(start, end).trim();
  if (!piece) return '';
  if (start > 0) piece = `…${piece}`;
  if (end < text.length) piece = `${piece}…`;
  return piece;
}

export function suggestClaims({
  sentences = [], sourceRef = '', bv = '', transcriptHash = '', limit = 12, locators = [],
  existingIds = new Set(), existingTexts = new Set(), minScore = 3,
} = {}) {
  if (!sourceRef || !bv) throw new Error('候选抽取要 sourceRef 与 BV');
  const cap = Math.max(1, Math.min(50, Number(limit) || 12));
  const candidates = [];
  let skippedExisting = 0;

  sentences.forEach((raw, i) => {
    const full = CLEAN(raw);
    // 打分看整句（数字/因果词可能在 200 字的后半段），展示时才摘录。
    const { score, reasons } = scoreSentence(full);
    if (score < minScore) return;
    const marks = [NUMBER_RE, CAUSE_RE, ATTRIB_RE].map((re) => full.search(re)).filter((n) => n >= 0);
    const pos = marks.length ? Math.min(...marks) : 0;
    const excerpt = full.length > 120;
    // ASR 常把句子断在逗号上：候选文本去掉结尾的逗号/顿号，否则读起来像半句话。
    const text = (excerpt ? excerptAround(full, pos) : full).replace(/[,，、;；]+$/, '').trim();
    if (text.length < 12) return;
    if (/[？?]\s*$/.test(text)) return;                  // 问句不是主张，别当候选
    const id = `c-${bv}-s${i + 1}`;
    if (existingIds.has(id) || existingTexts.has(full) || existingTexts.has(text)) { skippedExisting += 1; return; }
    candidates.push({ i, id, text, score, reasons, excerpt, sourceText: full });
  });

  // 分数高的先取；同分按字幕顺序。输出仍按句序，读起来跟正文一致。
  candidates.sort((a, b) => (b.score - a.score) || (a.i - b.i));
  const picked = candidates.slice(0, cap).sort((a, b) => a.i - b.i);

  const claims = picked.map((c) => ({
    id: c.id,
    text: c.text,
    source: { kind: 'web', ref: bv },
    sourceRefs: [String(sourceRef)],
    attribution: { kind: 'source', ref: String(sourceRef) },
    stance: 'asserts',
    scope: '',                                          // 范围由人标，规则不猜
    status: 'proposed',                                 // 永远 proposed：机器不自批
    approval: null,
    confidence: 0.5,
    contextScope: [],
    memoryRefs: [],
  }));
  const evidence = picked.map((c) => ({
    id: `e-${bv}-s${c.i + 1}`,
    claimId: c.id,
    kind: 'web',
    ref: bv,
    sourceRef: String(sourceRef),
    locator: String(locators[c.i] ?? `字幕 第${c.i + 1}句`),   // 官方字幕是合并句，定位到 cue 区间
    excerpt: String(c.sourceText ?? c.text).slice(0, 300),   // 证据放整句原话，哪怕候选文本被截过
    contentHash: String(transcriptHash || ''),
  }));

  return {
    bv,
    sourceRef,
    sentences: sentences.length,
    candidates: candidates.length,
    taken: claims.length,
    skippedExisting,
    selected: picked.map((c) => ({ id: c.id, score: c.score, reasons: c.reasons, sentence: c.i + 1, excerpt: c.excerpt })),
    claims,
    evidence,
    relations: [],
  };
}
