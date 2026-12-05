// 认知图谱可视化（X4-view）
//
//   node tools/cog-view.mjs                    # 生成 docs/cognition/graph-<日期>.html
//   node tools/cog-view.mjs --out 某处.html
//
// 生成的是**自包含**页面：数据内嵌、不联网、双击就能看。
// 数据永远从 data/cognition/graph.jsonl 现读 —— 图是快照，不是真相源。

import { readFile, writeFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { store as defaultStore } from '../hub/store/index.js';
import { buildViewModel } from '../hub/core/cognition/view.js';

const argv = process.argv.slice(2);
const arg = (f, d = '') => {
  const i = argv.indexOf(f);
  return i >= 0 ? (argv[i + 1] ?? d) : d;
};

const root = path.resolve(import.meta.dirname, '..');
const file = path.join(root, 'data', 'cognition', 'graph.jsonl');
const rows = await defaultStore.readJsonl(file).catch(() => []);

// 同一对象可能被追加过多次（重跑/更新字段）：按 kind+id 只留最后一条再画
const byKey = new Map();
for (const r of rows) {
  const id = r?.source?.id ?? r?.claim?.id ?? r?.evidence?.id ?? r?.relation?.id ?? r?.trace?.id;
  const key = id == null ? `${r?.kind}|${byKey.size}` : `${r?.kind}|${id}`;
  byKey.set(key, r);
}
const rowsUniq = [...byKey.values()];

const sources = rowsUniq.filter((r) => r?.kind === 'source').map((r) => r.source);
const claims = rowsUniq.filter((r) => r?.kind === 'claim').map((r) => r.claim);
const evidence = rowsUniq.filter((r) => r?.kind === 'evidence').map((r) => r.evidence);
const relations = rowsUniq.filter((r) => r?.kind === 'relation').map((r) => r.relation);

// 失效留痕在文件里；视图仍标出「失效」，但不参与已接受筛选
const vm = buildViewModel({ sources, claims, evidence, relations });

const label = new Date().toISOString().slice(0, 10);
const out = path.resolve(arg('--out', path.join(root, 'docs', 'cognition', `graph-${label}.html`)));
const template = await readFile(path.join(root, 'tools', 'cog-view.template.html'), 'utf8');

const meta = `${vm.nodes.length} 个节点 · ${vm.links.length} 条边 · ${label}`;
const data = JSON.stringify(vm);
const html = template
  .split('__TITLE__').join('灵溪 · 认知图谱')
  .split('__META__').join(meta)
  .split('__DATA__').join(data);

await mkdir(path.dirname(out), { recursive: true });
await writeFile(out, html, 'utf8');
console.log(JSON.stringify({
  out,
  nodes: vm.nodes.length,
  links: vm.links.length,
  counts: vm.counts,
  bytes: html.length,
}, null, 2));
