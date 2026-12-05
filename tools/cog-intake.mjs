// 一条视频 → 候选包（独立链路收口，2026-11-17）
//
//   node tools/cog-intake.mjs BV1DVHA62EpB                       # 找现成文字稿 + 建包
//   node tools/cog-intake.mjs https://www.bilibili.com/video/BV1... --fetch-subs
//   node tools/cog-intake.mjs BV1... --transcript "系列素材/某标题.txt"
//   node tools/cog-intake.mjs BV1... --apply                     # 写 Source + proposed 候选（不写 accepted）
//
// 它只做四件事：找文稿、读视频元信息、建 Source、产 proposed 候选并落包。
// **接受仍然是人的事**：包里没有 approval，也不碰记忆；审阅用 cog-ingest --list / --set-status。
// 没有文稿时不会偷偷跑 GPU 转写（那是重活），只把该跑的命令打出来。
import { readFile, readdir, writeFile, mkdir, access } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { createCognitiveAdapter } from '../hub/core/cognition/index.js';
import { ingestPackage } from '../hub/core/cognition/ingest.js';
import { splitSentences } from '../hub/core/cognition/transcript.js';
import {
  buildIntakePackage, parseBv, pickTranscript, sentencesFromTranscript, stripTimestamps,
} from '../hub/core/cognition/intake.js';

const argv = process.argv.slice(2);
const has = (f) => argv.includes(f);
const arg = (f, d = '') => {
  const i = argv.indexOf(f);
  return i >= 0 ? (argv[i + 1] ?? d) : d;
};
const positional = (() => {
  const named = arg('--bv');
  if (named) return named;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i].startsWith('--')) { i++; continue; }   // 跳过参数值
    return argv[i];
  }
  return '';
})();

const root = path.resolve(import.meta.dirname, '..');
const input = positional;
let bv;
try { bv = parseBv(input); } catch (err) {
  console.error(`${err.message}\n用法：cog-intake.mjs <BV号|视频链接> [--transcript 文件] [--fetch-subs] [--apply]`);
  process.exit(2);
}

const materialDir = path.resolve(arg('--dir', 'C:/Users/<用户名>/OneDrive/文档/deepseek-harness/default-workspace/系列素材'));
const dataDir = path.resolve(arg('--data', path.join(root, 'data')));
const out = path.resolve(arg('--out', path.join(root, 'docs/cognition', `${bv}.ingest.json`)));
const limit = Number(arg('--limit', '12')) || 12;
const minScore = Number(arg('--min-score', '3')) || 3;

async function exists(p) { return access(p).then(() => true, () => false); }

// —— 0. 元信息（公开 view 接口，不需要登录）——先拿，好把标题从字幕页眉里剔掉
async function fetchMeta(id) {
  try {
    const res = await fetch(`https://api.bilibili.com/x/web-interface/view?bvid=${id}`, {
      headers: { 'user-agent': 'Mozilla/5.0' }, signal: AbortSignal.timeout(8000),
    });
    const j = await res.json();
    if (j.code !== 0 || !j.data) return null;
    return {
      title: j.data.title ?? '',
      author: j.data.owner?.name ?? '',
      publishedAt: j.data.pubdate ? new Date(j.data.pubdate * 1000).toISOString().slice(0, 10) : null,
    };
  } catch { return null; }
}
const meta = {
  title: arg('--title', ''),
  author: arg('--author', ''),
  publishedAt: arg('--date', '') || null,
};
if (!meta.title || !meta.author) {
  const fetched = await fetchMeta(bv);
  if (fetched) Object.assign(meta, { title: meta.title || fetched.title, author: meta.author || fetched.author, publishedAt: meta.publishedAt || fetched.publishedAt });
  else console.error('[元信息] 拉不到视频信息，用参数补齐：--title / --author / --date');
}
const subtitleOpts = { title: meta.title };

