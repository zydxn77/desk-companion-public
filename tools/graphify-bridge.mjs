// Graphify 桥接 CLI（X5，契约验证阶段）
//
//   node tools/graphify-bridge.mjs --export docs/cognition/graphify-fake-export.json          # 干跑，只打印映射结果
//   node tools/graphify-bridge.mjs --export … --apply --dir data/cognition-test               # 真写（建议先写临时目录）
//
// 默认 dry-run：桥接只产 proposed，落盘与否不影响「能不能进上下文」——那是人工批准的活。

import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { applyGraphifyExport, mapGraphifyExport } from '../hub/core/cognition/graphify.js';

const argv = process.argv.slice(2);
const has = (f) => argv.includes(f);
const arg = (f, d = '') => {
  const i = argv.indexOf(f);
  return i >= 0 ? (argv[i + 1] ?? d) : d;
};

const file = arg('--export');
if (!file) { console.error('要 --export <graphify 导出.json>'); process.exit(2); }
const exp = JSON.parse(await readFile(path.resolve(file), 'utf8'));
const dir = arg('--dir', '');

if (!has('--apply')) {
  const p = mapGraphifyExport(exp);
  console.log(JSON.stringify({
    dryRun: true,
    sources: p.sources.map((s) => `${s.id} → ${s.title}`),
    claims: p.claims.length,
    evidence: p.evidence.length,
    relations: p.relations.map((r) => `${r.type}${r.status === 'unresolved' ? '(未定案)' : ''}`),
    warnings: p.warnings,
  }, null, 2));
  process.exit(0);
}

if (!dir) { console.error('--apply 要 --dir <目标数据目录>（别直接写 data/，先验）'); process.exit(2); }
const r = await applyGraphifyExport(exp, { dataDir: dir });
console.log(JSON.stringify({
  written: true,
  dir,
  sources: r.sources.length,
  claims: r.claims.length,
  evidence: r.evidence.length,
  relations: r.relations.length,
  warnings: r.warnings,
  health: r.health,
}, null, 2));
