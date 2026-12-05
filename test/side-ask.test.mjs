// V2 T1.1 补测（2026-11-14 交叉验证后补）：记忆维护那三条也必须走 port
//
// 背景：glm-5.3 独立复核时指出 `_maybeDaily` / `_maybeMonthly` / `_maybeReflect` 仍是裸 fetch，
// 既不分类错误、也不带 max_tokens —— 本地 thinking 模型会把超时烧光然后被空 catch 吃掉。
// 这三个用例把「走 port + 带上限」钉死，另外加一条静态检查：brain 里不许再有 `await fetch(`。
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import brain from '../hub/adapters/brain/index.js';
import { reflectPrompt } from '../hub/core/reflection/index.js';

const results = [];
async function check(name, fn) {
  try { await fn(); results.push({ ok: true, name }); console.log(`✅ ${name}`); }
  catch (err) { results.push({ ok: false, name, error: String(err?.stack ?? err) }); console.log(`❌ ${name}\n   ${err?.message ?? err}`); }
}
const ok = (c, w) => { if (!c) throw new Error(w); };
const eq = (a, b, w) => { if (a !== b) throw new Error(`${w ?? ''} 期望 ${JSON.stringify(b)}，实际 ${JSON.stringify(a)}`); };

function fakeProvider(text) {
  const calls = [];
  return {
    id: 'fake',
    calls,
    async complete(args) { calls.push(args); return { text, usage: { totalTokens: 3 }, model: 'fake' }; },
  };
}

const tmp = await mkdtemp(path.join(tmpdir(), 'sideask-test-'));
const memAdds = [];

function wire({ providerText = '["他喜欢咖啡"]', config = {} } = {}) {
  brain._provider = fakeProvider(providerText);
  brain._ctx = {
    config: { model: 'm', timeoutMs: 1000, reflectEnabled: true, reflectEvery: 1, storageDir: tmp, ...config },
    log: () => {},
    emit: () => {},
  };
  brain._turns = new Map();
  brain._sessions = new Map([['desktop', [
    { role: 'user', text: '我喜欢喝咖啡' },
    { role: 'assistant', text: '嗯。' },
  ]]]);
  memAdds.length = 0;
  brain._mem = {
    list: () => [],
    add: async (t) => { memAdds.push(t); },
    addRecord: async (rec) => { memAdds.push(rec?.text ?? ''); return rec; },
    count: () => memAdds.length,
    promptBlock: () => '',
  };
  return brain._provider;
}

