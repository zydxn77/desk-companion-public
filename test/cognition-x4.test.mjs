// X4 认知图谱扩展（A+B+C）：Source 一等对象、检索、上下文注入、批量入库
import { mkdtemp, rm, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  createCognitiveAdapter, makeClaim, makeSource, makeEvidence, makeRelation,
} from '../hub/core/cognition/index.js';
import { ingestPackage } from '../hub/core/cognition/ingest.js';
import { createHub } from '../hub/index.js';

const results = [];
async function check(name, fn) {
  try { await fn(); results.push({ ok: true, name }); }
  catch (err) { results.push({ ok: false, name, error: String(err?.stack ?? err) }); }
}
const ok = (c, w) => { if (!c) throw new Error(w); };
const eq = (a, b, w) => { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${w ?? ''} 期望 ${JSON.stringify(b)}，实际 ${JSON.stringify(a)}`); };

const tmp = await mkdtemp(path.join(tmpdir(), 'cog-x4-'));

try {
  await check('A：Source 一等对象 + 主张带归属/立场/范围/状态', async () => {
    const cog = createCognitiveAdapter({ dataDir: path.join(tmp, 'a') });
    await cog.reload();
    const s = await cog.addSource(makeSource({ id: 's1', kind: 'video', ref: 'BV1', title: '标题', author: 'UP', publishedAt: '2026-10-01', trustLevel: 'low' }));
    eq(s.trustLevel, 'low');
    const c = await cog.addClaim(makeClaim({
      id: 'c1', text: 'A 观点', source: { kind: 'web', ref: 'BV1' }, sourceRefs: ['s1'],
      attribution: { kind: 'source', ref: 's1' }, stance: 'asserts', scope: '测试', status: 'accepted',
      approval: { by: 'user', reason: 'test' },
    }));
    eq(c.attribution.kind, 'source');
    eq(c.status, 'accepted');
    eq(c.approval.by, 'user');
    const e = await cog.addEvidence(makeEvidence({ id: 'e1', claimId: 'c1', kind: 'web', ref: 'BV1', sourceRef: 's1', locator: '简介', excerpt: '原文' }));
    eq(e.locator, '简介');
    eq(e.excerpt, '原文');
    const r = await cog.link(makeRelation({ id: 'r1', from: 'c1', to: 'c1x', type: 'SUPPORTS' })).catch((err) => err);
    ok(r.code === 'NO_CLAIM', '两端不存在要拒');
    const ctx2 = cog.health();
    eq([ctx2.claims, ctx2.sources], [1, 1]);
  });

  await check('A：检索只取 accepted、失效的不取、按命中排序', async () => {
    const cog = createCognitiveAdapter({ dataDir: path.join(tmp, 'b') });
    await cog.reload();
    await cog.addSource({ id: 's', kind: 'video', ref: 'BV1', title: 'T', author: 'UP' });
    const mk = (id, text, status = 'accepted') => cog.addClaim({
      id, text, source: { kind: 'web', ref: 'BV1' }, sourceRefs: ['s'], status,
      attribution: { kind: 'source', ref: 's' }, scope: '分配',
    });
    await mk('c1', '税制要从累退走向累进');
    await mk('c2', 'AI 降低监督门槛');
    await mk('c3', '这条还没被接受', 'proposed');
    const hit = cog.search({ query: '累进 税制' });
    eq(hit.map((c) => c.id), ['c1']);
    eq(cog.search({ query: 'AI' }).map((c) => c.id), ['c2']);
    eq(cog.search({ query: '累进' }).length, 1);
    eq(cog.search({ query: '还没' }).length, 0, 'proposed 默认不进检索');
    await cog.invalidateByMemory('不存在');   // 不炸
    const block = cog.contextBlock({ query: '税制' });
    ok(block.includes('累进'), '上下文块要带上观点');
    ok(block.includes('别人的话'), '要标明不是她的立场');
    ok(block.includes('《T》'), '要带来源标题');
  });

  await check('A1：同义词扩写、单字权重、score/matched 可调试', async () => {
    const cog = createCognitiveAdapter({ dataDir: path.join(tmp, 'f1') });
    await cog.reload();
    await cog.addSource({ id: 's', kind: 'video', ref: 'BV1', title: 'T', author: 'UP' });
    const mk = (id, text) => cog.addClaim({
      id, text, source: { kind: 'web', ref: 'BV1' }, sourceRefs: ['s'], status: 'accepted',
      attribution: { kind: 'source', ref: 's' },
    });
    await mk('c1', '谁拿红利、谁担风险');
    await mk('c2', '税制要从累退走向累进');
    await mk('c3', '米其林宣布关闭工厂、解雇 1240 人');
    await mk('c4', '不相干的观点');
    // 换说法：分蛋糕 / 裁员 都不在 claim 原文里，靠同义词表桥接
    eq(cog.search({ query: '分蛋糕' }).map((c) => c.id), ['c1']);
    eq(cog.search({ query: '裁员' }).map((c) => c.id), ['c3']);
    // 单字：只有整段查询是单字才启用，加权低但能过线
    const tax = cog.search({ query: '税' });
    ok(tax.length === 1 && tax[0].id === 'c2', `单字「税」应命中 c2，实际 ${tax.map((c) => c.id)}`);
    ok(tax[0].matched.includes('税'), 'matched 要能看出来命中了哪个词');
    ok(tax[0].score >= 2, '单字加权后仍要过命中线');
    // 原词比同义词重：直接命中优先
    const direct = cog.search({ query: '解雇' });
    eq(direct[0].id, 'c3');
    // 不认识的词不硬凑
    eq(cog.search({ query: '今天吃什么' }).length, 0, '没有共识词不该乱捞');
  });

  await check('A：unresolved 关系不进推理，confirmed 才进', async () => {
    const cog = createCognitiveAdapter({ dataDir: path.join(tmp, 'c') });
    await cog.reload();
    const base = { source: { kind: 'web', ref: 'BV1' }, sourceRefs: ['s'], attribution: { kind: 'source', ref: 's' }, status: 'accepted' };
    await cog.addSource({ id: 's', kind: 'video', ref: 'BV1', title: 'T' });
    await cog.addClaim({ id: 'a', text: '甲', ...base });
    await cog.addClaim({ id: 'b', text: '乙', ...base });
    await cog.addClaim({ id: 'c', text: '丙', ...base });
    await cog.link({ id: 'r1', from: 'a', to: 'b', type: 'CONTRADICTS', status: 'unresolved', scopeNote: '场景不同' });
    await cog.link({ id: 'r2', from: 'a', to: 'c', type: 'SUPPORTS' });
    const n = cog.neighbors('a');
    eq(n.SUPPORTS.map((x) => x.id), ['c']);
    eq(n.CONTRADICTS, [], 'unresolved 不该出现在推理里');
  });

  await check('B：入库先校验后写；缺来源就一条都不写', async () => {
    const cog = createCognitiveAdapter({ dataDir: path.join(tmp, 'd') });
    await cog.reload();
    const bad = { sources: [], claims: [{ id: 'x', text: '有观点没来源', source: { kind: 'web', ref: 'BV' }, sourceRefs: ['缺'] }] };
    const err = await ingestPackage(cog, bad).catch((e) => e);
    ok(err instanceof Error, '应抛错');
    eq(cog.health().claims, 0, '失败不许写一半');
  });

  await check('B：幂等（跑两次不重复）；--accept 才写批准记录', async () => {
    const cog = createCognitiveAdapter({ dataDir: path.join(tmp, 'e') });
    await cog.reload();
    const pkg = {
      sources: [{ id: 's', kind: 'video', ref: 'BV1', title: 'T' }],
      claims: [{ id: 'c', text: '观点', source: { kind: 'web', ref: 'BV1' }, sourceRefs: ['s'], attribution: { kind: 'source', ref: 's' } }],
      evidence: [{ id: 'e', claimId: 'c', kind: 'web', ref: 'BV1', sourceRef: 's', locator: '简介', excerpt: '原文' }],
      relations: [],
    };
    const r1 = await ingestPackage(cog, pkg, { status: 'accepted', approval: { by: 'user', reason: 'test' } });
    eq([r1.sources.length, r1.claims.length, r1.evidence.length], [1, 1, 1]);
    const r2 = await ingestPackage(cog, pkg, { status: 'accepted', approval: { by: 'user', reason: 'test' } });
    eq([r2.sources.length, r2.claims.length, r2.evidence.length], [0, 0, 0], '第二次应全部跳过');
    const c = cog.listClaims()[0];
    eq(c.status, 'accepted');
    eq(c.approval.reason, 'test');
    const dr = await ingestPackage(cog, { ...pkg, claims: [{ ...pkg.claims[0], id: 'c9' }] }, { dryRun: true });
    ok(dr.written === false && dr.claims.length === 1, 'dry-run 不写');
    eq(cog.health().claims, 1, 'dry-run 后数量不变');
  });

  await check('C：真机——桌面上有资料观点，QQ 没有', async () => {
    const dataDir = path.join(tmp, 'hub', 'data');
    await mkdir(path.join(dataDir, 'cognition'), { recursive: true });
    await writeFile(path.join(dataDir, 'cognition', 'graph.jsonl'), [
      JSON.stringify({ kind: 'source', at: 1, source: { id: 's1', kind: 'video', ref: 'BV1', title: '离岸信托', author: '内部看美国', publishedAt: '2026-08-05', trustLevel: 'low' } }),
      JSON.stringify({ kind: 'claim', at: 2, claim: { id: 'c1', text: '税制要从累退走向累进', source: { kind: 'web', ref: 'BV1' }, attribution: { kind: 'source', ref: 's1' }, sourceRefs: ['s1'], status: 'accepted', scope: '分配·税制', createdAt: 2, confidence: 0.85, stance: 'asserts', memoryRefs: [], contextScope: [], validTime: null, approval: { by: 'user' }, invalidatedAt: null } }),
    ].join('\n') + '\n', 'utf8');

    const hub = await createHub({
      dataDir, adaptersDir: path.resolve('hub/adapters'),
      port: 0, token: 't', skipLock: true, exitOnShutdown: false,
      config: {
        cognition: { enabled: true, channels: ['desktop'], limit: 3, maxChars: 400 },
        adapters: { brain: { enabled: true, config: { driver: 'mock', storageDir: path.join(tmp, 'hub', 'brain') } } },
      },
    });
    try {
      const brain = hub.registry.get('brain').instance;
      const desk = await brain._context.collect({ channel: 'desktop', session: 'desktop', text: '累进税制怎么看' });
      ok(desk.cognitiveBlock.includes('累退走向累进'), `桌面应带上观点，实际：${desk.cognitiveBlock}`);
      ok(desk.cognitiveBlock.includes('别人的话'), '要标明立场归属');
      const qq = await brain._context.collect({ channel: 'qq', session: 'qq:group:1', text: '累进税制' });
      eq(qq.cognitiveBlock, '', 'QQ 不该有资料观点');
      const off = await hub.cognition.health();
      ok(off.claims === 1, '图谱读出来了');
    } finally {
      await hub.shutdown(0, 'test').catch(() => {});
    }
  });
} finally {
  await rm(tmp, { recursive: true, force: true }).catch(() => {});
  const failed = results.filter((r) => !r.ok);
  for (const r of results) console.log(`${r.ok ? '✅' : '❌'} ${r.name}`);
  for (const r of failed) console.log(`\n${r.name}\n${r.error}\n`);
  console.log(`\n${results.length - failed.length}/${results.length} 通过`);
  process.exit(failed.length ? 1 : 0);
}
