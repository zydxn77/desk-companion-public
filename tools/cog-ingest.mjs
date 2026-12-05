// 资料入库 CLI（X4-B）
//
//   node tools/cog-ingest.mjs --file data/cognition/ingest/bili7.json --dry-run
//   node tools/cog-ingest.mjs --file data/cognition/ingest/bili7.json --accept --by user --reason "他说先做出来"
//   node tools/cog-ingest.mjs --stats
//
// --accept 会把包里的主张标成 accepted，并在 approval 里写下「谁、为什么、什么时候」。
// 不写 approval 就不许 accepted —— 认知入库也要有人负责。

import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { createCognitiveAdapter } from '../hub/core/cognition/index.js';
import { ingestPackage } from '../hub/core/cognition/ingest.js';

const argv = process.argv.slice(2);
const has = (f) => argv.includes(f);
const arg = (f, d = '') => {
  const i = argv.indexOf(f);
  return i >= 0 ? (argv[i + 1] ?? d) : d;
};

const dataDir = path.resolve(arg('--dir', path.join(import.meta.dirname, '..', 'data')));
const cog = createCognitiveAdapter({ dataDir });
await cog.reload();

if (has('--stats')) {
  console.log(JSON.stringify(cog.health(), null, 2));
  process.exit(0);
}

// 人工审阅：列出全部观点（带来源、状态、证据条数），或改单条状态
if (has('--list')) {
  const srcs = new Map(cog.listSources().map((s) => [s.id, s]));
  const evs = cog.listEvidence();
  for (const c of cog.listClaims()) {
    const src = (c.sourceRefs ?? []).map((id) => srcs.get(id)).find(Boolean);
    const n = evs.filter((e) => e.claimId === c.id).length;
    console.log(`${c.status === 'accepted' ? '✅' : c.status === 'rejected' ? '⛔' : '·'} ${c.id}  [${src?.title ?? c.source?.ref ?? '?'}] ${c.text}  （证据 ${n}）`);
  }
  process.exit(0);
}

if (has('--set-status')) {
  const id = arg('--id');
  const next = arg('--to', '');
  const why = arg('--reason', '');
  if (!id || !['accepted', 'rejected', 'proposed'].includes(next)) {
    console.error('用法：--set-status --id <主张id> --to accepted|rejected|proposed [--reason ...]');
    process.exit(2);
  }
  if (next !== 'proposed' && !why) { console.error('改状态要 --reason'); process.exit(2); }
  const cur = cog.listClaims().find((c) => c.id === id);
  if (!cur) { console.error(`没有这条：${id}`); process.exit(1); }
  await cog.addClaim({ ...cur, status: next, approval: next === 'accepted' ? { by: arg('--by', 'user'), reason: why, at: new Date().toISOString() } : { by: arg('--by', 'user'), reason: why, at: new Date().toISOString(), rejected: true } });
  console.log(`已把 ${id} 改成 ${next}`);
  process.exit(0);
}

if (has('--invalidate')) {
  const ids = String(arg('--ids', arg('--id', ''))).split(/[,，]/).map((s) => s.trim()).filter(Boolean);
  const reason = arg('--reason', '');
  if (!ids.length || !reason) {
    console.error('用法：--invalidate --ids id1,id2 --reason "为什么作废"');
    process.exit(2);
  }
  const r = await cog.invalidate({ claimIds: ids, reason });
  console.log(JSON.stringify(r, null, 2));
  process.exit(r.missing.length ? 1 : 0);
}

const file = arg('--file');
if (!file) {
  console.error('要 --file <包.json>，或者 --stats 看现状');
  process.exit(2);
}

let pkg;
try {
  pkg = JSON.parse(await readFile(path.resolve(file), 'utf8'));
} catch (err) {
  console.error(`读不了这个包：${file}（${err?.message ?? err}）`);
  process.exit(2);
}

const accept = has('--accept');
const approval = accept
  ? { by: arg('--by', 'user'), mode: 'batch', reason: arg('--reason', ''), at: new Date().toISOString() }
  : null;
if (accept && !approval.reason) {
  console.error('--accept 要带 --reason（为什么可以接受这批外部观点）');
  process.exit(2);
}

try {
  const r = await ingestPackage(cog, pkg, {
    status: accept ? 'accepted' : null,
    approval,
    dryRun: has('--dry-run'),
  });
  console.log(JSON.stringify({
    dryRun: has('--dry-run'),
    sources: r.sources.length,
    claims: r.claims.length,
    evidence: r.evidence.length,
    relations: r.relations.length,
    accepted: accept,
    health: cog.health(),
  }, null, 2));
} catch (err) {
  console.error(`入库失败（没有写任何一半）：${err?.message ?? err}`);
  process.exit(1);
}
