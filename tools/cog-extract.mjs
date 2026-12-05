// X4-B2：把观点锚定到「字幕正文」的句子（证据升级：简介 → 原话）
//
//   node tools/cog-extract.mjs --source BV1z1YV6REDU            # 看候选锚点（不写）
//   node tools/cog-extract.mjs --source BV1z1YV6REDU --apply    # 写入证据
//   node tools/cog-extract.mjs --source BV1z1YV6REDU --key      # 打印含数字/比例的句子（供人工提新观点）
//
// 只做三件事：切句、按关键词重合给候选、把选中的句子写成证据。
// **它不生成观点** —— 观点由人（或人工整理）定，工具只负责「证据指得回原句」。
//
// 转写文本是 ASR，有同音错字；证据里记 contentHash，未来校对后能看出是哪个版本。

import { createHash } from 'node:crypto';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { createCognitiveAdapter } from '../hub/core/cognition/index.js';
import { ingestPackage } from '../hub/core/cognition/ingest.js';
import { splitSentences } from '../hub/core/cognition/transcript.js';
import { suggestClaims } from '../hub/core/cognition/suggest.js';

const argv = process.argv.slice(2);
const has = (f) => argv.includes(f);
const arg = (f, d = '') => {
  const i = argv.indexOf(f);
  return i >= 0 ? (argv[i + 1] ?? d) : d;
};

const root = path.resolve(import.meta.dirname, '..');
const materialDir = arg('--dir', 'C:/Users/<用户名>/OneDrive/文档/deepseek-harness/default-workspace/系列素材');
const bv = arg('--source');
if (!bv) { console.error('要 --source BV号'); process.exit(2); }

const file = path.join(materialDir, `${bv}-文字稿.txt`);
const raw = await readFile(file, 'utf8').catch(() => null);
if (!raw) { console.error(`读不到字幕正文：${file}`); process.exit(2); }
const hash = createHash('sha256').update(raw).digest('hex').slice(0, 16);

// 切句在 hub/core/cognition/transcript.js（候选抽取与证据锚定共用一份口径）。

const STOP = new Set(['什么', '今天', '怎么', '这个', '那个', '我们', '他们', '你们', '没有', '就是', '不是', '还是', '已经', '现在', '时候', '因为', '所以', '但是', '如果', '可能', '一个', '可以', '知道', '觉得', '其实', '他们', '自己', '这样', '那样', '不是', '很多', '这些', '那些']);
function tokensOf(s) {
  const t = new Set();
  for (const m of String(s).match(/[\u4e00-\u9fa5]{2,}/g) ?? []) {
    for (let i = 0; i + 2 <= m.length; i++) {
      const x = m.slice(i, i + 2);
      if (!STOP.has(x)) t.add(x);
    }
  }
  for (const m of String(s).match(/[a-z0-9]{2,}/gi) ?? []) t.add(m.toLowerCase());
  return t;
}

const sentences = splitSentences(raw);
const dataDir = path.resolve(arg('--data', path.join(root, 'data')));
const cog = createCognitiveAdapter({ dataDir });
await cog.reload();

const sources = cog.listSources();
const src = sources.find((s) => String(s.ref) === bv);
if (!src) { console.error(`图谱里没有这个来源：${bv}`); process.exit(2); }

// 已经锚到字幕的证据（避免重复）
const existing = new Set(
  cog.listEvidence()
    .filter((e) => e.sourceRef === src.id && String(e.locator).startsWith('字幕'))
    .map((e) => `${e.claimId}|${e.locator}`),
);

const claims = cog.listClaims().filter((c) => (c.sourceRefs ?? []).includes(src.id) && !c.invalidatedAt);

// --extra <包.json>：人工整理的新观点 + 用「短语」指定证据句（工具负责找句号、取原句，避免手抄出错）
if (has('--extra')) {
  const pkgFile = arg('--extra');
  const pkg = JSON.parse(await readFile(path.resolve(pkgFile), 'utf8'));
  // 一个包可以跨多期：按当前 --source 过滤（观点 sourceRefs 含它、证据/关系两端都在其中）
  const mine = (pkg.claims ?? []).filter((c) => (c.sourceRefs ?? []).includes(src.id));
  const mineIds = new Set(mine.map((c) => c.id));
  const myEvidence = (pkg.evidence ?? []).filter((e) => mineIds.has(e.claimId));
  const myRelations = (pkg.relations ?? []).filter((r) => mineIds.has(r.from) || mineIds.has(r.to));
  const approval = { by: arg('--by', 'user'), mode: 'batch', reason: arg('--reason', '字幕正文补证'), at: new Date().toISOString() };
  const added = { claims: [], evidence: [], relations: [], missing: [] };
  for (const c of mine) {
    const exists = cog.listClaims().find((x) => x.id === c.id);
    if (!exists) await cog.addClaim({ ...c, status: 'accepted', approval });
    added.claims.push(c.id);
  }
  for (const e of myEvidence) {
    const sIdx = sentences.findIndex((s) => s.includes(e.find));
    if (sIdx < 0) { added.missing.push(e.claimId + ':' + e.find); continue; }
    const locator = `字幕 第${sIdx + 1}句`;
    if (cog.listEvidence().some((x) => x.claimId === e.claimId && x.locator === locator)) continue;
    await cog.addEvidence({ claimId: e.claimId, kind: 'web', ref: bv, sourceRef: src.id, locator, excerpt: sentences[sIdx].slice(0, 300), contentHash: hash });
    added.evidence.push(`${e.claimId}@${locator}`);
  }
  for (const r of myRelations) {
    if (cog.listRelations().some((x) => x.id === r.id)) continue;
    await cog.link(r);
    added.relations.push(r.id);
  }
  await cog.addSource({ ...src, contentHash: hash, meta: { ...(src.meta ?? {}), transcript: { file, sha256: hash, sentences: sentences.length } } });
  console.log(JSON.stringify({ bv, ...added, health: cog.health() }, null, 2));
  process.exit(0);
}

