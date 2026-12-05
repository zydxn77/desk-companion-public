// 2026-11-27 完全权限单测（方案 §9 V1/V2/V3/V5/V10/V11/V13/V14）
// 命门：跳过逐次确认但保留 danger（群聊闸门 A 靠它）、LOCKED_TO_ASK 永不跳、
//       开关只能从壳触发、审计标 fullAccess:true、观察授权虚拟 grant。
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { ActionManager } from '../hub/actions.js';
import { createObservationGateway } from '../hub/core/observation/gateway.js';
import { LOCKED_TO_ASK, DISALLOW_ALLOW } from '../hub/core/permission/capability-matrix.js';

let passed = 0;
function check(name, fn) { try { fn(); console.log('✅', name); passed++; } catch (e) { console.error('❌', name, e.message); process.exitCode = 1; } }
async function checkAsync(name, fn) { try { await fn(); console.log('✅', name); passed++; } catch (e) { console.error('❌', name, e.message); process.exitCode = 1; } }

function makeBus() {
  const events = [];
  return { events, emitFromHub(e) { events.push(e); }, subscribe() {} };
}
const makeLog = () => ({ info() {}, warn() {}, error() {}, write() {} });

// 给 exec.run 提供 runTool；给其他 id 提供 findAction（带可控 handler）
function makeActions({ full = false, actionsFile = null, bus = makeBus(), settings = null, extraActions = {} } = {}) {
  const registry = {
    listTools: () => [],
    runTool: async () => ({ ok: true, text: 'stub' }),
    get: () => null,
    findAction: (id) => extraActions[id] ?? null,
  };
  const a = new ActionManager({
    bus, log: makeLog(), actionsFile, registry,
    fullAccess: () => full,
    settings,
    // 2026-12-03：LOCKED_TO_ASK 新增 hub/qqAllowGroup / hub/deleteVoice，给它们安全桩，
    // 这条测试只验「确认没被跳过」，不希望因为中枢函数没注入而误报。
    allowQqGroup: async () => ({ ok: true }),
    deleteVoice: async () => ({ ok: true }),
  });
  return { a, bus };
}

await checkAsync('V1：完全权限关，危险动作进 confirming，不回确认不执行', async () => {
  const { a } = makeActions({ full: false });
  const r = await a.request({
    id: 'exec.run', target: 'exec', payload: { tool: 'echo', args: [] },
    correlationId: 'v1-1', origin: 'brain', danger: true,
  });
  assert.equal(r.state, 'confirming');
  a.cancel('v1-1'); // 清掉确认计时器，别让测试进程空等 60 秒
});

await checkAsync('V2：完全权限开，危险动作直接 done，审计标 fullAccess:true', async () => {
  const tmp = await mkdtemp(path.join(tmpdir(), 'fullaccess-'));
  try {
    const file = path.join(tmp, 'actions.jsonl');
    const { a } = makeActions({ full: true, actionsFile: file });
    const r = await a.request({
      id: 'exec.run', target: 'exec', payload: { tool: 'echo', args: [] },
      correlationId: 'v2-1', origin: 'brain', danger: true,
    });
    assert.equal(r.state, 'done', `不该停在 confirming：${r.state}`);
    const lines = (await readFile(file, 'utf8')).trim().split('\n').filter(Boolean).map((x) => JSON.parse(x));
    assert.ok(lines.some((x) => x.fullAccess === true && x.danger === true), '审计应有 fullAccess:true 且 danger 仍为 true');
  } finally { await rm(tmp, { recursive: true, force: true }); }
});

