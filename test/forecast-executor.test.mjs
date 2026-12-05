// 预测执行器单测：auto 提议接进 ActionManager 的路径、审批终态回流、风险与幂等闸门。
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { makeForecaster } from '../hub/core/forecast/index.js';
import { createForecastExecutor } from '../hub/core/forecast/executor.js';

let passed = 0;
function check(name, fn) { try { fn(); console.log('✅', name); passed++; } catch (e) { console.error('❌', name, e.message); process.exitCode = 1; } }
async function checkAsync(name, fn) { try { await fn(); console.log('✅', name); passed++; } catch (e) { console.error('❌', name, e.message); process.exitCode = 1; } }

function fakeBus() {
  const subs = new Set();
  const notices = [];
  return {
    notices,
    subscribe(fn) { subs.add(fn); return () => subs.delete(fn); },
    emitFromHub(ev) { if (ev.type === 'notice') notices.push(ev.payload); else for (const fn of subs) fn(ev); },
    emitTerminal(cid, state) { for (const fn of subs) fn({ type: 'action', correlationId: cid, payload: { state } }); },
  };
}

const tick = () => new Promise((r) => setTimeout(r, 30));

await checkAsync('runAuto：只有 auto 提议被领走，走 execTool 的 hub origin + 幂等键', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'fc-exec-'));
  const f = makeForecaster({ dir, now: () => 1000, canAuto: () => true, minConfidence: 0.7 });
  await f.propose({
    items: [
      { source: 'calendar', title: '站会', detail: '9点站会', evidence: '日程 summary=站会 start=2026-11-25T09:00' },
      { source: 'dream', title: '作息', detail: '昨晚……', evidence: '作息档案 2026-11-24' },
    ],
    toolIdFor: (it) => (it.source === 'calendar' ? 'goal_add' : 'routine_view'),
    argsFor: (it) => ['站会', '9点站会'],
  });
  const calls = [];
  const actions = { execTool: async (toolId, args, origin, meta) => { calls.push({ toolId, args, origin, meta }); return { state: 'done', correlationId: `c${calls.length}` }; } };
  const ex = createForecastExecutor({ forecaster: f, actions, bus: fakeBus(), config: { forecast: { enabled: true, autoExecute: true } } });
  const r = await ex.runAuto();
  assert.equal(r.ok, true);
  assert.equal(r.executed.length, 1, '只应领走一条（作息置信度不够）');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].toolId, 'goal_add');
  assert.deepEqual(calls[0].args, ['站会', '9点站会']);
  assert.equal(calls[0].origin, 'hub');
  assert.ok(String(calls[0].meta.idempotencyKey).startsWith('forecast:'));
  await tick();
  const v = await f.view();
  const done = v.items.find((x) => x.toolId === 'goal_add');
  assert.equal(done.state, 'accepted');
  assert.equal(done.outcome, 'hit');
  const again = await ex.runAuto();
  assert.equal(again.executed.length, 0, '已处理的提议不能重复执行');
  assert.equal(calls.length, 1);
  await rm(dir, { recursive: true, force: true });
});

await checkAsync('needConfirm：走原审批链，终态事件回来才记命中', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'fc-exec-confirm-'));
  const f = makeForecaster({ dir, now: () => 1000, canAuto: () => true, minConfidence: 0.7 });
  await f.propose({
    items: [{ source: 'calendar', title: '会', detail: '一会', evidence: '日程 summary=会 start=2026-11-25T10:00' }],
    toolIdFor: () => 'memory_correct',
  });
  const bus = fakeBus();
  const actions = { execTool: async () => ({ needConfirm: true, correlationId: 'cid-confirm' }) };
  const ex = createForecastExecutor({ forecaster: f, actions, bus, config: { forecast: {} } });
  const id = (await f.view()).items[0].id;
  // 模拟人点名 force 执行（auto=false 的 ask 工具），审批链应给出 needConfirm
  const r = await ex.executeProposal({ id, force: true });
  assert.equal(r.needConfirm, true);
  assert.equal(r.correlationId, 'cid-confirm');
  assert.ok(bus.notices.some((n) => String(n.text).includes('等你确认')));
  await tick();
  assert.equal((await f.view()).items[0].state, 'executing', '确认前不应记命中');
  bus.emitTerminal('cid-confirm', 'done');
  await tick();
  assert.equal((await f.view()).items[0].state, 'accepted');
  assert.equal((await f.view()).items[0].outcome, 'hit');
  await rm(dir, { recursive: true, force: true });
});

