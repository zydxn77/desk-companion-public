// 判断材料 CLI（A-出口，2026-11-17）
//
//   node tools/cog-brief.mjs --query "分配"                 # 打到终端，直接看/复制给 DS
//   node tools/cog-brief.mjs --query "分配" --out brief.md  # 另存一份
//   node tools/cog-brief.mjs --query "税制" --limit 5 --max 900
//
// 只读：不写图、不写记忆、不产生 claim。判断本身请走 cog-trace.mjs 留痕。
import { writeFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { createCognitiveAdapter } from '../hub/core/cognition/index.js';
import { buildBrief } from '../hub/core/cognition/brief.js';

const argv = process.argv.slice(2);
const has = (f) => argv.includes(f);
const arg = (f, d = '') => {
  const i = argv.indexOf(f);
  return i >= 0 ? (argv[i + 1] ?? d) : d;
};

const query = arg('--query');
if (!query) {
  console.error('用法：--query <主题/问句> [--limit 3] [--max 600] [--out 文件.md]');
  process.exit(2);
}

const dataDir = path.resolve(arg('--dir', path.join(import.meta.dirname, '..', 'data')));
const cog = createCognitiveAdapter({ dataDir });
await cog.reload();

const limit = Number(arg('--limit', '3')) || 3;
const maxChars = Number(arg('--max', '600')) || 600;
const brief = buildBrief(cog, { query, limit, maxChars });
if (!brief.text) {
  console.error(`没有命中：${query}（换个说法，或先往图里加观点）`);
  process.exit(1);
}

const out = arg('--out');
if (out) {
  const dest = path.resolve(out);
  await mkdir(path.dirname(dest), { recursive: true });
  await writeFile(dest, `${brief.text}\n`, 'utf8');
}

if (has('--json')) {
  console.log(JSON.stringify({ query, claimIds: brief.claimIds, trimmed: brief.trimmed, chars: brief.text.length, out: out ? path.resolve(out) : null }, null, 2));
} else {
  console.log(brief.text);
  if (brief.trimmed) console.error('（已按 --max 截断；要看全量就调大 --max）');
}
