// V2 T2.2 契约测试：IntentExecutor（意图 → 请求 → 执行这条唯一的路）
//
// 验三件事：白名单外不许执行、请求身份必须带着走、过期的不许执行（且账上有记）。
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createHub } from '../hub/index.js';
import { executeIntent } from '../hub/core/action/executor.js';
import { createIntent } from '../hub/core/action/intent.js';

const results = [];
async function check(name, fn) {
  try { await fn(); results.push({ ok: true, name }); console.log(`✅ ${name}`); }
  catch (err) { results.push({ ok: false, name, error: String(err?.stack ?? err) }); console.log(`❌ ${name}\n   ${err?.message ?? err}`); }
}
const ok = (c, w) => { if (!c) throw new Error(w); };
const eq = (a, b, w) => { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${w ?? ''} 期望 ${JSON.stringify(b)}，实际 ${JSON.stringify(a)}`); };
const throws = async (fn, code, w) => {
  try { await fn(); } catch (err) { if (code) eq(err?.code, code, `${w} 错误码`); return err; }
  throw new Error(`${w ?? ''} 应该抛错但没抛`);
};

const tools = [{ id: 'echo', label: '回声' }, { id: 'rm', label: '危险示例', danger: true }];

try {
  await check('白名单外：抛 UNKNOWN_TOOL，且一次执行都不发生', async () => {
    let called = 0;
    await throws(() => executeIntent({
      intent: createIntent({ toolId: 'nope' }),
      source: 'brain',
      tools,
      execTool: async () => { called += 1; },
    }), 'UNKNOWN_TOOL', '未知工具');
    eq(called, 0, '不该调用 execTool');
  });

  await check('正常：execTool 只调一次，且带上请求身份（requestId / idempotencyKey / intentKey / expiresAt）', async () => {
    const calls = [];
    const out = await executeIntent({
      intent: createIntent({ toolId: 'echo', args: ['甲'] }),
      source: 'brain',
      tools,
      execTool: async (toolId, args, meta) => { calls.push({ toolId, args, meta }); return { state: 'done', result: { stdout: '甲' } }; },
      ttlMs: 5000,
    });
    eq(calls.length, 1);
    eq(calls[0].toolId, 'echo');
    eq(calls[0].args, ['甲']);
    eq(calls[0].meta.intentKey, 'tool:echo|甲');
    ok(/^[0-9a-f-]{36}$/.test(calls[0].meta.requestId), `requestId 应是 uuid，实际 ${calls[0].meta.requestId}`);
    ok(calls[0].meta.expiresAt > 0, '应把 expiresAt 交给执行层');
    eq(out.result.state, 'done');
    eq(out.tool.id, 'echo');
  });

  await check('过期：签发在 2 分钟前、ttl 60 秒 → REQUEST_EXPIRED，且不执行', async () => {
    let called = 0;
    const now = Date.now() - 120_000;
    await throws(() => executeIntent({
      intent: createIntent({ toolId: 'echo' }),
      source: 'brain',
      tools,
      now,
      at: Date.now(),
      ttlMs: 60_000,
      execTool: async () => { called += 1; },
    }), 'REQUEST_EXPIRED', '过期请求');
    eq(called, 0, '过期的不该执行');
  });

  await check('executor 没给 execTool：直接 BAD_REQUEST（不许静默跳过）', async () => {
    await throws(() => executeIntent({ intent: createIntent({ toolId: 'echo' }), source: 'brain', tools }), 'BAD_REQUEST');
  });

  await check('疑似判不出会话（allowDanger:false）：危险工具连确认都不排', async () => {
    let called = 0;
    await throws(() => executeIntent({
      intent: createIntent({ toolId: 'rm' }),
      source: 'brain',
      tools,
      allowDanger: false,
      execTool: async () => { called += 1; },
    }), 'DANGER_NOT_ALLOWED', '危险动作');
    eq(called, 0, '不该调用 execTool（确认都不排）');
  });

  await check('allowDanger 默认 true：普通危险工具照常排确认', async () => {
    let called = 0;
    await executeIntent({
      intent: createIntent({ toolId: 'rm' }),
      source: 'brain',
      tools,
      execTool: async () => { called += 1; return { needConfirm: true, correlationId: 'c1' }; },
    });
    eq(called, 1);
  });

  // —— 执行层自己的过期闸（防止将来有人绕过 executor 直接调 execTool 用过期请求）——
  const tmpRoot = await mkdtemp(path.join(tmpdir(), 'action-exec-'));
  let hub = null;
  try {
    hub = await createHub({
      dataDir: path.join(tmpRoot, 'data'),
      adaptersDir: path.resolve('hub/adapters'),
      port: 0, token: 't', skipLock: true, exitOnShutdown: false,
      config: { adapters: { exec: { enabled: true, config: { tools: [{ id: 'echo', label: '回声', cmd: 'cmd.exe', args: ['/c', 'echo', 'hi'], allowAnyArgs: true }] } } } },
    });
    await new Promise((r) => setTimeout(r, 400));

    await check('执行层：带过期 expiresAt 的请求被拒，并在审计里留一条 denied（含请求身份）', async () => {
      const err = await throws(() => hub.actions.execTool('echo', [], 'brain', { requestId: 'r-1', idempotencyKey: 'tool:echo', intentKey: 'tool:echo', expiresAt: Date.now() - 1000 }), 'REQUEST_EXPIRED', '过期请求');
      ok(/过期/.test(err.message), err.message);
      const raw = await readFile(path.join(tmpRoot, 'data', 'actions.jsonl'), 'utf8').catch(() => '');
      const rows = raw.trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
      const denied = rows.filter((r) => r.state === 'denied');
      const hit = denied.find((r) => /过期/.test(String(r.error ?? '')));
      ok(hit, `审计里应有「过期」的 denied，实际 ${JSON.stringify(denied)}`);
      eq(hit.requestId, 'r-1', '被拒的请求要能追回 requestId');
      eq(hit.intentKey, 'tool:echo', '被拒的请求要能追回 intentKey');
    });

    await check('执行层：没过期的请求照常执行（闸门不误伤）', async () => {
      const r = await hub.actions.execTool('echo', [], 'brain', { requestId: 'r-2', expiresAt: Date.now() + 60_000 });
      eq(r.state, 'done');
    });

    await check('确认来源：壳不能替对话发起的危险动作背书，对话侧可以', async () => {
      const r = await hub.actions.request({
        id: 'exec.run', target: 'exec', payload: { tool: 'echo', args: [] },
        correlationId: 'by-1', origin: 'brain', danger: true,
      });
      eq(r.state, 'confirming');
      const wrong = hub.actions.confirm('by-1', 'shell');
      eq(wrong.ok, false, '壳的确认应被拒');
      ok(/来源不符/.test(String(wrong.reason ?? '')), `理由应说明来源不符，实际 ${wrong.reason}`);
      const terminal = hub.actions.waitTerminal('by-1', 3000);
      const right = hub.actions.confirm('by-1', 'brain');
      eq(right.ok, true, '对话侧确认应被接受');
      eq((await terminal).state, 'done');
    });
    await check('确认期间过期：confirm 被拒，终态 cancelled（不许过期后还执行）', async () => {
      const dangerHub = hub;
      // 直接用一个危险动作：exec 里没有危险工具，改用 mock 动作不方便，所以造一个极短 TTL 的请求
      const r = await dangerHub.actions.request({
        id: 'exec.run', target: 'exec', payload: { tool: 'echo', args: [] },
        correlationId: 'exp-1', origin: 'brain', danger: true,
        requestMeta: { requestId: 'r-3', expiresAt: Date.now() + 150 },
      });
      eq(r.state, 'confirming', '危险动作应先 confirming');
      await new Promise((res) => setTimeout(res, 220));
      // 坑：waitTerminal 必须先挂再触发终态（先 confirm 再 wait 会永远等不到）
      const terminal = dangerHub.actions.waitTerminal('exp-1', 2000);
      const c = dangerHub.actions.confirm('exp-1');
      eq(c.ok, false, '过期后确认必须被拒');
      ok(/过期/.test(String(c.reason ?? '')), `理由应说明过期，实际 ${c.reason}`);
      const t = await terminal;
      eq(t.state, 'cancelled', `终态应是 cancelled，实际 ${t.state}`);
    });
  } finally {
    try { await hub?.shutdown(0, 'test'); } catch {}
    await rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
  }
} finally {
  const failed = results.filter((r) => !r.ok);
  for (const r of failed) console.log(`\n${r.name}\n${r.error}\n`);
  console.log(`\n${results.length - failed.length}/${results.length} 通过`);
  process.exit(failed.length ? 1 : 0);
}
