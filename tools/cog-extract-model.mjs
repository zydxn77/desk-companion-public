// 模型抽观点 CLI（B1 模型版，2026-11-18）
//
//   node tools/cog-extract-model.mjs BV17zJo6rEdX                 # 读现成文字稿，出候选（分组）
//   node tools/cog-extract-model.mjs BV... --group=false          # 不分组，平铺
//   node tools/cog-extract-model.mjs BV... --chunk 40 --max-items 3
//   node tools/cog-extract-model.mjs BV... --apply                # 写 proposed 候选（不写 accepted）
//
// 依赖本地 Ollama（默认 qwen35-chat；导入方法见 docs/A-出口与B1入口-切口记录-2026-11-17.md）。
// 行号协议：模型只挑行号 + 改写，原句由代码回取；校验不过的候选直接丢。
// 输出：docs/cognition/<BV>.model-candidates.json + <BV>.model-候选.md
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { createCognitiveAdapter } from '../hub/core/cognition/index.js';
import { ingestPackage } from '../hub/core/cognition/ingest.js';
import { parseBv, pickTranscript, stripTimestamps } from '../hub/core/cognition/intake.js';
import {
  buildUnits, chunkUnits, buildPrompt, parseCandidates, dedupeCandidates,
  buildThemePrompt, parseThemes, buildAssignPrompt, parseAssignments, buildPackage, DEFAULT_STOP,
} from '../hub/core/cognition/model-extract.js';

const argv = process.argv.slice(2);
const has = (f) => argv.includes(f);
const arg = (f, d = '') => {
  const i = argv.indexOf(f);
  return i >= 0 ? (argv[i + 1] ?? d) : d;
};
const flag = (f, def = true) => {
  const i = argv.indexOf(f);
  if (i < 0) return def;
  const v = String(argv[i + 1] ?? '').toLowerCase();
  return !(v === 'false' || v === '0' || v === 'no');
};

const root = path.resolve(import.meta.dirname, '..');
const materialDir = path.resolve(arg('--dir', 'C:/Users/<用户名>/OneDrive/文档/deepseek-harness/default-workspace/系列素材'));
const dataDir = path.resolve(arg('--data', path.join(root, 'data')));
const input = arg('--bv') || argv.find((a, i) => !a.startsWith('--') && !(i > 0 && argv[i - 1].startsWith('--'))) || '';
let bv;
try { bv = parseBv(input); } catch (err) {
  console.error(`${err.message}\n用法：cog-extract-model.mjs <BV号|链接> [--chunk 30] [--group=false] [--apply]`);
  process.exit(2);
}

const base = String(arg('--base', process.env.OLLAMA_BASE || 'http://127.0.0.1:11434')).replace(/\/+$/, '');
const model = arg('--model', process.env.COG_MODEL || 'qwen35-chat');
const chunkSize = Number(arg('--chunk', '30')) || 30;
const maxItems = Number(arg('--max-items', '3')) || 3;
const doGroup = flag('--group', true);
const outBase = path.resolve(arg('--out', path.join(root, 'docs/cognition', `${bv}.model-candidates`)));

// 服务在不在，先探一下（省得跑一半才报）
try {
  await fetch(`${base}/api/tags`, { signal: AbortSignal.timeout(5000) });
} catch (err) {
  console.error(`连不上本地模型服务：${base}\n先开 Ollama：ollama serve；模型：ollama create qwen35-chat -f Modelfile\n（${err?.message ?? err}）`);
  process.exit(2);
}

const transcript = await pickTranscript({ dir: materialDir, bv, explicit: arg('--transcript') });
if (!transcript || stripTimestamps(transcript.text).trim().length < 50) {
  console.error(`没有 ${bv} 的文字稿。先跑 cog-intake --fetch-subs，或用 --transcript 指定。`);
  process.exit(1);
}

const cog = createCognitiveAdapter({ dataDir });
await cog.reload();
const src = cog.listSources().find((s) => String(s.ref) === bv);
if (!src) {
  console.error(`图谱里没有来源 ${bv}。先跑：node tools/cog-intake.mjs ${bv} --apply`);
  process.exit(1);
}
const hash = String(src.meta?.transcript?.sha256 ?? src.contentHash ?? '');
const existingIds = new Set(cog.listClaims().map((c) => c.id));
const existingTexts = new Set(cog.listClaims().map((c) => c.text));

async function callModel(prompt, { numPredict = 900, signal } = {}) {
  const res = await fetch(`${base}/api/generate`, {
    method: 'POST',
    headers: { 'content-type': 'application/json; charset=utf-8' },
    body: JSON.stringify({
      model, prompt, raw: true, stream: false,
      options: { temperature: 0.2, num_predict: numPredict, num_ctx: 16384, stop: DEFAULT_STOP },
    }),
    signal: signal ?? AbortSignal.timeout(600_000),
  });
  if (!res.ok) throw new Error(`模型服务返回 ${res.status}`);
  const j = await res.json();
  return String(j.response ?? '');
}

