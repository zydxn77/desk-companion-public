// T7.0–T7.4 认知图谱最小切片测试：契约 / 记忆→主张→证据→关系闭环 / 删除级联 / 备份恢复一致
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Store } from '../hub/store/index.js';
import { makeBackup } from '../hub/store/backup.js';
import {
  createCognitiveAdapter, COGNITIVE_CONTRACT, RELATIONS,
  makeClaim, makeEvidence, makeRelation,
} from '../hub/core/cognition/index.js';

const results = [];
async function check(name, fn) {
  try { await fn(); results.push({ ok: true, name }); }
  catch (err) { results.push({ ok: false, name, error: String(err?.stack ?? err) }); }
}
const ok = (c, w) => { if (!c) throw new Error(w); };
const eq = (a, b, w) => { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${w ?? ''} 期望 ${JSON.stringify(b)}，实际 ${JSON.stringify(a)}`); };

const dir = await mkdtemp(path.join(tmpdir(), 'cog-test-'));
const dataDir = path.join(dir, 'data');
const store = new Store();
const now = () => Date.parse('2026-11-15T12:00:00Z');

try {
  await check('T7.0/T7.1 契约：版本、方法、超时/成本/幂等与 B6 同口径', async () => {
    eq(COGNITIVE_CONTRACT.version, 'v1');
    for (const op of ['addClaim', 'addEvidence', 'link', 'claimsForMemory', 'neighbors', 'health']) {
      const c = COGNITIVE_CONTRACT.ops[op];
      ok(c, `${op} 要有契约`);
      ok(Number.isFinite(c.timeoutMs) && c.timeoutMs > 0, `${op} 超时`);
      ok(['free', 'local', 'model', 'network'].includes(c.cost), `${op} 成本级别`);
      ok(['idemKey', 'none'].includes(c.idempotency), `${op} 幂等口径`);
    }
    // 接口冻结：实现必须五个方法齐
    let code = '';
    try { createCognitiveAdapter({ impl: { addClaim() {} } }); } catch (err) { code = err.code; }
    eq(code, 'BAD_ADAPTER');
  });

  await check('T7.3 最小模型：主张/证据/关系，非法输入拒', async () => {
    const c = makeClaim({ text: '他在准备考试', source: { kind: 'memory', ref: 'm1' }, confidence: 0.7, memoryRefs: ['m1'] });
    ok(c.id.startsWith('cl_'), 'id 前缀');
    eq(c.memoryRefs, ['m1']);
    let code = '';
    try { makeClaim({ text: '', source: { kind: 'memory', ref: 'x' } }); } catch (err) { code = err.code; }
    eq(code, 'EMPTY_CLAIM');
    code = '';
    try { makeEvidence({ claimId: 'cl_x', kind: 'unknown', ref: 'r' }); } catch (err) { code = err.code; }
    eq(code, 'BAD_SOURCE');
    code = '';
    try { makeRelation({ from: 'a', to: 'a', type: 'SUPPORTS' }); } catch (err) { code = err.code; }
    eq(code, 'BAD_RELATION', '不许自环');
    code = '';
    try { makeRelation({ from: 'a', to: 'b', type: 'QUALIFIES' }); } catch (err) { code = err.code; }
    eq(code, 'BAD_RELATION', 'T7.4 只做两种关系');
    eq(RELATIONS, ['SUPPORTS', 'CONTRADICTS']);
  });

  await check('T7.0 闭环：记忆 → 主张 → 证据 → 关系', async () => {
    const cog = createCognitiveAdapter({ dataDir, store, now });
    await cog.reload();
    const a = await cog.addClaim({ text: '他在准备考试', source: { kind: 'memory', ref: 'm1' }, confidence: 0.7, memoryRefs: ['m1', 'm2'] });
    const b = await cog.addClaim({ text: '他最近很闲', source: { kind: 'memory', ref: 'm3' }, confidence: 0.5, memoryRefs: ['m3'] });
    const ev = await cog.addEvidence({ claimId: a.id, kind: 'memory', ref: 'm1', quote: '连续三天说在复习' });
    await cog.link({ from: a.id, to: b.id, type: 'CONTRADICTS' });
    const nb = cog.neighbors(a.id);
    eq(nb.CONTRADICTS.length, 1);
    eq(nb.evidence[0].ref, 'm1');
    ok(ev.valid, '证据默认有效');
    const h = cog.health();
    eq([h.claims, h.evidence, h.relations, h.memoryRefs], [2, 1, 1, 3]);
  });

  await check('T7.2 引用索引：删一条记忆找出全部引用它的主张', async () => {
    const cog = createCognitiveAdapter({ dataDir, store, now });
    await cog.reload();
    const hit = cog.claimsForMemory('m1');
    eq(hit.length, 1, 'm1 只被一条主张引用');
    ok(hit[0].text.includes('准备考试'), '找出来的应是那条主张');
  });

  await check('T7.2 级联：记忆被删 → 主张失效、证据不再有效、留痕不抹除', async () => {
    const cog = createCognitiveAdapter({ dataDir, store, now });
    await cog.reload();
    const r = await cog.invalidateByMemory('m1', { reason: '测试：记忆被删' });
    eq(r.claims, 1);
    eq(r.evidence, 1);
    const c = cog.claimsForMemory('m1')[0];
    ok(c.invalidatedAt, '主张要标失效时间');
    ok(c.invalidReason.includes('记忆被删'), '失效原因要留下');
    ok(c.text.includes('准备考试'), '正文不能抹掉（历史可查）');
    const ev = cog.neighbors(c.id).evidence[0];
    eq(ev.valid, false, '相关证据不再有效');
    // 盘上也要能看见「失效」这条记录，而不是删了行
    const raw = await readFile(path.join(dataDir, 'cognition', 'graph.jsonl'), 'utf8');
    ok(raw.includes('"kind":"invalidate"'), '失效要落一条 invalidate 记录');
    const h = cog.health();
    eq(h.claims, 2, '失效不减少主张数量（不物理抹除）');
  });

  await check('手动作废（invalidate）：主张失效、证据无效、关系一并失效，缺 id 要报', async () => {
    const d2 = path.join(dir, 'manual');
    const cog = createCognitiveAdapter({ dataDir: d2, store, now });
    await cog.reload();
    const a = await cog.addClaim({ text: '甲', source: { kind: 'web', ref: 'BV1' }, status: 'accepted' });
    const b = await cog.addClaim({ text: '乙', source: { kind: 'web', ref: 'BV1' }, status: 'accepted' });
    const e = await cog.addEvidence({ claimId: a.id, kind: 'web', ref: 'BV1' });
    await cog.link({ from: a.id, to: b.id, type: 'SUPPORTS' });
    const r = await cog.invalidate({ claimIds: [a.id, 'nope'], reason: '改模型重做' });
    eq([r.claims, r.evidence, r.relations], [1, 1, 1]);
    eq(r.missing, ['nope'], '不存在的 id 要如实报');
    ok(cog.listClaims().find((c) => c.id === a.id).invalidatedAt, '主张留失效时间');
    eq(cog.listEvidence().find((x) => x.id === e.id).valid, false, '证据不再有效');
    ok(cog.listRelations()[0].invalidatedAt, '关系一并失效');
    eq(cog.health().claims, 2, '不物理抹除');
    eq(cog.search({ query: '甲' }).length, 0, '失效的不进检索');
  });

  await check('T7.2 与 B1/B2 同一纪律：备份恢复后引用索引与原始数据一致', async () => {
    const backup = makeBackup({ dataDir, store, retention: 7, now });
    const snap = await backup.run({ label: 'cog' });
    const to = path.join(dir, 'restored');
    await backup.restore(snap.name, to);
    const restored = createCognitiveAdapter({ dataDir: to, store, now });
    const n = await restored.reload();
    eq(n, 2, '恢复出两条主张');
    const h = restored.health();
    eq([h.claims, h.evidence, h.relations, h.memoryRefs], [2, 1, 1, 3], '索引与原始数据一致');
    eq(restored.claimsForMemory('m1')[0].invalidatedAt != null, true, '失效状态也一起恢复');
  });

  await check('真机接线：middle hub 里删一条记忆，认知主张跟着失效（T7.2 级联）', async () => {
    const { createHub } = await import('../hub/index.js');
    const tmpHub = await mkdtemp(path.join(tmpdir(), 'cog-hub-'));
    let hub = null;
    try {
      hub = await createHub({
        dataDir: path.join(tmpHub, 'data'),
        adaptersDir: path.resolve('hub/adapters'),
        port: 0, token: 't', skipLock: true, exitOnShutdown: false,
        config: { adapters: { brain: { enabled: true, config: { driver: 'mock', storageDir: path.join(tmpHub, 'brain') } } } },
      });
      await new Promise((r) => setTimeout(r, 400));
      const brain = hub.registry.get('brain').instance;
      const fact = await brain.onAction({ id: 'memory.add', payload: { text: '他周三要交论文' } });
      await hub.cognition.addClaim({
        text: '他这周在赶论文',
        source: { kind: 'memory', ref: fact.fact.id },
        confidence: 0.8,
        memoryRefs: [fact.fact.id],
      });
      const r = await hub.actions.request({ id: 'memory.forget', payload: { id: fact.fact.id }, correlationId: 'cog-forget', origin: 'shell' });
      eq(r.state, 'done', `删记忆应成功：${r.error ?? ''}`);
      const hit = hub.cognition.claimsForMemory(fact.fact.id);
      eq(hit.length, 1, '引用索引要能找到那条主张');
      ok(hit[0].invalidatedAt, '主张应被标记失效');
      eq(hub.cognition.health().claims, 1, '不物理抹除');
    } finally {
      try { await hub?.shutdown(0, 'test'); } catch { /* 已退 */ }
      await rm(tmpHub, { recursive: true, force: true }).catch(() => {});
    }
  });
} finally {
  await rm(dir, { recursive: true, force: true }).catch(() => {});
  const failed = results.filter((r) => !r.ok);
  for (const r of results) console.log(`${r.ok ? '✅' : '❌'} ${r.name}`);
  for (const r of failed) console.log(`\n${r.name}\n${r.error}\n`);
  console.log(`\n${results.length - failed.length}/${results.length} 通过`);
  process.exit(failed.length ? 1 : 0);
}
