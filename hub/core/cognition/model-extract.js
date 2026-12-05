// 本地/云端模型抽观点（B1 的模型版，2026-11-18）
//
// 与规则版（suggest.js）的分工：
//   - 规则版：快、零成本，靠关键词找「像观点」的句子；
//   - 模型版：读一段上下文再挑+改写，召回与可读性更好，代价是慢。
//
// 关键设计：**行号协议**。模型只回「哪几行 + 改写后的一句话」，原句由代码按行号取，
// 所以模型没有机会伪造证据；校验器再查行号范围、长度、数字是否都在原句里。
// 状态永远是 proposed；接受仍要人批。

import { splitSentences } from './transcript.js';
import { cueLines } from './intake.js';

// 字幕正文 → 带编号的单元：官方字幕按 cue 行；ASR 一逗到底的按句子切。
export function buildUnits(text) {
  const lines = String(text ?? '').split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  const median = lines.length
    ? [...lines.map((l) => l.length)].sort((a, b) => a - b)[Math.floor(lines.length / 2)]
    : 0;
  const items = lines.length >= 5 && median <= 40 ? cueLines(text) : splitSentences(text);
  return items.map((s, i) => ({ i: i + 1, text: s }));
}

export function chunkUnits(units, size = 30) {
  const n = Math.max(1, Math.floor(Number(size) || 30));
  const out = [];
  for (let k = 0; k < units.length; k += n) out.push(units.slice(k, k + n));
  return out;
}

// ChatML + 手动闭合思考段：这台机器上的 Qwen3.5 没有关思考的开关，
// 直接给 assistant 开头塞结束标记，否则输出预算全烧在 thinking 里（实测 900 token 都不够）。
export const END_THINK = '<｜end▁of▁thinking｜>';

export function buildPrompt(chunk, { maxItems = 3 } = {}) {
  const numbered = chunk.map((u) => `${u.i}| ${u.text}`).join('\n');
  return [
    '<|im_start|>system', '你是资料提炼器。只输出 JSON 数组，不要解释。', '<|im_end|>',
    '<|im_start|>user',
    '下面是一部视频的字幕片段，每行是「行号|正文」。',
    `挑出 0-${maxItems} 条可独立成立的观点或事实；跳过寒暄、问句、纯过渡、纯比喻。`,
    '每条给：lines（支撑它的连续行号，起止两个整数）；text（把这几行的意思写成一句完整的中文，数字和人名必须与原文一致，不许添加原文没有的信息）。',
    '只输出：[{"lines":[12,13],"text":"..."}]；没有就输出 []。',
    '', '字幕：', numbered,
    '<|im_end|>',
    '<|im_start|>assistant', END_THINK, '',
  ].join('\n');
}

export const DEFAULT_STOP = ['<|im_end|>', '<|im_start|>', '<|endoftext|>'];

function stripThinking(text) {
  const s = String(text ?? '');
  const endThink = '</think>';
  const a = s.lastIndexOf(endThink);
  const b = s.lastIndexOf(END_THINK);
  if (a < 0 && b < 0) return s;
  return a > b ? s.slice(a + endThink.length) : s.slice(b + END_THINK.length);
}

