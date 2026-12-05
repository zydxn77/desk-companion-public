// V2 T1.4 补测（2026-11-14 交叉验证后补）：brain 外壳的生命周期与默认会话
//
// 三条都是 glm-5.3 复核指出的真实路径，用最小桩钉住：
//   1) stop() 之后「等你确认」必须失效（旧 correlationId 不许还能用）；
//   2) stop() 之后在途的一轮要给干净错误，不是 TypeError；
//   3) 渠道没给 session 时归到 `<渠道>:unjudged`，不许和真会话撞表。
import brain from '../hub/adapters/brain/index.js';
import { isConfirmReply, PendingConfirms } from '../hub/core/action/confirm.js';
import { dangerAllowedFor } from '../hub/adapters/brain/index.js';

const results = [];
async function check(name, fn) {
  try { await fn(); results.push({ ok: true, name }); console.log(`✅ ${name}`); }
  catch (err) { results.push({ ok: false, name, error: String(err?.stack ?? err) }); console.log(`❌ ${name}\n   ${err?.message ?? err}`); }
}
const ok = (c, w) => { if (!c) throw new Error(w); };
const eq = (a, b, w) => { if (a !== b) throw new Error(`${w ?? ''} 期望 ${JSON.stringify(b)}，实际 ${JSON.stringify(a)}`); };

// 让 reply() 能跑到 _ask 的最小环境：不落盘、不发指标、不真调模型
function wire({ collect = null } = {}) {
  const seen = [];
  brain._ctx = {
    config: { model: 'm', timeoutMs: 1000, historyLimit: 6, reflectEnabled: false },
    log: () => {},
    emit: () => {},
    tools: () => [],
  };
  brain._sessions = new Map();
  brain._turns = new Map();
  brain._mem = { promptBlock: () => '', count: () => 0, saveRecall: async () => {}, list: () => [], add: async () => {} };
  brain._personaFor = () => '人格';
  brain._push = () => {};
  brain._save = async () => {};
  brain._orchestrator = {
    async run(args) { seen.push(args); if (collect) await collect(args); return { text: '好。', usage: { totalTokens: 0 } }; },
  };
  return seen;
}