// --suggest：字幕正文 → proposed 候选（带原句锚点）。这就是 B1 的入口：
// 工具只产候选，人用 --list / --set-status 或入库包审。**永远不产 accepted。**
if (has('--suggest')) {
  const findings = suggestClaims({
    sentences,
    sourceRef: src.id,
    bv,
    transcriptHash: hash,
    limit: Number(arg('--limit', '12')) || 12,
    minScore: Number(arg('--min-score', '3')) || 3,
    existingIds: new Set(cog.listClaims().map((c) => c.id)),
    existingTexts: new Set(cog.listClaims().map((c) => c.text)),
  });
  const pkg = { sources: [], claims: findings.claims, evidence: findings.evidence, relations: [] };
  const out = arg('--out');
  if (out) {
    const dest = path.resolve(out);
    await mkdir(path.dirname(dest), { recursive: true });
    await writeFile(dest, `${JSON.stringify(pkg, null, 2)}\n`, 'utf8');
  }
  let written = null;
  if (has('--apply')) {
    const r = await ingestPackage(cog, pkg);   // 不给 approval、不给 status → 全部 proposed
    written = { claims: r.claims.length, evidence: r.evidence.length };
  }
  console.log(JSON.stringify({
    bv,
    source: src.id,
    transcript: file,
    sha256: hash,
    sentences: findings.sentences,
    candidates: findings.candidates,
    taken: findings.taken,
    skippedExisting: findings.skippedExisting,
    selected: findings.selected,
    out: out ? path.resolve(out) : null,
    written,
    health: cog.health(),
    package: out ? undefined : pkg,
  }, null, 2));
  process.exit(0);
}

if (has('--key')) {  // 含数字/比例/因果词的句子：正文里的「硬信息」，供人工提新观点用
  const pick = sentences
    .map((s, i) => ({ i, s }))
    .filter(({ s }) => /(\d+(\.\d+)?\s*%|\d+\s*万|\d+\s*亿|\d+\s*倍|\d+\s*分|\d+\s*年|\d+\s*个国家)/.test(s))
    .map(({ i, s }) => ({ i, s }));
  console.log(JSON.stringify(pick, null, 2));
  process.exit(0);
}

const report = [];
for (const c of claims) {
  const ct = tokensOf(c.text);
  const ranked = sentences.map((s, i) => {
    const st = tokensOf(s);
    let hit = 0;
    for (const t of ct) if (st.has(t)) hit += 1;
    // 归一化：长句天然命中多，要按长度打折，否则证据总是那段最长的话
    return { i, s, hit, score: hit / Math.log2(8 + s.length) };
  }).sort((a, b) => b.score - a.score).slice(0, 3);
  const best = ranked[0];
  report.push({ claimId: c.id, text: c.text, best: best && best.hit >= 3 ? { i: best.i, hit: best.hit, s: best.s.slice(0, 120) } : null, top: ranked.map((r) => ({ i: r.i, hit: r.hit, s: r.s.slice(0, 80) })) });
}

if (!has('--apply')) {
  console.log(JSON.stringify({ source: src.id, bv, transcript: file, sha256: hash, sentences: sentences.length, report }, null, 2));
  process.exit(0);
}

// 写证据：只写「命中足够」的第一名；locator 记句号 + 字符区间，excerpt 就是原句
let written = 0;
for (const r of report) {
  if (!r.best) continue;
  const locator = `字幕 第${r.best.i + 1}句`;
  if (existing.has(`${r.claimId}|${locator}`)) continue;
  const s = sentences[r.best.i];
  await cog.addEvidence({
    claimId: r.claimId,
    kind: 'web',
    ref: bv,
    sourceRef: src.id,
    locator,
    excerpt: s.slice(0, 300),
    contentHash: hash,
  });
  written += 1;
}

await cog.addSource({ ...src, contentHash: hash, meta: { ...(src.meta ?? {}), transcript: { file, sha256: hash, sentences: sentences.length } } });

console.log(JSON.stringify({ source: src.id, bv, sentences: sentences.length, anchored: written, skippedNoMatch: report.filter((r) => !r.best).length }, null, 2));