await checkAsync('V3/V5 命门：完全权限开，LOCKED_TO_ASK 仍确认；danger 字段没被抹掉', async () => {
  const memoryHandler = { target: 'memory', label: '改记忆', danger: true, handler: async () => ({ ok: true }) };
  // 2026-11-28：LOCKED_TO_ASK 加了 mcp_call / qq_voice，这里按清单动态造 handler，
  // 否则「清单里多一项，这条测试就报没有适配器声明动作」——测试要跟着清单走，而不是反过来。
  const extraActions = Object.fromEntries([...LOCKED_TO_ASK].map((id) => [id, memoryHandler]));
  const { a } = makeActions({ full: true, extraActions });
  for (const id of LOCKED_TO_ASK) {
    const r = await a.request({ id, target: 'memory', payload: {}, correlationId: `v3-${id}`, origin: 'brain' });
    assert.equal(r.state, 'confirming', `${id} 必须仍弹确认（LOCKED_TO_ASK）`);
    a.cancel?.(`v3-${id}`);
  }
  // 对照：同样 danger:true 但不在 LOCKED_TO_ASK 的，应该直接 done
  const r2 = await a.request({
    id: 'exec.run', target: 'exec', payload: { tool: 'echo', args: [] },
    correlationId: 'v3-contrast', origin: 'brain', danger: true,
  });
  assert.equal(r2.state, 'done');
});

await checkAsync('V10/V11：hub/fullAccess 开要确认、关不要', async () => {
  const store = new Map();
  const settings = { get: (k) => store.get(k), set: (k, v) => store.set(k, v) };
  const bus = makeBus();
  const { a } = makeActions({ full: false, bus, settings });

  const on = await a.request({ id: 'hub/fullAccess', target: 'hub', payload: {}, correlationId: 'v10-1', origin: 'shell' });
  assert.equal(on.state, 'confirming', '开要确认');
  const done = await a.confirmTool('v10-1', 'shell');
  assert.equal(done.state, 'done', `确认后应执行：${done.state}`);
  assert.equal(settings.get('fullAccess'), true, '确认后应持久化');
  assert.ok(bus.events.some((e) => e.type === 'metric' && e.payload?.id === 'fullAccess'), '应广播指标');

  const { a: a2 } = makeActions({ full: true, bus, settings });
  const off = await a2.request({ id: 'hub/fullAccess', target: 'hub', payload: {}, correlationId: 'v11-1', origin: 'shell' });
  assert.equal(off.state, 'done', `关不用确认：${off.state}`);
  assert.equal(settings.get('fullAccess'), false, '关应写回 false');
});

await checkAsync('V10 真 Bus：确认后动作 done 而非 failed（守住 action 事件白名单）', async () => {
  // 2026-11-28 真机故障：handler 手工广播 action{ok,on,by}，这三个字段都不在
  // bus.PAYLOAD_KEYS.action 白名单 → emitFromHub 抛 BusError → 设置写进去了、
  // 动作却被标 failed、面板弹红字。fake bus 不校验，只有真 Bus 能复现。
  const { Bus } = await import('../hub/bus.js');
  const events = [];
  const bus = new Bus({ startedAt: Date.now(), log: null, onEvent: (e) => events.push(e) });
  const store = new Map();
  const settings = { get: (k) => store.get(k), set: (k, v) => store.set(k, v) };
  const { a } = makeActions({ full: false, bus, settings });
  const on = await a.request({ id: 'hub/fullAccess', target: 'hub', payload: {}, correlationId: 'v10-realbus-1', origin: 'shell' });
  assert.equal(on.state, 'confirming', '开要确认');
  const done = await a.confirmTool('v10-realbus-1', 'shell');
  assert.equal(done.state, 'done', `真 Bus 下确认后必须 done，不能 failed：${done.state} / ${done.error}`);
  assert.equal(settings.get('fullAccess'), true, '设置要写入');
  assert.ok(events.some((e) => e.type === 'action' && e.payload?.state === 'done'), '要有规范的 action{done}');
  assert.ok(events.every((e) => e.type !== 'action' || e.correlationId), 'action 事件必须带 correlationId');
});