try {
  await check('stop() 会撤掉还挂着的确认，并清空暂存（下次重建时带 onOverwrite）', async () => {
    const cancelled = [];
    brain._ctx = { config: {}, log: () => {}, emit: () => {}, cancelTool: (cid) => { cancelled.push(cid); } };
    brain._pendingTool = new PendingConfirms();
    brain._pendingTool.hold('desktop', { tool: 'rm', args: ['x'], cid: 'old-cid' });
    await brain.stop();
    eq(cancelled.join(','), 'old-cid', '应撤掉旧 cid');
    eq(brain._pendingTool, null, '应清空成 null（重建时才会带上取消回调）');
  });

  await check('stop() 之后在途的一轮：干净报「已停止」，不是 TypeError', async () => {
    wire();
    brain._orchestrator = null;   // 模拟 stop() 已把它置空，而这一轮还在跑
    let err = null;
    try { await brain.reply('还在吗', { channel: 'desktop', session: 'desktop' }); } catch (e) { err = e; }
    ok(err, '应抛错');
    ok(!(err instanceof TypeError), `不该是 TypeError，实际 ${err.name}: ${err.message}`);
    ok(/已停止/.test(err.message), `应说明已停止，实际「${err.message}」`);
  });

  await check('渠道没给 session：归到 qq:unjudged，不和真会话撞表', async () => {
    const seen = wire();
    await brain.reply('判不出是私聊还是群的', { channel: 'qq' });
    eq(seen.length, 1);
    eq(seen[0].session, 'qq:unjudged');
    eq(seen[0].channel, 'qq');
  });

  await check('给了 session 就原样用，不覆盖', async () => {
    const seen = wire();
    await brain.reply('群里 @ 的一句', { channel: 'qq', session: 'qq:group:123456789' });
    eq(seen[0].session, 'qq:group:123456789');
  });

  await check('桌面渠道默认 session 仍是 desktop', async () => {
    const seen = wire();
    await brain.reply('在吗', { channel: 'desktop' });
    eq(seen[0].session, 'desktop');
  });

  await check('unjudged 会话不做反思（否则私聊与群会被压成同一条事实）', async () => {    wire();
    brain._ctx.config.reflectEnabled = true;
    brain._ctx.config.reflectEvery = 1;
    let called = false;
    brain._turns.set('qq:unjudged', 0);
    brain._mem = { promptBlock: () => '', count: () => 0, saveRecall: async () => {}, list: () => [], add: async () => {} };
    brain._sessions = new Map([['qq:unjudged', [{ role: 'user', text: '私聊的话' }, { role: 'assistant', text: '嗯。' }]]]);
    brain._provider = { id: 'fake', async complete() { called = true; return { text: '["不该被叫"]' }; } };
    await brain._maybeReflect('qq:unjudged');
    ok(!called, 'unjudged 会话不该调用模型做反思');
  });

  // 2026-11-14 交叉验证 #1（最重）：确认判定不能只看开头，否则「好像不行」会触发危险动作
  await check('确认判定：整句才算确认，「好像不行 / 可以吗 / 算了」一律不算', async () => {
    for (const yes of ['确认', '确认执行', '好', '好的', '可以', '执行吧', '行', '确认。']) {
      ok(isConfirmReply(yes), `「${yes}」应算确认`);
    }
    for (const no of ['好像不行', '可以吗你再想想', '不要', '算了', '先别', '不行', '等等再说', '', '确认一下']) {
      ok(!isConfirmReply(no), `「${no}」不该算确认`);
    }
  });

  await check('pending 存在时，用户否决不会触发 confirmTool', async () => {
    const seen = wire();
    let confirmed = 0;
    brain._ctx.confirmTool = async () => { confirmed += 1; return { state: 'done', result: { stdout: 'x' } }; };
    brain._pendingTool = new PendingConfirms();
    brain._pendingTool.hold('desktop', { tool: 'rm', args: ['x'], cid: 'old-cid' });
    await brain.reply('好像不行', { channel: 'desktop', session: 'desktop' });
    eq(confirmed, 0, '否决不该执行');
    ok(brain._pendingTool.has('desktop'), 'pending 应保留（人还没确认）');
    eq(seen.length, 1, '「好像不行」应作为普通一句去问模型');
  });

  await check('pending 存在时说「确认」才执行', async () => {
    wire();
    let confirmed = 0;
    brain._ctx.confirmTool = async () => { confirmed += 1; return { state: 'done', result: { stdout: 'x' } }; };
    brain._pendingTool = new PendingConfirms();
    brain._pendingTool.hold('desktop', { tool: 'rm', args: ['x'], cid: 'old-cid' });
    await brain.reply('确认', { channel: 'desktop', session: 'desktop' });
    eq(confirmed, 1, '应确认一次');
    ok(!brain._pendingTool.has('desktop'), '确认后 pending 应被清掉');
  });

  await check('危险动作的会话资格：白名单（黑名单漏过裸 qq 与 proactive）', async () => {
    ok(dangerAllowedFor('desktop'), 'desktop 应允许');
    ok(dangerAllowedFor('qq:private:12345678901'), 'QQ 私聊应允许');
    for (const s of ['qq', 'proactive', 'qq:group:123456789', 'qq:unjudged', '', null, 'desktop:1', 'qq:private:']) {
      ok(!dangerAllowedFor(s), `「${s}」不该允许`);
    }
  });

  await check('判不出会话（qq:unjudged）时危险动作不排确认', async () => {
    wire();
    const tools = [{ id: 'rm', label: '危险示例', danger: true }];
    brain._ctx.tools = () => tools;
    const out = await brain._handleToolDirective('要删吗？\n[[run:rm|x]]', brain._ctx, 'qq:unjudged');
    // T2.4 起这个内部函数回 { text, replay }；这里只要文字
    const text = out?.text ?? out;
    ok(/判不出是跟谁说的/.test(text), `应说明不排确认，实际「${text}」`);
    ok(!brain._pendingTool?.has('qq:unjudged'), '不该留下 pending');
  });

  await check('群聊里危险动作也不排确认（群成员一句「好」不能放行别人发起的动作）', async () => {
    wire();
    const tools = [{ id: 'rm', label: '危险示例', danger: true }];
    brain._ctx.tools = () => tools;
    const out2 = await brain._handleToolDirective('要删吗？\n[[run:rm|x]]', brain._ctx, 'qq:group:123456789');
    const text = out2?.text ?? out2;
    ok(/判不出是跟谁说的/.test(text), `群聊应拒绝排确认，实际「${text}」`);
    ok(!brain._pendingTool?.has('qq:group:123456789'), '群里不该留下 pending');
  });
} finally {
  const failed = results.filter((r) => !r.ok);
  for (const r of failed) console.log(`\n${r.name}\n${r.error}\n`);
  console.log(`\n${results.length - failed.length}/${results.length} 通过`);
  brain._ctx = null;
  brain._orchestrator = null;
  brain._provider = null;
  brain._mem = null;
  process.exit(failed.length ? 1 : 0);
}
