// B6 能力契约测试：13 个工具的形状 / 非法参数在契约层被拒 / 超时收口 / 旧调用不破
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { CAPABILITIES } from '../hub/capabilities.js';
import {
  CONTRACTS, contractFor, listContracts, missingContracts, validateArgs,
  withTimeout, runWithContract, DEFAULT_TIMEOUT_MS, NETWORK_TIMEOUT_MS,
} from '../hub/core/action/contract.js';
import { executeIntent } from '../hub/core/action/executor.js';

const results = [];
async function check(name, fn) {
  try { await fn(); results.push({ ok: true, name }); }
  catch (err) { results.push({ ok: false, name, error: String(err?.stack ?? err) }); }
}
const ok = (c, w) => { if (!c) throw new Error(w); };
const eq = (a, b, w) => { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${w ?? ''} 期望 ${JSON.stringify(b)}，实际 ${JSON.stringify(a)}`); };

try {
  await check('每个能力都有契约，且形状齐全（输入/输出/超时/成本/幂等）', async () => {
    eq(missingContracts(), [], '有能力的 id 没写契约');
    // 动态注册的工具（不在 CAPABILITIES，走 registry.addTools）也要契约：
    // 没有契约 → 原生 function calling 下 schema 是空对象 → 模型只能输出空参数（send_qq 曾因此一直发不出去）
    ok(contractFor('send_qq'), 'send_qq 是动态工具，必须补契约才能在原生通道下收到参数');
    ok(contractFor('qq_voice'), 'qq_voice 是动态工具，必须补契约');
    for (const c of listContracts()) {
      ok(c.input && c.input.type === 'object', `${c.id} 缺 input`);
      ok(c.output && c.output.type === 'object', `${c.id} 缺 output`);
      ok(Number.isFinite(c.timeoutMs) && c.timeoutMs > 0, `${c.id} 超时不对`);
      ok(['free', 'local', 'network', 'model'].includes(c.cost), `${c.id} 成本级别不对`);
      ok(c.idempotency === 'correlationId+payloadHash', `${c.id} 幂等键口径要沿用 T2.1`);
    }
    // 超时初值：网络/危险 30s，其余 10s（§14.4）
    eq(contractFor('web_search').timeoutMs, NETWORK_TIMEOUT_MS, '联网搜索 30s');
    eq(contractFor('goal_list').timeoutMs, DEFAULT_TIMEOUT_MS, '只读目标 10s');
  });

  await check('合法参数：位置参数按契约映射成命名参数', async () => {
    const a = validateArgs('goal_add', ['看完 V2 计划', '顺便写切口记录']);
    ok(a.ok, `应通过：${a.error?.message}`);
    eq(a.params.title, '看完 V2 计划');
    eq(a.params.detail, '顺便写切口记录');
    const b = validateArgs('goal_progress', ['g1', '0.4', '今天推了一格']);
    ok(b.ok, '进度 0.4 应通过');
    eq(b.params.progress, 0.4);
    const c = validateArgs('goal_list', []);
    ok(c.ok, '无参数工具空数组应通过');
  });

  await check('非法参数：缺必填 / 超长 / 不是数字 / 少于下限，全在契约层拒', async () => {
    const bad = [
      ['memory_add', [], '缺正文'],
      ['memory_add', ['x'.repeat(501)], '超长'],
      ['goal_progress', ['g1', 'abc'], '不是数字'],
      ['goal_progress', ['g1', '-1'], '少于下限'],
      ['memory_correct', ['only-id'], '缺新正文'],
      ['desktop_focus', [''], '空必填'],
    ];
    for (const [id, args, why] of bad) {
      const v = validateArgs(id, args);
      ok(!v.ok, `${why} 应被拒`);
      ok(v.error?.code === 'BAD_ARGS', `${why} 错误码应是 BAD_ARGS，实际 ${v.error?.code}`);
    }
  });

  await check('exec 白名单工具不在契约范围：旧 [[run:echo|…]] 不受影响', async () => {
    eq(contractFor('echo'), null, 'echo 不该有契约');
    eq(validateArgs('echo', ['随便什么参数']).ok, true, '没契约的工具直接放行');
    eq(validateArgs('rm', ['x', 'y', 'z']).ok, true, '多余位置参数也不拦（由 exec 自己的 argPattern 管）');
  });

  await check('契约层挡在签发之前：非法参数连审计行都不产生', async () => {
    let executed = 0;
    const boom = async () => { executed += 1; return { ok: true }; };
    let code = '';
    try {
      await executeIntent({
        intent: { kind: 'tool', toolId: 'memory_add', args: ['x'.repeat(600)], raw: '' },
        source: 'brain',
        tools: [{ id: 'memory_add', label: '记一件事', danger: false }],
        execTool: boom,
      });
    } catch (err) { code = err.code; }
    eq(code, 'BAD_ARGS', '应抛 BAD_ARGS');
    eq(executed, 0, '不合法的请求不许被签发/执行');
  });

  await check('超时：到期抛 TIMEOUT，不悬挂；快的不受影响', async () => {
    const slow = new Promise((r) => setTimeout(() => r('late'), 200));
    let code = '';
    try { await withTimeout(slow, 40, '测试工具'); } catch (err) { code = err.code; }
    eq(code, 'TIMEOUT', '超时应带 TIMEOUT');
    const quick = await withTimeout(Promise.resolve('ok'), 500);
    eq(quick, 'ok', '没超时要正常返回');
    // 按契约取超时（自检口可以缩短）
    let code2 = '';
    try { await runWithContract('web_search', new Promise((r) => setTimeout(r, 200)), { timeoutMs: 30 }); } catch (err) { code2 = err.code; }
    eq(code2, 'TIMEOUT', 'runWithContract 也要按超时收口');
  });
} finally {
  const failed = results.filter((r) => !r.ok);
  for (const r of results) console.log(`${r.ok ? '✅' : '❌'} ${r.name}`);
  for (const r of failed) console.log(`\n${r.name}\n${r.error}\n`);
  console.log(`\n${results.length - failed.length}/${results.length} 通过`);
  process.exit(failed.length ? 1 : 0);
}
