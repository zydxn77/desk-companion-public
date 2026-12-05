// 动作审计查询：node tools/actions.mjs [--last 20] [--cid xxx] [--id exec.run] [--stats]
// 给 Gate 6 用 —— 出错后能按 correlationId 还原触发、执行和终态。
import { readFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const file = path.join(root, 'data', 'actions.jsonl');

const args = process.argv.slice(2);
const val = (name, def) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : def;
};
const last = Number(val('--last', 30));
const cid = val('--cid', null);
const id = val('--id', null);
const stats = args.includes('--stats');

if (!existsSync(file)) {
  console.log('没有动作记录（data/actions.jsonl 不存在）');
  process.exit(0);
}

const rows = [];
for (const line of readFileSync(file, 'utf8').split('\n').filter(Boolean)) {
  try { rows.push(JSON.parse(line)); } catch { /* 坏行跳过 */ }
}

if (stats) {
  const byId = new Map();
  for (const r of rows) {
    const k = `${r.id} ${r.state}`;
    byId.set(k, (byId.get(k) ?? 0) + 1);
  }
  console.log(`共 ${rows.length} 行（data/actions.jsonl）`);
  for (const [k, n] of [...byId].sort((a, b) => b[1] - a[1])) console.log(`  ${k.padEnd(28)} ${n}`);
  process.exit(0);
}

let out = rows;
if (cid) out = out.filter((r) => r.correlationId === cid);
if (id) out = out.filter((r) => r.id === id);
out = out.slice(-last);

if (!out.length) {
  console.log('没有匹配的记录');
  process.exit(0);
}

for (const r of out) {
  const t = String(r.ts ?? '').replace('T', ' ').slice(0, 19);
  console.log(
    `${t}  ${String(r.state).padEnd(10)} ${String(r.id).padEnd(18)} ` +
    `danger=${r.danger ? 'Y' : 'n'} origin=${r.origin ?? '-'} cid=${r.correlationId}` +
    (r.payloadHash ? ` hash=${r.payloadHash}` : '')
  );
}

if (cid) {
  const states = out.map((r) => r.state);
  console.log(`\n该 correlationId 的终态：${states.at(-1)}（共 ${states.length} 条记录）`);
}
