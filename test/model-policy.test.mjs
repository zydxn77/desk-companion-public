// B5 模型层预算与降级测试：按用途分预算 / 日额度 / 同一估算口径 / 降级只吃 transient
import { createModelPolicy, PURPOSES, DEFAULT_MODEL_LIMITS, DEFAULT_DAILY_CAPS } from '../hub/model/policy.js';
import { estimateTokens } from '../hub/core/context/token-estimator.js';

const results = [];
async function check(name, fn) {
  try { await fn(); results.push({ ok: true, name }); }
  catch (err) { results.push({ ok: false, name, error: String(err?.stack ?? err) }); }
}
const ok = (c, w) => { if (!c) throw new Error(w); };
const eq = (a, b, w) => { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${w ?? ''} 期望 ${JSON.stringify(b)}，实际 ${JSON.stringify(a)}`); };

try {
  await check('四档用途各有自己的输出上限与超时', async () => {
    const p = createModelPolicy({});
    eq(PURPOSES, ['chat', 'reflection', 'evolution', 'summary']);
    for (const x of PURPOSES) {
      const lim = p.limitsFor(x);
      ok(lim.maxOutputTokens > 0 && lim.timeoutMs > 0, `${x} 要有上限与超时`);
    }
    ok(p.limitsFor('reflection').maxOutputTokens < p.limitsFor('chat').maxOutputTokens, '反思的输出上限应更小');
    // 配置覆盖
    const p2 = createModelPolicy({ limits: { chat: { maxOutputTokens: 4096, timeoutMs: 120000 } } });
    eq(p2.limitsFor('chat'), { maxOutputTokens: 4096, timeoutMs: 120000 });
    eq(p2.limitsFor('evolution'), DEFAULT_MODEL_LIMITS.evolution, '没覆盖的那档回初值');
  });

  await check('token 估算与 B3 同一模块同一口径', async () => {
    const p = createModelPolicy({});
    for (const s of ['', '你好', 'hello world', '一'.repeat(50), 'mixed 中文 and english']) {
      eq(p.estimateInput(s), estimateTokens(s), `「${s.slice(0, 8)}」的估算要一致`);
    }
  });

  await check('日额度：按用途分开计；用完就拦，0 视为不限；跨天重置', async () => {
    let clock = Date.parse('2026-11-15T10:00:00Z');
    const p = createModelPolicy({ dailyCaps: { chat: 100, reflection: 50, evolution: 0 }, now: () => clock });
    eq(p.canUse('chat').ok, true);
    p.record('chat', 90);
    eq(p.canUse('chat').ok, true, '还没到上限');
    p.record('chat', 20);
    eq(p.canUse('chat').ok, false, '超过上限应拦');
    eq(p.canUse('reflection').ok, true, '别用 chat 的额度拦 reflection');
    p.record('reflection', 999);
    eq(p.canUse('reflection').ok, false, 'reflection 自己的额度也要拦');
    eq(p.canUse('evolution').ok, true, '额度 0 = 不限');
    eq(p.stats().usage.chat, 110);
    clock += 86_400_000;   // 跨一天
    eq(p.stats().usage.chat, 0, '跨天要清零');
    eq(DEFAULT_DAILY_CAPS.evolution > 0, true, '初值有演化额度（别让人误以为默认不限）');
  });

  await check('降级：只吃 transient，auth/aborted 照原样抛给上层', async () => {
    const p = createModelPolicy({});
    for (const kind of ['timeout', 'network', 'rate_limit', 'model_unavailable']) {
      const d = p.degradeFor({ kind });
      ok(d?.text && d.text.length > 5, `${kind} 应给保守回话`);
      ok(!/https?:|error|token/.test(d.text), `${kind} 的降级文案不许泄露内部信息`);
    }
    for (const kind of ['auth', 'aborted', 'bad_response', '']) {
      eq(p.degradeFor({ kind }), null, `${kind} 不该被降级吃掉`);
    }
    eq(p.isTransient({ kind: 'timeout' }), true);
    eq(p.isTransient({ kind: 'auth' }), false);
  });
} finally {
  const failed = results.filter((r) => !r.ok);
  for (const r of results) console.log(`${r.ok ? '✅' : '❌'} ${r.name}`);
  for (const r of failed) console.log(`\n${r.name}\n${r.error}\n`);
  console.log(`\n${results.length - failed.length}/${results.length} 通过`);
  process.exit(failed.length ? 1 : 0);
}
