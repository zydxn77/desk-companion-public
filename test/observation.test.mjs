// V2 T3.5 契约测试：Mock 观察闭环（授权 → 观察 → 解释 → 候选 → 确认/拒绝）
//
// 计划里的门槛：Mock 没通过，不许开 CDP。这条用例就是那个门槛的书面凭证。
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createHub } from '../hub/index.js';

const results = [];
async function check(name, fn) {
  try { await fn(); results.push({ ok: true, name }); console.log(`✅ ${name}`); }
  catch (err) { results.push({ ok: false, name, error: String(err?.stack ?? err) }); console.log(`❌ ${name}\n   ${err?.message ?? err}`); }
}
const ok = (c, w) => { if (!c) throw new Error(w); };
const eq = (a, b, w) => { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${w ?? ''} 期望 ${JSON.stringify(b)}，实际 ${JSON.stringify(a)}`); };

const tmpRoot = await mkdtemp(path.join(tmpdir(), 'observation-'));
let hub = null;

const memCount = () => hub.registry.get('brain')?.instance?._mem?.count?.() ?? -1;
const sample = (cid) => hub.actions.request({ id: 'observation-mock.sample', target: 'observation-mock', payload: {}, correlationId: cid, origin: 'shell' });

try {
  hub = await createHub({
    dataDir: path.join(tmpRoot, 'data'),
    adaptersDir: path.resolve('hub/adapters'),
    port: 0, token: 't', skipLock: true, exitOnShutdown: false,
    config: {
      adapters: {
        brain: { enabled: true, config: { driver: 'mock', storageDir: path.join(tmpRoot, 'brain') } },
        'observation-mock': {
          enabled: true,
          config: { capability: 'browser.read_active_tab', scope: 'active_tab', ttlMs: 60000, confidence: 0.9, hypothesis: '他可能在看某个页面' },
        },
      },
    },
  });
  await new Promise((r) => setTimeout(r, 800));

  await check('没授权：采不到观察，连数据都不造', async () => {
    const r = await sample('s0');
    eq(r.state, 'failed', '应失败');
    ok(/没有观察授权/.test(String(r.error ?? '')), `理由应说没授权，实际 ${r.error}`);
    eq(hub.observations.size, 0, '不该有任何观察');
    eq(hub.candidates.size, 0, '不该有候选');
  });

  let grant = null;
  await check('授权是危险动作：先 confirming，人确认后才生效', async () => {
    const r = await hub.actions.request({
      id: 'hub/permissionGrant', target: 'hub',
      payload: { capability: 'browser.read_active_tab', scope: 'active_tab', ttlMinutes: 30 },
      correlationId: 'g1', origin: 'shell',
    });
    eq(r.state, 'confirming', '应先要确认');
    const terminal = hub.actions.waitTerminal('g1', 3000);
    eq(hub.actions.confirm('g1', 'shell').ok, true, '确认应被接受');
    const done = await terminal;
    eq(done.state, 'done');
    grant = done.result;
    ok(grant?.id, '应拿到授权 id');
    eq(hub.permissions.check({ capability: 'browser.read_active_tab', scope: 'active_tab' }).allowed, true);
  });

  let first = null;
  await check('有授权：采到观察 + 一条候选；推断不写记忆', async () => {
    const r = await sample('s1');
    eq(r.state, 'done', `应成功，实际 ${r.state} ${r.error ?? ''}`);
    first = r.result;
    ok(first.observationId && first.candidateId, '要回观察与候选 id');
    eq(hub.observations.size, 1);
    eq(hub.candidates.size, 1);
    eq(memCount(), 0, '观察推断不许自动进长期记忆');
    const cand = hub.candidates.get(first.candidateId);
    eq(cand.requiresConfirmation, true, '候选要人确认');
    eq(cand.source, 'observation');
  });

  await check('拒绝候选：不写记忆，候选被清掉', async () => {
    const r = await sample('s2');
    eq(r.state, 'done');
    const rej = await hub.actions.request({ id: 'hub/observationReject', target: 'hub', payload: { candidateId: r.result.candidateId }, correlationId: 'j1', origin: 'shell' });
    eq(rej.state, 'done');
    eq(rej.result.ok, true);
    eq(memCount(), 0, '拒绝后仍不写记忆');
    eq(hub.candidates.size, 1, '只剩第一条候选');
  });

  await check('接受候选：这一步就是人确认，才写进记忆', async () => {
    const acc = await hub.actions.request({ id: 'hub/observationAccept', target: 'hub', payload: { candidateId: first.candidateId }, correlationId: 'a1', origin: 'shell' });
    eq(acc.state, 'done', `应 done，实际 ${acc.state} ${acc.error ?? ''}`);
    eq(memCount(), 1, '应写进一条记忆');
    eq(hub.candidates.size, 0, '候选取走后清空');
    // M1 同刀修复：确认后出处仍是 observation（0.5），不许落成用户原话
    const row = hub.registry.get('brain').instance._mem.list()[0];
    eq(row.source, 'observation', '观察候选确认后应保留 observation 出处');
    eq(row.confidence, 0.5, 'observation 出处默认置信 0.5');
    const again = await hub.actions.request({ id: 'hub/observationAccept', target: 'hub', payload: { candidateId: first.candidateId }, correlationId: 'a2', origin: 'shell' });
    eq(again.state, 'failed', '同一条候选不能确认两次');
  });

  await check('撤销授权：立刻失效、观察与候选一起清、门面读不动了', async () => {
    const s3 = await sample('s3');
    eq(s3.state, 'done', '撤销前应能采到');
    const oldCand = s3.result.candidateId;
    ok(hub.observations.size >= 1, '撤销前应有观察');
    const rv = await hub.actions.request({ id: 'hub/permissionRevoke', target: 'hub', payload: { id: grant.id }, correlationId: 'r1', origin: 'shell' });
    eq(rv.state, 'done');
    eq(rv.result.dropped >= 1, true, `应清掉至少一条观察，实际 ${rv.result.dropped}`);
    eq(rv.result.droppedCandidates >= 1, true, '待确认的推断也要清（不能比授权活得久）');
    eq(hub.observations.size, 0, '观察应全清');
    eq(hub.candidates.size, 0, '候选应全清');
    eq(hub.permissions.check({ capability: 'browser.read_active_tab', scope: 'active_tab' }).allowed, false);

    // 旧候选 id 还想确认：必须失败
    const acc = await hub.actions.request({ id: 'hub/observationAccept', target: 'hub', payload: { candidateId: oldCand }, correlationId: 'r2', origin: 'shell' });
    eq(acc.state, 'failed', '撤销后的候选不该还能确认');

    // 门面：没授权连 list 都调不动（不是「拿到 ctx 就能读全量」）
    const ctx = hub.registry.get('observation-mock').ctx;
    let err = null;
    try { ctx.observations.list({ capability: 'browser.read_active_tab', scope: 'active_tab' }); } catch (e) { err = e; }
    ok(err && err.code === 'PERMISSION_DENIED', `门面应拒，实际 ${err?.code ?? err?.message}`);

    const r = await sample('s4');
    eq(r.state, 'failed', '撤销后采不到');
    ok(/没有观察授权/.test(String(r.error ?? '')), r.error);
  });
} finally {
  const failed = results.filter((r) => !r.ok);
  for (const r of failed) console.log(`\n${r.name}\n${r.error}\n`);
  console.log(`\n${results.length - failed.length}/${results.length} 通过`);
  try { await hub?.shutdown(0, 'test'); } catch {}
  await rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
  process.exit(failed.length ? 1 : 0);
}