await checkAsync('取消的动作记 miss，回流命中率', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'fc-exec-miss-'));
  const f = makeForecaster({ dir, now: () => 1000, canAuto: () => true, minConfidence: 0.7 });
  await f.propose({
    items: [{ source: 'plan', title: '事', detail: '做件事', evidence: '任务 做件事 1/3' }],
    toolIdFor: () => 'goal_add',
  });
  const bus = fakeBus();
  const actions = { execTool: async () => ({ needConfirm: true, correlationId: 'cid-cancel' }) };
  const ex = createForecastExecutor({ forecaster: f, actions, bus, config: { forecast: {} } });
  await ex.executeProposal({ id: (await f.view()).items[0].id, force: true });
  bus.emitTerminal('cid-cancel', 'cancelled');
  await tick();
  const v = await f.view();
  assert.equal(v.items[0].outcome, 'miss');
  assert.equal(v.hitRate.samples, 1);
  await rm(dir, { recursive: true, force: true });
});

await checkAsync('高风险提议即使 force 也拒，且不留 executing 状态', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'fc-exec-risk-'));
  const f = makeForecaster({ dir, now: () => 1000 });
  await f.propose({ items: [{ source: 'plan', kind: 'send_message', title: '发消息', detail: '往外发', evidence: '任务 发出去' }], toolIdFor: () => 'send_qq' });
  let called = false;
  const ex = createForecastExecutor({ forecaster: f, actions: { execTool: async () => { called = true; } }, config: {} });
  const r = await ex.executeProposal({ id: (await f.view()).items[0].id, force: true });
  assert.equal(r.ok, false);
  assert.ok(String(r.error).includes('高风险'));
  assert.equal(called, false);
  assert.equal((await f.view()).items[0].state, 'pending');
  await rm(dir, { recursive: true, force: true });
});

await checkAsync('autoExecute=false 时不领条目；执行器抛错记 miss', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'fc-exec-off-'));
  const f = makeForecaster({ dir, now: () => 1000, canAuto: () => true, minConfidence: 0.7 });
  await f.propose({ items: [{ source: 'calendar', title: '会', detail: '一会', evidence: '日程 summary=会 start=2026-11-25T11:00' }], toolIdFor: () => 'goal_add' });
  let calls = 0;
  const actions = { execTool: async () => { calls++; return { state: 'done' }; } };
  const off = createForecastExecutor({ forecaster: f, actions, config: { forecast: { autoExecute: false } } });
  const r = await off.runAuto();
  assert.equal(r.ok, false);
  assert.equal(calls, 0);
  const on = createForecastExecutor({ forecaster: f, actions: { execTool: async () => { throw new Error('执行器挂了'); } }, config: { forecast: {} } });
  await on.executeProposal({ id: (await f.view()).items[0].id, force: true });
  assert.equal((await f.view()).items[0].outcome, 'miss');
  // 2026-11-25 复核 A2：force 只跳「这条提议自己的 auto 判据」，跳不过总闸。
  // 以前模型一句 [[run:forecast_exec|id|1]] 就能绕过用户关掉的 autoExecute。
  const forced = await off.executeProposal({ id: (await f.view()).items[0].id, force: true });
  assert.equal(forced.ok, false);
  assert.ok(String(forced.error).includes('已关闭'), String(forced.error));
  assert.equal(calls, 0, 'autoExecute=false 时 force 也不许动工具');
  await rm(dir, { recursive: true, force: true });
});

check('maxPerRun 夹在 1..3', () => {
  const ex = createForecastExecutor({ config: { forecast: { autoMaxPerRun: 99 } } });
  assert.equal(ex.maxPerRun(), 3);
  const ex2 = createForecastExecutor({ config: { forecast: { autoMaxPerRun: 0 } } });
  assert.equal(ex2.maxPerRun(), 1);
});

console.log(`forecast-executor: ${passed} 通过`);