try {
  await check('反思：走 provider，并在没配 maxTokens 时给侧线任务一个上限（512）', async () => {
    const p = wire({ config: { maxTokens: 0 } });
    await brain._maybeReflect('desktop');
    eq(p.calls.length, 1, '应只调一次 provider');
    eq(p.calls[0].maxTokens, 512, '没配上限时侧线任务应兜 512');
    eq(p.calls[0].messages.length, 2, '一条 system + 一条 user');
    ok(memAdds.includes('他喜欢咖啡'), `应把提炼结果写进记忆，实际 ${JSON.stringify(memAdds)}`);
  });

  await check('反思：配置里指定了 maxTokens 就听配置', async () => {
    const p = wire({ config: { maxTokens: 64 } });
    await brain._maybeReflect('desktop');
    eq(p.calls[0].maxTokens, 64);
  });

  await check('日结：走 provider（不再裸 fetch），并且按会话各调一次', async () => {
    const y = new Date(Date.now() - 86400000).toISOString().slice(0, 10);
    const rows = [
      { ts: `${y}T10:00:00.000Z`, role: 'user', text: '明天要交报告', channel: 'desktop', session: 'desktop' },
      { ts: `${y}T10:00:05.000Z`, role: 'assistant', text: '写完再睡。', channel: 'desktop', session: 'desktop' },
      { ts: `${y}T11:00:00.000Z`, role: 'user', text: '可能熬到两点', channel: 'desktop', session: 'desktop' },
      { ts: `${y}T11:00:06.000Z`, role: 'assistant', text: '别熬太狠。', channel: 'desktop', session: 'desktop' },
    ];
    await writeFile(path.join(tmp, 'chat.jsonl'), rows.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');
    const p = wire({ config: { dailySummaryEnabled: true, dailySummaryHour: 0, dailySummaryMinMessages: 4 } });
    brain._dailyDone = null;
    await brain._maybeDaily();
    eq(p.calls.length, 1, '一个会话应调一次');
    eq(p.calls[0].maxTokens, 512);
    ok(memAdds.length >= 1, '应写入日结事实');
  });

  await check('月结：走 provider', async () => {
    const p = wire({ config: { monthlySummaryEnabled: true } });
    brain._monthlyDone = null;
    brain._monthlyForce = true;   // 月结正常只在每月 1 日跑，测试用这个开关（代码里就是测试口）
    brain._mem.list = () => [1, 2, 3, 4].map((i) => ({ text: `事实${i}`, source: 'daily', ts: Date.now() }));
    await brain._maybeMonthly();
    brain._monthlyForce = false;
    eq(p.calls.length, 1);
    eq(p.calls[0].maxTokens, 512);
  });

  await check('静态检查：brain 适配器里不再有裸 `await fetch(`', async () => {
    const src = await readFile('hub/adapters/brain/index.js', 'utf8');
    const hits = src.split('\n').map((l, i) => [i + 1, l]).filter(([, l]) => /await\s+fetch\s*\(/.test(l));
    ok(hits.length === 0, `还有 ${hits.length} 处：${hits.map(([n, l]) => `L${n} ${l.trim()}`).join(' / ')}`);
  });

  // 2026-11-14 复核 #8：模型回对象数组时，String(item) 会变成 "[object Object]" 入库
  await check('模型回对象数组：取它的 text 字段，不许写 [object Object]', async () => {
    const y = new Date(Date.now() - 86400000).toISOString().slice(0, 10);
    const rows = [
      { ts: `${y}T10:00:00.000Z`, role: 'user', text: '我换工作了', channel: 'desktop', session: 'desktop' },
      { ts: `${y}T10:00:05.000Z`, role: 'assistant', text: '换到哪。', channel: 'desktop', session: 'desktop' },
    ];
    await writeFile(path.join(tmp, 'chat.jsonl'), rows.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');
    wire({ providerText: '[{"text":"他换了工作"}]', config: { dailySummaryEnabled: true, dailySummaryHour: 0, dailySummaryMinMessages: 2 } });
    brain._dailyDone = null;
    await brain._maybeDaily();
    ok(memAdds.includes('他换了工作'), `应存对象里的 text，实际 ${JSON.stringify(memAdds)}`);
    ok(!memAdds.some((t) => t.includes('[object Object]')), '不许写 [object Object]');
  });

  // 复核 #7：撤回过的同文如果不在去重集合里，会被重新提炼成一个新的 active
  // 复核 Phase4-4 #4：反思提示词里给了目标标题，模型复述一句就会被当成「他说的话」
  await check('反思：短标题（<4 字）不喂给模型，也不误杀正常事实（复核 Phase4-全量 #2）', async () => {
    const p = reflectPrompt({ goals: [{ title: '考研', status: 'ACTIVE' }] });
    ok(!p.includes('考研'), '短标题不该列进提示词');
    wire({ providerText: '{"facts":["他换了工作"],"goals":[]}' });
    brain._ctx.goals = { active: () => [{ title: '考研', status: 'ACTIVE' }], list: () => [] };
    memAdds.length = 0;
    await brain._maybeReflect('desktop');
    ok(memAdds.includes('他换了工作'), `正常事实不该被误杀，实际 ${JSON.stringify(memAdds)}`);
  });

  // 复核 Phase5 #9：主动行为的回合只存 assistant，日结会把她的提示词派生物当成「我：…」写进记忆
  await check('日结：跳过内部指令会话（proactive / 判不出的桶）', async () => {
    const y = new Date(Date.now() - 86400000).toISOString().slice(0, 10);
    const rows = [];
    for (let i = 0; i < 6; i++) {
      rows.push({ ts: `${y}T0${i}:00:00.000Z`, role: 'assistant', text: `主动说第 ${i} 句`, channel: 'desktop', session: 'proactive' });
      rows.push({ ts: `${y}T0${i}:30:00.000Z`, role: 'assistant', text: `群里的第 ${i} 句`, channel: 'qq', session: 'qq:group' });
    }
    await writeFile(path.join(tmp, 'chat.jsonl'), rows.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');
    const p = wire({ providerText: '["不该出现"]', config: { dailySummaryEnabled: true, dailySummaryHour: 0, dailySummaryMinMessages: 2 } });
    brain._dailyDone = null;
    memAdds.length = 0;
    await brain._maybeDaily();
    eq(p.calls.length, 0, '内部指令/共享桶不该被日结');
    eq(memAdds.length, 0, '也不该往记忆里写东西');
  });

  await check('反思：目标标题不许被回吐成事实', async () => {
    wire({ providerText: '{"facts":["准备科目二","他在背单词"],"goals":[]}' });
    brain._ctx.goals = { active: () => [{ title: '准备科目二', status: 'ACTIVE' }], list: () => [] };
    await brain._maybeReflect('desktop');
    ok(!memAdds.includes('准备科目二'), `目标标题不该进记忆，实际 ${JSON.stringify(memAdds)}`);
    ok(memAdds.includes('他在背单词'), '正常事实照旧入记忆');
  });

  await check('去重含撤回项：撤回过的同文不会被重新入库', async () => {
    const p = wire({ providerText: '["他喜欢猫"]' });
    brain._mem.list = ({ includeInactive } = {}) => (includeInactive
      ? [{ text: '他喜欢猫', status: 'retracted' }]
      : []);
    await brain._maybeReflect('desktop');
    eq(memAdds.length, 0, '同文已存在（哪怕撤回过），不该再入库');
    eq(p.calls.length, 1, '模型还是问了一次，只是没写');
  });
} finally {
  const failed = results.filter((r) => !r.ok);
  for (const r of failed) console.log(`\n${r.name}\n${r.error}\n`);
  console.log(`\n${results.length - failed.length}/${results.length} 通过`);
  brain._ctx = null;
  brain._provider = null;
  brain._mem = null;
  await rm(tmp, { recursive: true, force: true }).catch(() => {});
  process.exit(failed.length ? 1 : 0);
}