// —— 1. 文稿 ——
let transcript = await pickTranscript({ dir: materialDir, bv, explicit: arg('--transcript') });
// 0 字节/占位的 .txt 不算文稿（系列素材里有过）
if (transcript && stripTimestamps(transcript.text, subtitleOpts).trim().length < 50) transcript = null;
if (!transcript && has('--fetch-subs')) {
  const bili = process.env.BILI_TOOLS || path.join(path.dirname(materialDir), 'bili-whale', 'tools', 'bili.mjs');
  if (!(await exists(bili))) {
    console.error(`找不到 bili-whale：${bili}\n用 --transcript 指定文稿，或设 BILI_TOOLS`);
    process.exit(2);
  }
  const biliHome = process.env.BILI_HOME || path.join(path.dirname(materialDir), '.bili-home');
  const r = spawnSync(process.execPath, [bili, 'subtitles', bv, '--out', materialDir], {
    encoding: 'utf8', timeout: 120_000, env: { ...process.env, USERPROFILE: biliHome },
  });
  const tail = `${r.stdout ?? ''}${r.stderr ?? ''}`.trim().split(/\r?\n/).slice(-3).join('\n');
  transcript = await pickTranscript({ dir: materialDir, bv });
  if (transcript) {
    // 官方字幕的 txt 带 [mm:ss]、页眉还有标题/UP/时长。优先用同批产出的 -plain.txt（干净纯正文），
    // 没有才退回带时间戳的那份并去掉时间戳。统一落一份 <BV>-文字稿.txt，后面工具都能直接读。
    const plainFile = (await readdir(materialDir).catch(() => []))
      .filter((f) => f.startsWith(bv) && f.endsWith('-plain.txt'))
      .sort((a, b) => a.length - b.length)[0];
    const plain = plainFile
      ? await readFile(path.join(materialDir, plainFile), 'utf8')
      : stripTimestamps(transcript.text, subtitleOpts);
    const dest = path.join(materialDir, `${bv}-文字稿.txt`);
    await writeFile(dest, `${plain}\n`, 'utf8');
    transcript = { file: dest, text: plain };
    console.error(`[字幕] 拉到官方字幕 → ${dest}`);
  } else {
    console.error(`[字幕] 没拉到官方字幕（最后几行：\n${tail}\n）`);
  }
}

if (!transcript) {
  console.error([
    `没有 ${bv} 的文字稿。两条路，选一条后重跑本命令：`,
    `  1) 有官方字幕：node "${process.env.BILI_TOOLS || path.join(path.dirname(materialDir), 'bili-whale', 'tools', 'bili.mjs')}" subtitles ${bv} --out "${materialDir}"`,
    `  2) 没字幕（要走本地 ASR，吃 GPU）：`,
    `     powershell -ExecutionPolicy Bypass -File "C:/Users/<用户名>/OneDrive/文档/deepseek-harness/default-workspace/文档/tools/读视频.ps1" ${bv}`,
    `     然后：--transcript "系列素材/<标题>.txt"`,
    `（本命令不会替你跑 GPU 转写。）`,
  ].join('\n'));
  process.exit(1);
}

// —— 2. 建包 ——
// contentHash 按「落盘的那份文稿」算，和 cog-extract 的口径一致；
// 切句看文稿形状：ASR（一逗到底）走 splitSentences，官方字幕（一行一条 cue）合并成句。
const hash = createHash('sha256').update(transcript.text).digest('hex').slice(0, 16);
const parsed = sentencesFromTranscript(transcript.text, { splitSentences, title: meta.title });
const sentences = parsed.sentences;
const locators = parsed.locators;
const cog = createCognitiveAdapter({ dataDir });
await cog.reload();
const existing = {
  sources: cog.listSources(),
  claims: cog.listClaims(),
  evidence: cog.listEvidence(),
};
const built = buildIntakePackage({
  bv,
  meta,
  transcript: { file: transcript.file, hash },
  sentences,
  locators,
  existing,
  limit,
  minScore,
});

await mkdir(path.dirname(out), { recursive: true });
await writeFile(out, `${JSON.stringify(built.package, null, 2)}\n`, 'utf8');

let written = null;
if (has('--apply')) {
  const r = await ingestPackage(cog, built.package);   // 不给 status/approval → 全是 proposed
  written = { sources: r.sources.length, claims: r.claims.length, evidence: r.evidence.length };
}

const summary = {
  bv,
  title: meta.title,
  author: meta.author,
  publishedAt: meta.publishedAt,
  transcript: transcript.file,
  sha256: hash,
  sentences: sentences.length,
  candidates: built.findings.candidates,
  taken: built.findings.taken,
  relaxed: built.relaxed,
  skippedExisting: built.findings.skippedExisting,
  source: built.sourceRef,
  sourceKept: !built.source,
  out,
  written,
  health: cog.health(),
};
if (has('--json')) {
  console.log(JSON.stringify(summary, null, 2));
} else {
  console.log(`视频：${meta.title || bv}（${meta.author || '?'} ${meta.publishedAt || ''}）`);
  console.log(`文稿：${transcript.file}（${sentences.length} 句）`);
  console.log(`来源：${built.sourceRef}${built.source ? '（新建）' : '（已存在）'}`);
  console.log(`候选：${built.findings.taken}/${built.findings.candidates} 条 → ${out}${built.relaxed ? '（3 分没有够线的，已按 2 分放宽）' : ''}`);
  if (!built.findings.taken) console.log('候选：0 条。这期可能以论证为主、没有数字/因果句；可调 --min-score 2 或人工提观点。');
  console.log(`写入：${written ? `Source ${written.sources} / claim ${written.claims} / 证据 ${written.evidence}（全部 proposed）` : '未写（加 --apply 才落在图谱）'}`);
  console.log('');
  console.log('下一步：');
  console.log(`  审：node tools/cog-ingest.mjs --list`);
  console.log(`  收：node tools/cog-ingest.mjs --file "${path.relative(root, out)}" --accept --by user --reason "…"`);
  console.log(`  图：node tools/cog-view.mjs`);
}
