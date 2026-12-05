// Phase 5 契约测试：事件进上下文 + 主动行为依据换成 Context+Goal + 无价值事件不打扰
//
// 守三件事：
//   1. 事件环只收「对说话有用」的（action 终态 / notice / session），metric/stream 不进；
//   2. 事件能进 system（在目标之后），但**不派生记忆**；
//   3. 主动行为：有目标按目标、没目标按「刚才的结果」、都没有才泛泛；空事件与普通观察都不打扰。
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createHub } from '../hub/index.js';
import { EventRing, buildEventBlock } from '../hub/core/context/events.js';
import { createContextAssembler } from '../hub/core/context/index.js';
import { makeLife } from '../hub/life.js';

const results = [];
async function check(name, fn) {
  try { await fn(); results.push({ ok: true, name }); console.log(`✅ ${name}`); }
  catch (err) { results.push({ ok: false, name, error: String(err?.stack ?? err) }); console.log(`❌ ${name}\n   ${err?.message ?? err}`); }
}
const ok = (c, w) => { if (!c) throw new Error(w); };
const eq = (a, b, w) => { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${w ?? ''} 期望 ${JSON.stringify(b)}，实际 ${JSON.stringify(a)}`); };

// 假总线：只需要 subscribe
function fakeBus() {
  const subs = new Set();
  return {
    subscribe: (fn) => { subs.add(fn); return () => subs.delete(fn); },
    emit: (ev) => { for (const fn of subs) fn(ev); },
  };
}

const tmp = await mkdtemp(path.join(tmpdir(), 'p5-'));

try {
  await check('事件环：limit=0 就是不要（与历史选择语义一致）', async () => {
    const bus = fakeBus();
    const ring = new EventRing({ bus, cap: 10 });
    bus.emit({ type: 'notice', ts: Date.now(), payload: { title: 'x' } });
    eq(ring.recent({ limit: 0 }), []);
    eq(ring.recent({ limit: 1 }).length, 1);
    ring.stop();
  });

  await check('事件环：只收 action 终态 / notice / session，指标与流不进', async () => {
    const bus = fakeBus();
    const ring = new EventRing({ bus, cap: 10 });
    bus.emit({ type: 'metric', ts: Date.now(), payload: { id: 'm1' } });
    bus.emit({ type: 'stream', ts: Date.now(), payload: { id: 's1' } });
    bus.emit({ type: 'action', ts: Date.now(), payload: { id: 'a1', state: 'pending' } });
    bus.emit({ type: 'action', ts: Date.now(), payload: { id: 'a2', state: 'done', label: '查天气', origin: 'brain' } });
    bus.emit({ type: 'notice', ts: Date.now(), payload: { title: '提醒' } });
    bus.emit({ type: 'session', ts: Date.now(), payload: { id: 'desktop' } });
    const types = ring.recent({ limit: 10 }).map((e) => e.type);
    eq(types, ['action', 'notice', 'session'], '过程态与指标都不该进');
    eq(ring.recent({ limit: 1, kinds: ['action'] })[0].payload.label, '查天气');
    ring.stop();
  });

  await check('事件环节流：超过上限只留最近的', async () => {
    const bus = fakeBus();
    const ring = new EventRing({ bus, cap: 3 });
    for (let i = 0; i < 6; i++) bus.emit({ type: 'notice', ts: 1000 + i, payload: { title: `n${i}` } });
    eq(ring.recent({ limit: 10 }).map((e) => e.payload.title), ['n3', 'n4', 'n5']);
    eq(ring.size(), 3);
    ring.stop();
  });

  await check('事件块：只念两小时内、最多三条，老的自动丢弃', async () => {
    const now = 10 * 3600_000;
    const block = buildEventBlock([
      { type: 'action', ts: now - 5 * 3600_000, payload: { state: 'done', label: '很久以前' } },
      { type: 'action', ts: now - 60_000, payload: { state: 'done', label: '查天气' } },
      { type: 'action', ts: now - 50_000, payload: { state: 'failed', label: '写文件' } },
      { type: 'notice', ts: now - 40_000, payload: { title: '提醒他吃药' } },
      { type: 'notice', ts: now - 30_000, payload: { title: '第四条' } },
    ], { now });
    ok(block.includes('【刚才发生的事】'), block);
    ok(!block.includes('很久以前'), '超过时间窗的丢掉');
    eq(block.split('\n').length, 4, '标题 + 三条');
    ok(!block.includes('查天气'), '只留最新三条（查天气被挤掉）');
    ok(block.includes('第四条'), '最新的那条要在');
    eq(buildEventBlock([], { now }), '', '没有事件就空块');
  });

  await check('上下文：顺序 人格→工具→记忆→目标→事件，仍只有一条 system', async () => {
    const asm = createContextAssembler({
      getPersona: () => '人格', getToolsPrompt: () => '工具', getMemoryBlock: () => '记忆',
      getGoalBlock: () => '目标', getEventBlock: () => '事件',
      getSharedHistory: () => [], getHistoryLimit: () => 4,
    });
    const c = await asm.collect({ channel: 'desktop', session: 'desktop' });
    eq([c.persona, c.toolsPrompt, c.memoryBlock, c.goalBlock, c.eventBlock], ['人格', '工具', '记忆', '目标', '事件']);
  });

  await check('事件环：session 快照会合并，不会把环冲满（复核 Phase5 #2）', async () => {
    const bus = fakeBus();
    const ring = new EventRing({ bus, cap: 20 });
    const now = Date.now();
    for (let i = 0; i < 30; i++) {
      bus.emit({ type: 'session', ts: now + i, payload: { id: 'spotify', kind: 'music', playing: true } });
    }
    eq(ring.size(), 1, '同一应用十分钟内只留一条');
    bus.emit({ type: 'action', ts: now + 100, payload: { id: 'a1', state: 'done', label: '查天气', origin: 'brain' } });
    eq(ring.recent({ limit: 10 }).map((e) => e.type), ['session', 'action'], '动作不被快照挤掉');
    ring.stop();
  });

  await check('事件块：不是 brain 发起的动作不许说成「我刚做的」；固定标题的提醒改用正文', async () => {
    const now = 1000 * 3600;
    const block = buildEventBlock([
      { type: 'action', ts: now - 1000, payload: { id: 'x', state: 'done', label: '打开设置', origin: 'shell' } },
      { type: 'notice', ts: now - 900, payload: { title: '灵溪', text: '该喝水了' } },
    ], { now });
    ok(block.includes('有一个动作'), block);
    ok(block.includes('不是我发起的'), block);
    ok(!block.includes('我刚'), '不许把别人做的说成她做的');
    ok(block.includes('该喝水了'), '固定标题改用正文');
  });

  await check('门面：没有 events 能力的适配器读不到事件（复核 Phase5 #3）', async () => {
    // exec 适配器没有声明 events 能力
    const hub2 = await createHub({
      dataDir: path.join(tmp, 'data2'),
      adaptersDir: path.resolve('hub/adapters'),
      port: 0, token: 't', skipLock: true, exitOnShutdown: false,
      config: { adapters: { exec: { enabled: true, config: {} } } },
    });
    try {
      await new Promise((r) => setTimeout(r, 400));
      const entry = hub2.registry.get('exec');
      ok(entry, 'exec 适配器应已加载');
      eq(entry.ctx?.events ?? null, null, '没声明 events 就拿不到');
      // 拿不到的门面要是 null，不是空对象（空对象会被误当成「有但没数据」）
      ok(!entry.ctx?.events, '必须是 null');
    } finally {
      try { await hub2.shutdown(0, 'test'); } catch { }
    }
  });

  await check('生命周期：hub 关停后事件环解绑并清空（复核 Phase5 #4）', async () => {
    const dir = path.join(tmp, 'stop');
    const hub3 = await createHub({
      dataDir: dir, adaptersDir: path.resolve('hub/adapters'),
      port: 0, token: 't', skipLock: true, exitOnShutdown: false,
      config: { adapters: { brain: { enabled: true, config: { driver: 'mock', storageDir: path.join(tmp, 'brain3') } } } },
    });
    await new Promise((r) => setTimeout(r, 500));
    await hub3.shutdown(0, 'test');
    eq(hub3.eventRing.size(), 0, '关停后环应为空');
  });

  await check('主动行为：别人发起的动作、以及她自己的主动推送，都不当依据（复核 Phase5 #1/#6）', async () => {
    const asked = [];
    const bus = fakeBus();
    const ring = new EventRing({ bus, cap: 20 });
    const now = Date.now();
    bus.emit({ type: 'action', ts: now, payload: { id: 'hub/setSetting', state: 'done', label: '改设置', origin: 'shell' } });
    bus.emit({ type: 'action', ts: now + 1, payload: { id: 'hub/proactiveSay', state: 'done', label: '主动发一条到 QQ', origin: 'brain' } });
    const life = makeLife({
      // 2026-12-04：这条测「动作不当依据 → 退回老说法」，关掉 greeting 新规则。
      // 新规则本身由 proactive-greeting.test.mjs 完整覆盖。
      config: { enabled: true, pushToQQ: false, greetingAware: false, dailyProactiveCap: 3, minGapMinutes: 0, idleBeforeProactiveMinutes: 0, activeFrom: '00:00', activeTo: '23:59' },
      registry: { get: () => ({ status: 'online' }), askBrain: async (p) => { asked.push(p); return '嗯。'; } },
      bus: { emitFromHub: () => {}, subscribe: () => () => {} },
      log: { write: () => {} },
      dataDir: path.join(tmp, 'life3'),
      goals: { dueForCheck: () => [], overdue: () => [] },
      events: ring,
    });
    await life.start();
    await life.stop?.();
    await life.maybeProactive(true);
    ok(asked[0].includes('忽然想起他'), `都不该当依据，实际 ${asked[0]}`);
    ring.stop();
  });

  // —— 中枢整合 ——
  const hub = await createHub({
    dataDir: path.join(tmp, 'data'),
    adaptersDir: path.resolve('hub/adapters'),
    port: 0, token: 't', skipLock: true, exitOnShutdown: false,
    config: { adapters: { brain: { enabled: true, config: { driver: 'mock', storageDir: path.join(tmp, 'brain') } } } },
  });
  await new Promise((r) => setTimeout(r, 700));

  await check('中枢：执行一次动作后，事件环里能看到它的终态（且没进记忆）', async () => {
    const before = hub.registry.get('brain').instance._mem.count();
    await hub.actions.request({ id: 'hub/goalCreate', target: 'hub', payload: { title: '测试事件' }, correlationId: 'e1', origin: 'shell' });
    const recent = hub.eventRing.recent({ limit: 10 });
    ok(recent.some((e) => e.type === 'action' && ['done', 'failed'].includes(String(e.payload?.state))), `应能看到动作终态，实际 ${JSON.stringify(recent.map((e) => [e.type, e.payload?.state]))}`);
    eq(hub.registry.get('brain').instance._mem.count(), before, '事件不许派生记忆');
  });

  await check('中枢：brain 的上下文块里能念出事件', async () => {
    const entry = hub.registry.get('brain');
    const block = entry.ctx.events.recent({ limit: 5 });
    ok(Array.isArray(block), 'ctx.events 应可读');
    ok(block.length > 0, '刚执行过动作，环里应该有东西');
  });

  await check('主动行为：没有目标时按「刚才没做成」说，指标/空观察不打扰', async () => {
    const asked = [];
    const bus = fakeBus();
    const ring = new EventRing({ bus, cap: 20 });
    bus.emit({ type: 'metric', ts: Date.now(), payload: { id: 'mem.count', value: 3 } });
    bus.emit({ type: 'action', ts: Date.now(), payload: { id: 'files.write', state: 'failed', label: '写文件', origin: 'brain' } });
    const life = makeLife({
      // 2026-12-04：这条测「按刚才没做成的动作说」，关掉 greeting 新规则避免它抢优先级。
      config: { enabled: true, pushToQQ: false, greetingAware: false, dailyProactiveCap: 3, minGapMinutes: 0, idleBeforeProactiveMinutes: 0, activeFrom: '00:00', activeTo: '23:59' },
      registry: { get: () => ({ status: 'online' }), askBrain: async (p) => { asked.push(p); return '嗯。'; } },
      bus: { emitFromHub: () => {}, subscribe: () => () => {} },
      log: { write: () => {} },
      dataDir: path.join(tmp, 'life1'),
      goals: { dueForCheck: () => [], overdue: () => [] },
      events: ring,
    });
    await life.start();
    await life.stop?.();
    await life.maybeProactive(true);
    ok(asked[0].includes('没做成') && asked[0].includes('写文件'), `应按刚才的失败说，实际 ${asked[0]}`);
    ok(!asked[0].includes('mem.count'), '指标不进提示词');
    ring.stop();
  });

  await check('主动行为：只剩指标/空观察时，退回泛泛那句（不硬凑）', async () => {
    const asked = [];
    const bus = fakeBus();
    const ring = new EventRing({ bus, cap: 20 });
    bus.emit({ type: 'metric', ts: Date.now(), payload: { id: 'cpu', value: 10 } });
    const life = makeLife({
      // 2026-12-04：这条测「只剩指标时退回老说法」，关掉 greeting 新规则避免它抢优先级。
      config: { enabled: true, pushToQQ: false, greetingAware: false, dailyProactiveCap: 3, minGapMinutes: 0, idleBeforeProactiveMinutes: 0, activeFrom: '00:00', activeTo: '23:59' },
      registry: { get: () => ({ status: 'online' }), askBrain: async (p) => { asked.push(p); return '嗯。'; } },
      bus: { emitFromHub: () => {}, subscribe: () => () => {} },
      log: { write: () => {} },
      dataDir: path.join(tmp, 'life2'),
      goals: { dueForCheck: () => [], overdue: () => [] },
      events: ring,
      // 观察（候选）就算递进来也不该被主动行为消费 —— 这就是「无价值观察不打扰」
      observations: { list: () => [{ kind: 'app', app: '某游戏', confidence: 0.99 }] },
    });
    await life.start();
    await life.stop?.();
    await life.maybeProactive(true);
    eq(asked.length, 1);
    ok(asked[0].includes('忽然想起他'), asked[0]);
    ok(!asked[0].includes('某游戏'), '观察不该被拿来当主动开口的理由');
    ring.stop();
  });
} finally {
  const failed = results.filter((r) => !r.ok);
  for (const r of failed) console.log(`\n${r.name}\n${r.error}\n`);
  console.log(`\n${results.length - failed.length}/${results.length} 通过`);
  try { await rm(tmp, { recursive: true, force: true }); } catch { }
  process.exit(failed.length ? 1 : 0);
}
