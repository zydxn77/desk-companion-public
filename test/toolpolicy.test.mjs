// Gate 2 补测：参数级授权「有参数的工具必须声明 argPattern」
//
// 现状（代码事实）：exec 适配器在 start() 时检查 —— 工具参数里出现 {argN} 占位符，
// 却没有 argPattern、也没显式 allowAnyArgs，这个工具**直接禁用**（fail-closed）。
// 本测把三种情况都摆出来，防以后有人把这条检查删了。
import execAdapter from '../hub/adapters/exec/index.js';

const results = [];
async function check(name, fn) {
  try {
    await fn();
    results.push({ ok: true, name });
    console.log(`✅ ${name}`);
  } catch (err) {
    results.push({ ok: false, name, error: String(err?.stack ?? err) });
    console.log(`❌ ${name}\n   ${err?.message ?? err}`);
  }
}
const ok = (c, w) => { if (!c) throw new Error(w); };

function makeCtx(config) {
  const logs = [];
  return {
    logs,
    config,
    log: (level, msg) => logs.push({ level, msg }),
    emit: () => {},
    ask: async () => ({ text: '' }),
  };
}

await check('有 {argN} 占位符但没 argPattern → 该工具被禁用', async () => {
  const ctx = makeCtx({
    tools: [
      { id: 'bad.one', label: '没模式', args: ['echo', '{arg1}'] },
      { id: 'good.one', label: '有模式', args: ['echo', '{arg1}'], argPattern: '^[a-z]{1,8}$' },
    ],
  });
  await execAdapter.start(ctx);
  const ids = execAdapter.listTools().map((t) => t.id);
  ok(!ids.includes('bad.one'), `bad.one 应被禁用，实际：${JSON.stringify(ids)}`);
  ok(ids.includes('good.one'), `good.one 应保留，实际：${JSON.stringify(ids)}`);
  ok(ctx.logs.some((l) => l.level === 'warn' && l.msg.includes('bad.one')), '应有 warn 日志点名被禁用的工具');
});

await check('显式 allowAnyArgs 的工具保留（这是唯一豁免口）', async () => {
  const ctx = makeCtx({ tools: [{ id: 'free.one', args: ['cmd', '{arg1}'], allowAnyArgs: true }] });
  await execAdapter.start(ctx);
  ok(execAdapter.listTools().some((t) => t.id === 'free.one'), 'allowAnyArgs 的工具应保留');
});

await check('不带占位符的工具不需要 argPattern', async () => {
  const ctx = makeCtx({ tools: [{ id: 'fixed.one', args: ['echo', 'hello'] }] });
  await execAdapter.start(ctx);
  ok(execAdapter.listTools().some((t) => t.id === 'fixed.one'), '固定参数工具应保留');
});

await check('参数不匹配 argPattern → 执行被拒（不落命令）', async () => {
  const ctx = makeCtx({ tools: [{ id: 'echo.one', args: ['echo', '{arg1}'], argPattern: '^[a-z]{1,8}$' }] });
  await execAdapter.start(ctx);
  const r = await execAdapter.onAction(
    { id: 'exec.run', payload: { tool: 'echo.one', args: ['hello world; rm -rf /'] } },
    ctx,
  ).then(() => ({ ok: true })).catch((e) => ({ ok: false, error: String(e.message) }));
  ok(r.ok === false, '越界参数应被拒');
  ok(/参数|模式|pattern/i.test(r.error), `拒绝理由应提到参数/模式，实际：${r.error}`);
});

const failed = results.filter((r) => !r.ok);
if (failed.length) {
  console.log(`\n${results.length - failed.length}/${results.length} 通过`);
  process.exit(1);
}
console.log(`\n${results.length}/${results.length} 通过`);
process.exit(0);