const units = buildUnits(transcript.text);
const chunks = chunkUnits(units, chunkSize);
console.error(`[模型] ${model} @ ${base}；${units.length} 个单元 → ${chunks.length} 块（每块 ${chunkSize}）`);

const t0 = Date.now();
const collected = [];
let dropped = 0;
for (const [k, chunk] of chunks.entries()) {
  const started = Date.now();
  let response = '';
  try {
    response = await callModel(buildPrompt(chunk, { maxItems }));
  } catch (err) {
    console.error(`[块 ${k + 1}/${chunks.length}] 调用失败：${err?.message ?? err}`);
    continue;
  }
  const r = parseCandidates(response, { units });
  dropped += r.dropped;
  collected.push(...r.candidates);
  console.error(`[块 ${k + 1}/${chunks.length}] ${((Date.now() - started) / 1000).toFixed(1)}s  收 ${r.candidates.length}/${r.candidates.length + r.dropped}`);
}
let candidates = dedupeCandidates(collected)
  .filter((c) => !existingIds.has(`c-${bv}-m${c.lines[0]}`) && !existingTexts.has(c.text));

let groups = null;
if (doGroup && candidates.length >= 4) {
  for (let attempt = 1; attempt <= 2 && !groups; attempt += 1) {
    const started = Date.now();
    try {
      // 两段式：先要 4-6 个主题，再让每条归到原词之一；两次里任何一次校验不过就重来。
      const themes = parseThemes(await callModel(buildThemePrompt(candidates), { numPredict: 400 }));
      if (!themes) { console.error(`[分组] 第 ${attempt} 次：主题词没解析出来`); continue; }
      const assigned = parseAssignments(
        await callModel(buildAssignPrompt(candidates, themes), { numPredict: 2000 }),
        candidates.length, themes,
      );
      groups = assigned;
      console.error(`[分组] 第 ${attempt} 次：${themes.join(' / ')} → ${groups ? `${groups.length} 组` : '归组校验不过'}  ${((Date.now() - started) / 1000).toFixed(1)}s`);
    } catch (err) {
      console.error(`[分组] 第 ${attempt} 次调用失败：${err?.message ?? err}`);
    }
  }
  if (!groups) console.error('[分组] 两次都不过，退回平铺');
}

// 输出：JSON + Markdown（分组或平铺）
await mkdir(path.dirname(outBase), { recursive: true });
const data = {
  bv, model, chunkSize, units: units.length, total: candidates.length, dropped,
  groups: groups ? groups.map((g) => ({
    label: g.label,
    items: g.items.map((n) => {
      const c = candidates[n - 1];
      return { lines: c.lines, text: c.text, quote: c.quote };
    }),
  })) : [{ label: '全部', items: candidates.map((c) => ({ lines: c.lines, text: c.text, quote: c.quote })) }],
};
await writeFile(`${outBase}.json`, `${JSON.stringify(data, null, 2)}\n`, 'utf8');

const md = [`# ${bv} 模型候选（${model}，共 ${candidates.length} 条）`, '', '> 文本是模型改写；quote 按行号回取；校验：行号范围、长度、数字必须出现在原句里。', ''];
for (const g of data.groups) {
  md.push(`## ${g.label}（${g.items.length} 条）`, '');
  g.items.forEach((it, i) => {
    md.push(`- **${i + 1}** ｜ 字幕 第${it.lines[0]}–${it.lines[1]}句`);
    md.push(`  - 观点：${it.text}`);
    md.push(`  - 原句：${it.quote}`);
  });
  md.push('');
}
await writeFile(`${outBase}.md`, md.join('\n'), 'utf8');

let written = null;
if (has('--apply')) {
  const pkg = buildPackage({ bv, sourceRef: src.id, hash, candidates, scope: arg('--scope', '') });
  const r = await ingestPackage(cog, pkg);
  written = { claims: r.claims.length, evidence: r.evidence.length };
}

const secs = ((Date.now() - t0) / 1000).toFixed(1);
const summary = {
  bv, title: src.title, model, chunks: chunks.length, units: units.length,
  candidates: candidates.length, dropped, groups: groups ? groups.length : 0,
  out: { json: `${outBase}.json`, md: `${outBase}.md` },
  written, health: cog.health(), seconds: Number(secs),
};
if (has('--json')) console.log(JSON.stringify(summary, null, 2));
else {
  console.log(`${bv} ${src.title ?? ''}`);
  console.log(`块 ${chunks.length} / 单元 ${units.length}；候选 ${candidates.length} 条（校验丢弃 ${dropped}）${groups ? `，${groups.length} 组` : ''}`);
  console.log(`→ ${outBase}.json\n→ ${outBase}.md`);
  console.log(written ? `已写 proposed：claim ${written.claims} / 证据 ${written.evidence}` : '未写图（加 --apply 才写 proposed）');
  console.log(`耗时 ${secs}s`);
}
