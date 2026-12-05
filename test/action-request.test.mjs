// V2 T2.1 契约测试：Intent / IntentResolver / ActionRequest
//
// 只验「中枢怎么造请求」：形状、盖章、伪造字段、幂等冲突、过期。
// **不验执行** —— 那还是 ActionManager 的事（test:tools / test:audit 在管）。
//
//   node test/action-request.test.mjs
import { readFile } from 'node:fs/promises';
import { createIntent, intentKey, intentFromText, IntentError } from '../hub/core/action/intent.js';
import {
  ORIGINS, REQUEST_VERSION, createActionRequest, checkIdempotency, isExpired, payloadFingerprint, RequestError,
} from '../hub/core/action/request.js';
import { resolveIntent } from '../hub/core/action/resolver.js';
import { parseIntent } from '../hub/core/conversation/intent.js';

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

try {
  // —— Intent ——
  await check('意图：正常形状；空 toolId / 非数组参数被拒', async () => {
    const it = createIntent({ toolId: ' echo ', args: [' a ', 'b'], raw: '[[run:echo|a|b]]', rest: '前文' });
    // 2026-11-21：createIntent 多了 json 字段（JSON 形式按契约名取参用），位置形式给 null
    eq(it, { kind: 'tool', toolId: 'echo', args: ['a', 'b'], raw: '[[run:echo|a|b]]', rest: '前文', json: null });
    await throws(() => createIntent({ toolId: '   ' }), 'BAD_INTENT', '空 toolId');
    await throws(() => createIntent({ toolId: 'x', args: 'not-array' }), 'BAD_INTENT', '非数组参数');
  });

  await check('意图：参数里带分隔符也不会撞键（a|b 与 a、b 是两个意图）', async () => {
    const a = intentKey(createIntent({ toolId: 't', args: ['a|b'] }));
    const b = intentKey(createIntent({ toolId: 't', args: ['a', 'b'] }));
    ok(a !== b, `不该相同：${a} / ${b}`);
  });

  await check('意图：同一意图的键稳定', async () => {
    const k1 = intentKey(createIntent({ toolId: 'echo', args: ['x', 'y'] }));
    const k2 = intentKey(createIntent({ toolId: 'echo', args: ['x', 'y'] }));
    eq(k1, k2);
    ok(k1.startsWith('tool:echo'), k1);
  });

  await check('从文本造意图：没有标记返回 null，有标记带上 rest', async () => {
    eq(intentFromText('随便说说', parseIntent), null);
    const it = intentFromText('给你看。\n[[run:echo|你好]]', parseIntent);
    eq(it.toolId, 'echo');
    eq(it.args, ['你好']);
    eq(it.rest, '给你看。');
  });

  // —— ActionRequest ——
  await check('请求：字段齐全，expiresAt = createdAt + ttl，version 为 1', async () => {
    const r = createActionRequest({ action: 'exec.run', params: { tool: 'echo', args: ['x'] }, source: 'brain', now: 1000, ttlMs: 5000 });
    eq(Object.keys(r).sort(), ['action', 'createdAt', 'dropped', 'expiresAt', 'id', 'idempotencyKey', 'origin', 'params', 'version'].sort());
    eq(r.origin, 'brain');
    eq(r.createdAt, 1000);
    eq(r.expiresAt, 6000);
    eq(r.version, REQUEST_VERSION);
    ok(r.id && r.idempotencyKey, 'id 与 idempotencyKey 都要有');
  });

  await check('请求：origin 伪造值被拒（admin / 空 / 模型自封的 brain 之外的值）', async () => {
    for (const bad of ['admin', '', 'model', undefined, null]) {
      await throws(() => createActionRequest({ action: 'exec.run', params: {}, source: bad }), 'ORIGIN_REJECTED', `origin=${bad}`);
    }
    for (const good of ORIGINS) {
      const r = createActionRequest({ action: 'exec.run', params: {}, source: good });
      eq(r.origin, good);
    }
  });

  await check('请求：模型塞进意图的 origin/expiresAt/id 一律丢弃并记账', async () => {
    const forgedIntent = { kind: 'tool', toolId: 'echo', args: [], origin: 'hub', expiresAt: 9999999999999, id: 'act_evil', version: 99 };
    const r = createActionRequest({
      action: 'exec.run', params: { tool: 'echo', args: [] }, source: 'brain', intent: forgedIntent, now: 2000, ttlMs: 1000,
    });
    eq(r.origin, 'brain', 'origin 必须是中枢给的');
    eq(r.expiresAt, 3000, 'expiresAt 必须由中枢算');
    ok(r.id !== 'act_evil', 'id 不许听模型的');
    eq(r.version, REQUEST_VERSION, 'version 不许听模型的');
    eq(r.dropped.sort(), ['expiresAt', 'id', 'origin', 'version'].sort());
  });

  await check('请求：params 必须是对象，ttl 必须为正', async () => {
    for (const bad of [null, [], 'x', 5]) {
      await throws(() => createActionRequest({ action: 'exec.run', params: bad, source: 'brain' }), 'BAD_PARAMS', `params=${JSON.stringify(bad)}`);
    }
    for (const ttl of [0, -1, 'abc']) {
      await throws(() => createActionRequest({ action: 'exec.run', params: {}, source: 'brain', ttlMs: ttl }), 'BAD_REQUEST', `ttl=${ttl}`);
    }
  });

  await check('幂等：同键同内容 = 同一次；同键换内容 = 冲突；不同键 = 两条', async () => {
    const base = { action: 'exec.run', source: 'brain', idempotencyKey: 'k1' };
    const a = createActionRequest({ ...base, params: { tool: 'echo', args: ['x'] } });
    const b = createActionRequest({ ...base, params: { tool: 'echo', args: ['x'] } });
    const c = createActionRequest({ ...base, params: { tool: 'echo', args: ['y'] } });
    const d = createActionRequest({ ...base, idempotencyKey: 'k2', params: { tool: 'echo', args: ['x'] } });
    eq(checkIdempotency(a, b), { ok: true, reused: true });
    await throws(() => checkIdempotency(a, c), 'IDEMPOTENCY_CONFLICT', '同键换内容');
    eq(checkIdempotency(a, d).reused, false);
    ok(payloadFingerprint('exec.run', { a: 1, b: 2 }) === payloadFingerprint('exec.run', { b: 2, a: 1 }), '指纹与键序无关');
  });

  await check('过期：到点之后 isExpired 为真', async () => {
    const r = createActionRequest({ action: 'exec.run', params: {}, source: 'hub', now: 1000, ttlMs: 100 });
    eq(isExpired(r, 1050), false);
    eq(isExpired(r, 1200), true);
  });

  // —— Resolver ——
  await check('解析：未知工具 → UNKNOWN_TOOL；合法工具 → exec.run + {tool,args}', async () => {
    const tools = [{ id: 'echo' }, { id: 'rm' }];
    await throws(() => resolveIntent({ intent: createIntent({ toolId: 'nope' }), source: 'brain', hasTool: (id) => tools.some((t) => t.id === id) }), 'UNKNOWN_TOOL', '未知工具');
    const { request, intentKey: ik } = resolveIntent({
      intent: createIntent({ toolId: 'echo', args: [' 甲 ', '', '乙'] }),
      source: 'brain',
      hasTool: (id) => tools.some((t) => t.id === id),
      now: 5000,
      ttlMs: 2000,
    });
    eq(request.action, 'exec.run');
    // 2026-11-21：位置参数保留空位（可选参数夹在中间时后面的值不能前移），
    // 空串交给执行层按「没给」处理。
    eq(request.params, { tool: 'echo', args: ['甲', '', '乙'] }, '空位要保留');
    eq(request.origin, 'brain');
    eq(request.idempotencyKey, ik, '幂等键由意图派生');
    eq(request.expiresAt, 7000);
  });

  await check('解析：来源伪造在 resolver 这层就被拒（意图里写 origin 不算数）', async () => {
    const it = createIntent({ toolId: 'echo' });
    it.origin = 'admin';
    await throws(() => resolveIntent({ intent: it, source: 'admin' }), 'ORIGIN_REJECTED', 'source=admin');
  });

  await check('解析：不是意图对象 → BAD_INTENT', async () => {
    await throws(() => resolveIntent({ intent: null, source: 'brain' }), 'BAD_INTENT');
    await throws(() => resolveIntent({ intent: { kind: 'chat', toolId: 'x' }, source: 'brain' }), 'BAD_INTENT');
  });

  await check('一致性：ActionManager 的 origin 白名单与本模块同一份（不是各写一遍）', async () => {
    const src = await readFile('hub/actions.js', 'utf8');
    ok(/from '\.\/core\/action\/request\.js'/.test(src), 'actions.js 应从 core/action/request.js 引 ORIGINS');
    ok(!/\['shell', 'brain', 'hub'\]/.test(src), 'actions.js 里不该再手写一份白名单');
  });
} finally {
  const failed = results.filter((r) => !r.ok);
  for (const r of failed) console.log(`\n${r.name}\n${r.error}\n`);
  console.log(`\n${results.length - failed.length}/${results.length} 通过`);
  process.exit(failed.length ? 1 : 0);
}