function jsonArray(s) {
  const text = String(s).replace(/```(?:json)?/gi, '');
  const a = text.indexOf('[');
  const b = text.lastIndexOf(']');
  if (a < 0 || b <= a) return null;
  try { return JSON.parse(text.slice(a, b + 1)); } catch { return null; }
}

// 解析 + 校验：行号必须在范围内且有序，text 不能是碎片，数字必须出现在原句里。
export function parseCandidates(response, { units, maxText = 240, minText = 12 } = {}) {
  const arr = jsonArray(stripThinking(response));
  if (!Array.isArray(arr)) return { candidates: [], dropped: 1, reason: 'no-json' };
  const byIndex = new Map(units.map((u) => [u.i, u]));
  const out = [];
  let dropped = 0;
  const seen = new Set();
  for (const item of arr) {
    const raw = Array.isArray(item?.lines) ? item.lines : [];
    const [a, b] = raw;
    if (!Number.isInteger(a) || !Number.isInteger(b) || a > b) { dropped += 1; continue; }
    if (!byIndex.has(a) || !byIndex.has(b)) { dropped += 1; continue; }
    const quote = units.filter((u) => u.i >= a && u.i <= b).map((u) => u.text).join('');
    if (!quote) { dropped += 1; continue; }
    const text = String(item?.text ?? '').replace(/\s+/g, ' ').trim();
    if (text.length < minText || text.length > maxText) { dropped += 1; continue; }
    const nums = text.match(/\d+(?:\.\d+)?/g) ?? [];
    if (!nums.every((n) => quote.includes(n))) { dropped += 1; continue; }
    const key = `${a}-${b}`;
    if (seen.has(key)) { dropped += 1; continue; }
    seen.add(key);
    out.push({ lines: [a, b], text, quote });
  }
  return { candidates: out, dropped, reason: null };
}

export function dedupeCandidates(list) {
  const seenRange = new Set();
  const seenText = new Set();
  const out = [];
  for (const c of list) {
    const key = `${c.lines[0]}-${c.lines[1]}`;
    const t = String(c.text).replace(/\s+/g, '');
    if (seenRange.has(key) || seenText.has(t)) continue;
    seenRange.add(key);
    seenText.add(t);
    out.push(c);
  }
  return out;
}

// 分组（可选）：两段式 —— 先让模型列 4-6 个主题，再让它把每条归到「原词」之一。
// 直接让它一条一个标签会漂成 35 个组；给一个封闭主题集，重复/漏项/乱造都能当场判出来。
export function buildThemePrompt(candidates) {
  const list = candidates.map((c, i) => `${i + 1}| ${c.text}`).join('\n');
  return [
    '<|im_start|>system', '只输出要求的格式，不要解释。', '<|im_end|>',
    '<|im_start|>user',
    '下面是一组资料观点。给它们列 4-6 个主题词，每个不超过 6 个字，每行一个词，不要编号、不要解释。',
    '', list,
    '<|im_end|>',
    '<|im_start|>assistant', END_THINK, '',
  ].join('\n');
}

export function parseThemes(response) {
  const rows = stripThinking(response)
    .split(/\r?\n/)
    .map((s) => s.replace(/^[\s\d.、)\-*]+/, '').replace(/[`"'“”]/g, '').trim())
    .filter((s) => s && s.length <= 8 && !/[|｜]/.test(s));
  const themes = [];
  for (const t of rows) if (!themes.includes(t)) themes.push(t);
  return themes.length >= 3 && themes.length <= 8 ? themes.slice(0, 6) : null;
}

export function buildAssignPrompt(candidates, themes) {
  const list = candidates.map((c, i) => `${i + 1}| ${c.text}`).join('\n');
  return [
    '<|im_start|>system', '只输出「编号|主题」的行，不要解释。', '<|im_end|>',
    '<|im_start|>user',
    `把下面每条观点归到这些主题之一，只许用原词：${themes.join('、')}。`,
    `逐条输出：编号|主题。必须覆盖 1 到 ${candidates.length}，每条恰好一次。`,
    '', list,
    '<|im_end|>',
    '<|im_start|>assistant', END_THINK, '',
  ].join('\n');
}

export function parseAssignments(response, count, themes) {
  const allowed = new Set(themes);
  const rows = [];
  for (const line of stripThinking(response).split(/\r?\n/)) {
    const m = line.match(/^\s*(\d+)\s*[|｜：:]\s*(.+?)\s*$/);
    if (!m) continue;
    const n = Number(m[1]);
    const theme = String(m[2]).replace(/[`"'“”]/g, '').trim();
    if (!allowed.has(theme) || n < 1 || n > count) continue;
    rows.push({ n, theme });
  }
  const seen = new Set();
  for (const r of rows) {
    if (seen.has(r.n)) return null;
    seen.add(r.n);
  }
  if (seen.size !== count) return null;
  const byTheme = new Map();
  for (const r of rows.sort((a, b) => a.n - b.n)) {
    if (!byTheme.has(r.theme)) byTheme.set(r.theme, []);
    byTheme.get(r.theme).push(r.n);
  }
  return themes.filter((t) => byTheme.has(t)).map((t) => ({ label: t, items: byTheme.get(t) }));
}

// 候选 → proposed 入库包（Source 已有，不重复写）
export function buildPackage({ bv, sourceRef, hash = '', candidates, scope = '' }) {
  const claims = candidates.map((c) => ({
    id: `c-${bv}-m${c.lines[0]}`,
    text: c.text,
    source: { kind: 'web', ref: bv },
    sourceRefs: [String(sourceRef)],
    attribution: { kind: 'source', ref: String(sourceRef) },
    stance: 'asserts',
    scope,
    status: 'proposed',
    approval: null,
    confidence: 0.5,
    contextScope: [],
    memoryRefs: [],
  }));
  const evidence = candidates.map((c) => ({
    id: `e-${bv}-m${c.lines[0]}`,
    claimId: `c-${bv}-m${c.lines[0]}`,
    kind: 'web',
    ref: bv,
    sourceRef: String(sourceRef),
    locator: `字幕 第${c.lines[0]}–${c.lines[1]}句`,
    excerpt: String(c.quote).slice(0, 300),
    contentHash: String(hash),
  }));
  return { sources: [], claims, evidence, relations: [] };
}
