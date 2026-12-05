// X5：Graphify 桥接的契约验证（假导出；不碰真图、不碰 DSH）
import { readFile, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { mapGraphifyExport, applyGraphifyExport } from '../hub/core/cognition/graphify.js';
import { createCognitiveAdapter } from '../hub/core/cognition/index.js';

const results = [];
async function check(name, fn) {
  try { await fn(); results.push({ ok: true, name }); }
  catch (err) { results.push({ ok: false, name, error: String(err?.stack ?? err) }); }
}
const ok = (c, w) => { if (!c) throw new Error(w); };
const eq = (a, b, w) => { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${w ?? ''} 期望 ${JSON.stringify(b)}，实际 ${JSON.stringify(a)}`); };

const exp = JSON.parse(await readFile(path.resolve('docs/cognition/graphify-fake-export.json'), 'utf8'));
const tmp = await mkdtemp(path.join(tmpdir(), 'graphify-bridge-'));

try {
  await check('映射：来源/观点/证据/关系，归属与范围都补上', async () => {
    const p = mapGraphifyExport(exp);
    eq(p.sources.map((s) => s.id).sort(), ['g_v1', 'g_v2']);
    ok(p.sources.every((s) => s.author === '内部看美国'), '作者来自 AUTHORED_BY');
    eq(p.claims.length, 3);
    ok(p.claims.every((c) => c.status === 'proposed'), '桥接只产 proposed，不替人批');
    const c1 = p.claims.find((c) => c.id === 'g_s1');
    eq(c1.attribution.kind, 'source');
    ok(c1.scope.includes('AI·教育'), `范围来自 ABOUT，实际 ${c1.scope}`);
    eq(p.evidence.length, 2);
    ok(p.evidence.every((e) => e.locator && e.sourceRef), '证据要能定位到来源');
    eq(p.relations.length, 2);
    const contra = p.relations.find((r) => r.type === 'CONTRADICTS');
    eq(contra.status, 'unresolved', 'OPPOSES 只能记未定案');
    ok(p.relations.some((r) => r.type === 'SUPPORTS' && r.status === 'confirmed'), 'SUPPORTS 可以确认');
  });

  await check('警告：不认识的实体/关系记下来，不当成数据', async () => {
    const p = mapGraphifyExport(exp);
    ok(p.warnings.some((w) => w.includes('song')), '不认识的实体要警告');
    ok(p.warnings.some((w) => w.includes('MENTIONS')), '不认识的关系要警告');
    ok(!p.claims.some((c) => c.id === 'g_x9'), 'song 不该变成观点');
  });

  await check('语义门：桥接产物默认进不了上下文（没 accepted）', async () => {
    const p = mapGraphifyExport(exp);
    const cog = createCognitiveAdapter({ dataDir: path.join(tmp, 'gate') });
    await cog.reload();
    for (const s of p.sources) await cog.addSource(s);
    for (const c of p.claims) await cog.addClaim(c);
    for (const e of p.evidence) await cog.addEvidence(e);
    for (const r of p.relations) await cog.link(r);
    ok(cog.contextBlock({ query: 'PISA' }) === '', 'proposed 不能进上下文');
    eq(cog.listClaims().filter((c) => c.status === 'accepted').length, 0);
  });

  await check('落盘幂等：同一份导出跑两次，第二次不重复写', async () => {
    const dir = path.join(tmp, 'apply');
    const a = await applyGraphifyExport(exp, { dataDir: dir });
    eq([a.sources.length, a.claims.length, a.evidence.length, a.relations.length], [2, 3, 2, 2]);
    const b = await applyGraphifyExport(exp, { dataDir: dir });
    eq([b.sources.length, b.claims.length, b.evidence.length, b.relations.length], [0, 0, 0, 0], '第二次应全部跳过');
    const cog = createCognitiveAdapter({ dataDir: dir });
    await cog.reload();
    eq([cog.health().sources, cog.health().claims, cog.health().evidence, cog.health().relations], [2, 3, 2, 2]);
  });

  await check('未定案关系不进推理；确认的才进', async () => {
    const dir = path.join(tmp, 'reason');
    await applyGraphifyExport(exp, { dataDir: dir });
    const cog = createCognitiveAdapter({ dataDir: dir });
    await cog.reload();
    // e9: s2 SUPPORTS s1（确认）；e10: s3 OPPOSES s1（未定案）
    const n = cog.neighbors('g_s1');
    ok(n.SUPPORTS.length >= 1, '确认的支持关系要进推理');
    eq(n.CONTRADICTS.length, 0, '未定案的不该进推理');
  });
} finally {
  await rm(tmp, { recursive: true, force: true }).catch(() => {});
  const failed = results.filter((r) => !r.ok);
  for (const r of results) console.log(`${r.ok ? '✅' : '❌'} ${r.name}`);
  for (const r of failed) console.log(`\n${r.name}\n${r.error}\n`);
  console.log(`\n${results.length - failed.length}/${results.length} 通过`);
  process.exit(failed.length ? 1 : 0);
}
