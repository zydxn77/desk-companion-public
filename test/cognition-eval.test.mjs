// A3：关键词检索评估集 —— 20 条自然问句 → 应命中的 claim，跑出命中率。
//
// 为什么单开一个文件：检索改权重要有基线。这里只读 data/cognition/graph.jsonl，
// 不写图、不写记忆、不伪造 accepted；期望 id 必须是图谱里真有的 accepted claim，
// 图谱一换（id 消失/失效）这个用例会先报出来，而不是静默算出一条好看的命中率。
//
// 指标：hit@3（前 3 条里出现任一期望 id）为主，另外报 hit@1 与 MRR（期望第一次出现的排名倒数）。
// 门槛按交接文档：关键词 ≥60%。改动检索后应重跑，别让它掉回 60% 以下。
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { createCognitiveAdapter } from '../hub/core/cognition/index.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const THRESHOLD = 0.6;

const results = [];
async function check(name, fn) {
  try { await fn(); results.push({ ok: true, name }); }
  catch (err) { results.push({ ok: false, name, error: String(err?.stack ?? err) }); }
}
const ok = (c, w) => { if (!c) throw new Error(w); };
const eq = (a, b, w) => { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${w ?? ''} 期望 ${JSON.stringify(b)}，实际 ${JSON.stringify(a)}`); };

const fixture = JSON.parse(await readFile(path.join(root, 'test/fixtures/cog-eval.json'), 'utf8'));
const cog = createCognitiveAdapter({ dataDir: path.join(root, 'data') });
await cog.reload();

try {
  await check('评估集形状：20 条；期望 id 都在图谱里且是 accepted', async () => {
    ok(Array.isArray(fixture.cases), 'cases 要是数组');
    eq(fixture.cases.length, 20, '评估集固定 20 条');
    const accepted = new Map(cog.listClaims()
      .filter((c) => c.status === 'accepted' && !c.invalidatedAt)
      .map((c) => [c.id, c]));
    ok(accepted.size >= 20, `图谱里 accepted 观点太少：${accepted.size}`);
    for (const [i, c] of fixture.cases.entries()) {
      const tag = `第 ${i + 1} 条「${c.query}」`;
      ok(typeof c.query === 'string' && c.query.trim(), `${tag} 缺 query`);
      ok(Array.isArray(c.expectIds) && c.expectIds.length, `${tag} 缺 expectIds`);
      for (const id of c.expectIds) ok(accepted.has(id), `${tag} 的期望 id「${id}」不是图谱里的 accepted claim`);
    }
  });

  await check('只读：评估不改图谱、不写记忆', async () => {
    const before = cog.health();
    for (const c of fixture.cases) cog.search({ query: c.query, limit: 3 });
    eq(cog.health(), before, '跑评估不该改动图谱计数');
  });

  await check('命中率：hit@3 达到基线以上', async () => {
    let hit3 = 0;
    let hit1 = 0;
    let rrSum = 0;
    const misses = [];
    for (const [i, c] of fixture.cases.entries()) {
      const rows = cog.search({ query: c.query, limit: 3 }).map((x) => x.id);
      const rank = rows.findIndex((id) => c.expectIds.includes(id));
      if (rank >= 0) {
        hit3 += 1;
        rrSum += 1 / (rank + 1);
        if (rank === 0) hit1 += 1;
        console.log(`  ✅ ${String(i + 1).padStart(2)} 第${rank + 1}位  ${c.query}  ->  ${rows.join(', ')}`);
      } else {
        misses.push({ i: i + 1, query: c.query, expectIds: c.expectIds, rows });
        console.log(`  ❌ ${String(i + 1).padStart(2)}        ${c.query}  ->  ${rows.length ? rows.join(', ') : '（空）'}  期望 ${c.expectIds.join('/')}`);
      }
    }
    const total = fixture.cases.length;
    const rate = hit3 / total;
    console.log('');
    console.log(`  命中率 hit@3：${hit3}/${total} = ${(rate * 100).toFixed(0)}%   （门槛 ${(THRESHOLD * 100).toFixed(0)}%）`);
    console.log(`  hit@1：${hit1}/${total} = ${(hit1 / total * 100).toFixed(0)}%；MRR：${(rrSum / total).toFixed(2)}`);
    if (misses.length) console.log(`  未命中：${misses.map((m) => `#${m.i}`).join(' ')}（检索改权重时看这里）`);
    ok(rate >= THRESHOLD, `hit@3 ${(rate * 100).toFixed(0)}% 低于门槛 ${(THRESHOLD * 100).toFixed(0)}%`);
  });
} finally {
  const failed = results.filter((r) => !r.ok);
  for (const r of results) if (!r.ok) console.log(`❌ ${r.name}`);
  for (const r of failed) console.log(`\n${r.name}\n${r.error}\n`);
  console.log(`\n${results.length - failed.length}/${results.length} 通过`);
  process.exit(failed.length ? 1 : 0);
}
