// 一条视频 → 候选包（B1 入口的收口，2026-11-17）
//
// 现状的手工链是：找字幕/转写 → 手写入库包（来源 + 观点）→ suggest → 人审。
// 这里把「找文稿、读元信息、建 Source、产 proposed 候选」并成一件事；
// **接受仍然是人**：输出包里全是 proposed，不带 approval，也不会写记忆。
//
// 纯函数只做「怎么读、怎么组包」，网络与进程交给 CLI（tools/cog-intake.mjs）。

import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { makeSource } from './index.js';
import { suggestClaims } from './suggest.js';

export function parseBv(input) {
  const s = String(input ?? '').trim();
  const m = s.match(/BV[0-9A-Za-z]{10}/);
  if (!m) throw new Error(`认不出 BV 号：${input}`);
  return m[0];
}

// 文稿优先级：显式指定 > <BV>-文字稿.txt > <BV>*.txt（排除 srt/json；官方 plain 优先于带时间戳的）。
export async function pickTranscript({ dir, bv, explicit = '' }) {
  if (explicit) {
    const text = await readFile(path.resolve(explicit), 'utf8').catch(() => null);
    if (text == null) throw new Error(`读不到指定文稿：${explicit}`);
    return { file: path.resolve(explicit), text };
  }
  const direct = path.join(dir, `${bv}-文字稿.txt`);
  const hit = await readFile(direct, 'utf8').catch(() => null);
  if (hit != null) return { file: direct, text: hit };
  const all = await readdir(dir).catch(() => []);
  const near = all
    .filter((f) => f.startsWith(bv) && /\.txt$/i.test(f) && !/\.srt$/i.test(f))
    .sort((a, b) => (Number(b.endsWith('-plain.txt')) - Number(a.endsWith('-plain.txt'))) || (a.length - b.length));
  for (const f of near) {
    const file = path.join(dir, f);
    const text = await readFile(file, 'utf8').catch(() => null);
    if (text != null) return { file, text };
  }
  return null;
}

// 带时间戳的官方字幕 → 干净的 cue 行（去掉标题/UP/时长页眉、序号、时间轴）。
const HEADER_RE = /(BV[0-9A-Za-z]{10}|\b\d+\s*s\s*$)/;
export function cueLines(text, { title = '' } = {}) {
  const t = String(title ?? '').trim();
  return String(text ?? '')
    .split(/\r?\n/)
    .map((line) => line.replace(/^\[\d{1,2}:\d{2}(?::\d{2})?\]\s*/, '').trim())
    .filter((line) => line && !/^\d+$/.test(line) && !/^\d{2}:\d{2}:\d{2},\d{3}\s*-->/.test(line))
    .filter((line) => !HEADER_RE.test(line))
    .filter((line) => !t || line !== t);   // 带时间戳的 txt 页眉第一行是视频标题
}

// SRT/带时间戳的 txt → 纯文本（官方字幕的 .txt 每行是 [mm:ss] 正文）
export function stripTimestamps(text, opts = {}) {
  return cueLines(text, opts).join('\n');
}

// 官方字幕的 cue 很短（十几个字），单条当 claim 是碎片。合并成 40–90 字的「句」，
// 记下起止 cue 号（证据定位到「字幕 第N–M句」），后面人工校对方便。
export function sentencesFromCues(text, { target = 40, max = 100, title = '' } = {}) {
  const cues = cueLines(text, { title });
  const sentences = [];
  const locators = [];
  let buf = '';
  let start = 0;
  cues.forEach((line, idx) => {
    if (!buf) start = idx + 1;
    buf += line;
    const done = buf.length >= target || /[。！？!?]$/.test(line) || buf.length >= max;
    if (!done) return;
    sentences.push(buf.slice(0, max));
    const end = idx + 1;
    locators.push(start === end ? `字幕 第${start}句` : `字幕 第${start}–${end}句`);
    buf = '';
  });
  if (buf) {
    const end = cues.length;
    sentences.push(buf.slice(0, max));
    locators.push(start === end ? `字幕 第${start}句` : `字幕 第${start}–${end}句`);
  }
  return { sentences, locators };
}

// 文稿可能是 ASR 一逗到底的一段，也可能是官方字幕一行一条 cue：按形状选切法。
export function sentencesFromTranscript(text, { splitSentences, title = '' }) {
  const lines = String(text ?? '').split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  const median = lines.length
    ? [...lines.map((l) => l.length)].sort((a, b) => a - b)[Math.floor(lines.length / 2)]
    : 0;
  // 多行 + 每行都不长 → 是字幕 cue（ASR 文稿通常一两行、且很长）
  if (lines.length >= 5 && median <= 40) return sentencesFromCues(text, { title });
  const sentences = splitSentences(text);
  return { sentences, locators: sentences.map((_, i) => `字幕 第${i + 1}句`) };
}

// 组包：Source（没有就建一个）+ proposed 候选 + 原句证据。接受状态永远不在这里决定。
export function buildIntakePackage({
  bv, meta = {}, transcript = null, sentences = [], locators = [],
  existing = { sources: [], claims: [], evidence: [] }, limit = 12, minScore = 3,
} = {}) {
  const existingSource = (existing.sources ?? []).find((s) => String(s.ref) === bv);
  const src = existingSource ?? makeSource({
    kind: 'video',
    ref: bv,
    title: String(meta.title ?? '').slice(0, 200),
    author: String(meta.author ?? '').slice(0, 80),
    publishedAt: meta.publishedAt ?? null,
    trustLevel: 'low',
    contentHash: String(transcript?.hash ?? ''),
    meta: transcript ? { transcript: { file: String(transcript.file), sha256: transcript.hash, sentences: sentences.length } } : {},
  });
  const existingIds = new Set((existing.claims ?? []).map((c) => c.id));
  const existingTexts = new Set((existing.claims ?? []).map((c) => c.text));
  const run = (ms) => suggestClaims({
    sentences,
    locators,
    sourceRef: src.id,
    bv,
    transcriptHash: String(transcript?.hash ?? ''),
    limit,
    minScore: ms,
    existingIds,
    existingTexts,
  });
  let findings = run(minScore);
  let relaxed = false;
  // 纯论证、没数字没归属的视频会一条都够不到 3 分；这时按 2 分再找一遍，
  // 结果在输出里标 relaxed，人审时知道这批是「放宽过」的。
  if (!findings.taken && minScore > 2) {
    const relaxedFindings = run(2);
    if (relaxedFindings.taken) { findings = relaxedFindings; relaxed = true; }
  }
  return {
    source: existingSource ? null : src,     // 已存在就不重复写
    sourceRef: src.id,
    relaxed,
    findings,
    package: {
      sources: existingSource ? [] : [src],
      claims: findings.claims,
      evidence: findings.evidence,
      relations: [],
    },
  };
}
