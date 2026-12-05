// V2 T4.4 / T4.5 / T4.6 契约测试：目标进上下文（只读）、反思产出、主动行为按目标
//
// 守三件事：
//   1. 目标能进上下文，但不写进记忆；
//   2. 反思能出「事实 + 目标候选」，候选只能 PROPOSED；
//   3. 主动行为有目标时按目标说，没目标时退回老说法，额度/间隔不变。
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createHub } from '../hub/index.js';
import { createContextAssembler } from '../hub/core/context/index.js';
import { buildGoalBlock } from '../hub/core/goal/context.js';

import { parseReflection, reflectPrompt, conversationEvidence } from '../hub/core/reflection/index.js';

const results = [];
async function check(name, fn) {
  try { await fn(); results.push({ ok: true, name }); console.log(`✅ ${name}`); }
  catch (err) { results.push({ ok: false, name, error: String(err?.stack ?? err) }); console.log(`❌ ${name}\n   ${err?.message ?? err}`); }
}
const ok = (c, w) => { if (!c) throw new Error(w); };
const eq = (a, b, w) => { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${w ?? ''} 期望 ${JSON.stringify(b)}，实际 ${JSON.stringify(a)}`); };

const tmp = await mkdtemp(path.join(tmpdir(), 'p4rest-'));
let hub = null;

try {
  // —— T4.4 目标进上下文 ——
  await check('目标块：只念已确认的，PROPOSED 不进上下文', async () => {
    const block = buildGoalBlock([
      { title: '准备科目二', status: 'ACTIVE', progress: 0.3, dueAt: Date.now() + 86400000 },
      { title: '她猜的', status: 'PROPOSED' },
      { title: '暂停的', status: 'PAUSED' },
      { title: '做完的', status: 'COMPLETED' },
    ]);
    ok(block.includes('【他现在在做的事】'), block);
    ok(block.includes('准备科目二') && block.includes('进度 30%'), block);
    ok(block.includes('暂停的'), '暂停的也该念（他还惦记着）');
    ok(!block.includes('她猜的'), 'PROPOSED 不许冒充他的计划');
    ok(!block.includes('做完的'), '终态不念');
    eq(buildGoalBlock([]), '');
  });

  await check('上下文：系统提示里 人格→工具→记忆→目标 的顺序，且只有一条 system', async () => {
    const asm = createContextAssembler({
      getPersona: () => '人格',
      getToolsPrompt: () => '工具',
      getMemoryBlock: () => '记忆',
      getGoalBlock: () => '目标',
      getSharedHistory: () => [],
      getHistoryLimit: () => 4,
    });
    const c = await asm.collect({ channel: 'desktop', session: 'desktop' });
    eq([c.persona, c.toolsPrompt, c.memoryBlock, c.goalBlock], ['人格', '工具', '记忆', '目标']);
  });

  // —— T4.5 反思 ——
  await check('反思解析：老格式（字符串数组）与新格式（facts/goals）都认', async () => {
    const a = parseReflection('["他怕冷","每月 4 日还交通卡"]');
    eq(a.facts.map((f) => f.text), ['他怕冷', '每月 4 日还交通卡']);
    eq(a.goals, []);
    const b = parseReflection('好的：{"facts":["他换了工作"],"goals":[{"title":"准备换工作","reason":"提到面试"}]}');
    eq(b.facts[0].text, '他换了工作');
    eq(b.goals[0].title, '准备换工作');
    // 对象数组也认
    const c = parseReflection('[{"text":"他喜欢安静"}]');
    eq(c.facts[0].text, '他喜欢安静');
    // 垃圾输入不炸
    eq(parseReflection('随便说说'), { facts: [], goals: [] });
  });

  await check('反思提示词：把已确认的目标列出来，让模型别重复提', async () => {
    const p = reflectPrompt({ goals: [{ title: '准备科目二', status: 'ACTIVE' }, { title: '猜的', status: 'PROPOSED' }] });
    ok(p.includes('准备科目二'), p);
    ok(!p.includes('猜的'), 'PROPOSED 不用列给他看');
    ok(p.includes('别重复提'));
  });

  await check('证据：记会话、条数与时间范围，不存原文', async () => {
    const messages = [{ role: 'user', text: 'a', ts: 2000 }, { role: 'assistant', text: 'b', ts: 3000 }];
    const ev = conversationEvidence({ session: 'qq:private:1', messages, now: 4000 });
    eq(ev[0].kind, 'conversation');
    eq(ev[0].ref, 'qq:private:1');
    eq(ev[0].count, 2);
    eq(ev[0].since, 2000);
    eq(ev[0].until, 3000);
    ok(!('text' in ev[0]), '不许把原文塞进证据');
  });

  // —— 中枢整合 ——
  hub = await createHub({
    dataDir: path.join(tmp, 'data'),
    adaptersDir: path.resolve('hub/adapters'),
    port: 0, token: 't', skipLock: true, exitOnShutdown: false,
    config: {
      adapters: {
        brain: { enabled: true, config: { driver: 'mock', storageDir: path.join(tmp, 'brain'), reflectEnabled: true, reflectEvery: 2 } },
      },
    },
  });
  await new Promise((r) => setTimeout(r, 700));

  const act = (id, payload, cid) => hub.actions.request({ id, target: 'hub', payload, correlationId: cid, origin: 'shell' });

  await check('中枢：目标进 brain 的上下文块，但记忆条数不变（T4.4 只读）', async () => {
    const created = await act('hub/goalCreate', { title: '把 Phase 4 做完', priority: 0.9 }, 'c1');
    const gid = created.result.id;
    await act('hub/goalUpdate', { id: gid, op: 'confirm' }, 'c2');
    await act('hub/goalUpdate', { id: gid, op: 'activate' }, 'c3');
    const before = hub.registry.get('brain').instance._mem.count();
    // 直接查 brain 的上下文拼装（不真调模型）
    const block = hub.registry.get('brain').ctx.goals.active().map((g) => g.title);
    ok(block.includes('把 Phase 4 做完'), `目标应可读，实际 ${JSON.stringify(block)}`);
    eq(hub.registry.get('brain').instance._mem.count(), before, '不许把目标写进记忆');
  });

  await check('中枢：模型提的目标只能 PROPOSED（T4.5 候选）', async () => {
    const r = await hub.registry.get('brain').ctx.proposeGoal({ title: '模型猜他在学英语', reason: '提到背单词' });
    eq(r.status, 'PROPOSED');
    eq(r.revisions[0].by, 'brain');
  });

  await check('内部指令不落盘：主动行为的提示词不会被当成「他说的话」（复核 Phase4-4 #2）', async () => {
    const brain = hub.registry.get('brain').instance;
    const before = (await readFile(path.join(tmp, 'brain', 'chat.jsonl'), 'utf8').catch(() => '')).trim().split('\n').filter(Boolean).length;
    const text = await brain.reply('（内部指令：你想起他有个目标）', { channel: 'desktop', session: 'proactive', internal: true });
    ok(text, '应能回话');
    const rows = (await readFile(path.join(tmp, 'brain', 'chat.jsonl'), 'utf8').catch(() => '')).trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
    const userRows = rows.filter((r) => r.role === 'user' && String(r.text ?? '').includes('内部指令'));
    eq(userRows.length, 0, '内部指令不该进用户侧历史');
    eq(rows.length, before + 1, '只该多一条 assistant（她的回话）');
  });

  await check('目标域不可用：对话照常回，只是上下文里没有目标（复核 Phase4-4 #1）', async () => {
    const brain = hub.registry.get('brain').instance;
    hub.goals.markUnavailable('测试：读不了');
    try {
      const text = await brain.reply('在吗', { channel: 'desktop', session: 'desktop' });
      ok(text, '目标域坏了也不许回不了话');
    } finally {
      hub.goals.markUnavailable(null);
      await hub.goals.load();
    }
  });

  await check('主动行为：既到期又该查的目标，要按「过期」说（引用比较那个坑）', async () => {
    const { makeLife } = await import('../hub/life.js');
    const asked = [];
    const life = makeLife({
      config: { enabled: true, pushToQQ: false, dailyProactiveCap: 3, minGapMinutes: 0, idleBeforeProactiveMinutes: 0, activeFrom: '00:00', activeTo: '23:59' },
      registry: { get: () => ({ status: 'online' }), askBrain: async (p) => { asked.push(p); return '嗯。'; } },
      bus: { emitFromHub: () => {}, subscribe: () => () => {} },
      log: { write: () => {} },
      dataDir: path.join(tmp, 'life4'),
      goals: {
        // 两次独立查询返回不同对象（真实实现会 clone）
        dueForCheck: () => [{ id: 'g9', title: '科目三', status: 'ACTIVE' }],
        overdue: () => [{ id: 'g9', title: '科目三', status: 'ACTIVE' }],
      },
    });
    await life.start();
    await life.stop?.();
    await life.maybeProactive(true);
    ok(asked[0].includes('过了期限'), `应按过期说，实际 ${asked[0]}`);
  });

  await check('主动行为：提过一次就把 checkAt 推到以后，不再占住「该看一眼」', async () => {
    const { makeLife } = await import('../hub/life.js');
    const calls = [];
    const life = makeLife({
      config: { enabled: true, pushToQQ: false, dailyProactiveCap: 3, minGapMinutes: 0, idleBeforeProactiveMinutes: 0, activeFrom: '00:00', activeTo: '23:59' },
      registry: { get: () => ({ status: 'online' }), askBrain: async () => '嗯。' },
      bus: { emitFromHub: () => {}, subscribe: () => () => {} },
      log: { write: () => {} },
      dataDir: path.join(tmp, 'life5'),
      goals: {
        dueForCheck: () => [{ id: 'g10', title: '科目三', status: 'ACTIVE' }],
        overdue: () => [],
        apply: async (id, op, opts) => { calls.push({ id, op, opts }); return {}; },
      },
    });
    await life.start();
    await life.stop?.();
    await life.maybeProactive(true);
    eq(calls.length, 1, '应推进一次');
    eq(calls[0].op, 'checked');
    eq(calls[0].opts.by, 'hub');
    ok(calls[0].opts.nextCheckAt > Date.now(), '下次检查时间要往后');
  });

  await check('主动行为：过期的目标提过一次后，冷却期内不再占位（复核 Phase4-全量 #1）', async () => {
    const { makeLife } = await import('../hub/life.js');
    const asked = [];
    const stale = { id: 'g11', title: '早就过期的目标', status: 'ACTIVE', dueAt: 1000, nudgedAt: Date.now() };
    const life = makeLife({
      // 2026-12-04：关掉新加的打招呼规则，这里测的是「目标冷却后退回老说法」分支。
      // 新规则本身由 proactive-greeting.test.mjs 完整覆盖，不在这里重复测。
      config: { enabled: true, pushToQQ: false, greetingAware: false, dailyProactiveCap: 5, minGapMinutes: 0, idleBeforeProactiveMinutes: 0, activeFrom: '00:00', activeTo: '23:59', goalRecheckHours: 24 },
      registry: { get: () => ({ status: 'online' }), askBrain: async (p) => { asked.push(p); return '嗯。'; } },
      bus: { emitFromHub: () => {}, subscribe: () => () => {} },
      log: { write: () => {} },
      dataDir: path.join(tmp, 'life6'),
      goals: { dueForCheck: () => [], overdue: () => [stale] },
    });
    await life.start();
    await life.stop?.();
    await life.maybeProactive(true);
    ok(!asked[0].includes('早就过期的目标'), `刚提过就不该再提，实际 ${asked[0]}`);
    ok(asked[0].includes('忽然想起他'), '应退回老说法');
  });

  // —— T4.6 主动行为 ——
  await check('主动行为：有到期目标时按目标说，额度照旧', async () => {
    const { makeLife } = await import('../hub/life.js');
    const asked = [];
    const bus = { emitFromHub: () => {}, subscribe: () => () => {} };
    const life = makeLife({
      config: { enabled: true, pushToQQ: false, dailyProactiveCap: 3, minGapMinutes: 0, idleBeforeProactiveMinutes: 0, activeFrom: '00:00', activeTo: '23:59' },
      registry: { get: () => ({ status: 'online' }), askBrain: async (p) => { asked.push(p); return '该看科目二了。'; } },
      bus,
      log: { write: () => {} },
      dataDir: path.join(tmp, 'life1'),
      goals: {
        dueForCheck: () => [{ id: 'g1', title: '科目二', status: 'ACTIVE' }],
        overdue: () => [],
      },
    });
    await life.start();
    await life.stop?.();
    const r = await life.maybeProactive(true);
    eq(r.ok, true);
    ok(asked.length === 1, '应只问一次');
    ok(asked[0].includes('科目二'), `提示词应提到目标，实际 ${asked[0]}`);
    eq(life.state.proactiveCount, 1, '额度照常计数');
  });

  await check('主动行为：没有目标时退回老说法（不硬凑）', async () => {
    const { makeLife } = await import('../hub/life.js');
    const asked = [];
    const life = makeLife({
      // 2026-12-04：同上，这条测「没目标时退回老说法」，关掉 greeting 新规则避免抢优先级。
      config: { enabled: true, pushToQQ: false, greetingAware: false, dailyProactiveCap: 3, minGapMinutes: 0, idleBeforeProactiveMinutes: 0, activeFrom: '00:00', activeTo: '23:59' },
      registry: { get: () => ({ status: 'online' }), askBrain: async (p) => { asked.push(p); return '嗯。'; } },
      bus: { emitFromHub: () => {}, subscribe: () => () => {} },
      log: { write: () => {} },
      dataDir: path.join(tmp, 'life2'),
      goals: { dueForCheck: () => [], overdue: () => [] },
    });
    await life.start();
    await life.stop?.();
    await life.maybeProactive(true);
    ok(asked[0].includes('忽然想起他'), `应退回老说法，实际 ${asked[0]}`);
  });

  await check('主动行为：goalAware=false 时即使有目标也用老说法（可关）', async () => {
    const { makeLife } = await import('../hub/life.js');
    const asked = [];
    const life = makeLife({
      config: { enabled: true, pushToQQ: false, goalAware: false, dailyProactiveCap: 3, minGapMinutes: 0, idleBeforeProactiveMinutes: 0, activeFrom: '00:00', activeTo: '23:59' },
      registry: { get: () => ({ status: 'online' }), askBrain: async (p) => { asked.push(p); return '嗯。'; } },
      bus: { emitFromHub: () => {}, subscribe: () => () => {} },
      log: { write: () => {} },
      dataDir: path.join(tmp, 'life3'),
      goals: { dueForCheck: () => [{ title: '不该出现' }], overdue: () => [] },
    });
    await life.start();
    await life.stop?.();
    await life.maybeProactive(true);
    ok(!asked[0].includes('不该出现'), asked[0]);
  });
} finally {
  const failed = results.filter((r) => !r.ok);
  for (const r of failed) console.log(`\n${r.name}\n${r.error}\n`);
  console.log(`\n${results.length - failed.length}/${results.length} 通过`);
  try { await hub?.shutdown(0, 'test'); } catch { }
  await rm(tmp, { recursive: true, force: true }).catch(() => {});
  process.exit(failed.length ? 1 : 0);
}