await checkAsync('V13：大脑/QQ 不能开完全权限（handler 内显式拒）', async () => {
  const store = new Map();
  const settings = { get: (k) => store.get(k), set: (k, v) => store.set(k, v) };
  const { a } = makeActions({ full: false, settings });
  let err = null;
  try {
    await a.request({ id: 'hub/fullAccess', target: 'hub', payload: {}, correlationId: 'v13-1', origin: 'brain' });
  } catch (e) { err = e; }
  assert.ok(err, '大脑发起应直接被拒，不许进 confirming');
  assert.equal(err.code, 'FULL_ACCESS_SHELL_ONLY');
  assert.equal(settings.get('fullAccess'), undefined, '不该写入任何状态');
});

await checkAsync('V14：完全权限开时观察授权虚拟 grant 放行；关时仍按 policy', async () => {
  const cap = { id: 'windows.inspect_ui' };
  const added = [];
  const store = {
    add: (x) => { const o = { ...x, id: `o${added.length}` }; added.push(o); return o; },
    list: () => added,
    get: (id) => added.find((o) => o.id === id) ?? null,
  };
  const policy = {
    check: () => ({ allowed: false, reason: '没有有效授权' }),
    list: () => [],
    findValid: () => null,
  };
  let full = false;
  const gw = createObservationGateway({
    policy, store, candidates: { add: () => ({}), list: () => [], get: () => null },
    capabilities: { get: () => cap }, fullAccess: () => full,
  });
  assert.throws(() => gw.observe({ source: 'windows', type: 'inspect_ui' }), /没有观察授权/);
  full = true;
  const obs = gw.observe({ source: 'windows', type: 'inspect_ui' });
  assert.ok(obs.permissionRef.startsWith('fullaccess:'), '虚拟 grant 应带 fullaccess 标记');

  // 2026-11-28 复核修 N3：id 必须稳定 —— 原来按毫秒生成，observe 之后 list/get 永远读不回，
  // candidates.add 也必被 findValid 判「授权已失效」。这里三条一起断言。
  const obs2 = gw.observe({ source: 'windows', type: 'inspect_ui' });
  assert.equal(obs.permissionRef, obs2.permissionRef, '同一个会话里虚拟 grant 的 id 必须稳定');
  assert.equal(gw.list({ capability: 'windows.inspect_ui', scope: 'inspect_ui' }).length, 2, '完全权限下观察应能读回来');
  assert.ok(gw.get(obs.id, { capability: 'windows.inspect_ui', scope: 'inspect_ui' }), '按 id 取也要能取到');
  gw.candidates.add({ text: 'x', permissionRef: obs.permissionRef });
  full = false;
  assert.throws(() => gw.candidates.add({ text: 'y', permissionRef: obs.permissionRef }), /授权已失效|PERMISSION_GONE/);
});

// 2026-11-28 复核修 N4：standing 授权没有 grant 字段，网关不许直接 chk.grant.id
await checkAsync('V15：standing 授权（无 grant 字段）也能正常 observe/list，不 TypeError', async () => {
  const cap = { id: 'desktop.read_screen' };
  const added = [];
  const gw = createObservationGateway({
    policy: { check: () => ({ allowed: true, standing: { capability: cap.id, scope: 'screen' } }), list: () => [], findValid: () => null },
    store: { add: (x) => { const o = { ...x, id: `s${added.length}` }; added.push(o); return o; }, list: () => added, get: () => null },
    candidates: { add: () => ({}), list: () => [], get: () => null },
    capabilities: { get: () => cap },
  });
  const o = gw.observe({ source: 'desktop', type: 'screen' });
  assert.ok(o.permissionRef.startsWith('standing:'), `standing 应合成稳定引用：${o.permissionRef}`);
  assert.equal(gw.list({ capability: cap.id, scope: 'screen' }).length, 1);
});

check('DISALLOW_ALLOW：机制存在且能扩展（win_* 待接时登记）', () => {
  assert.ok(Array.isArray(DISALLOW_ALLOW));
  assert.ok(DISALLOW_ALLOW.includes('desktop_click'));
  assert.ok(DISALLOW_ALLOW.includes('file_write'));
});

console.log(`\n${passed} 项通过`);
