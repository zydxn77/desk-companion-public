// X13：账户级今日消耗（余额基线）—— 纯函数
import { emptyAcct, updateAccount } from '../hub/core/cost/index.js';

const results = [];
async function check(name, fn) {
  try { await fn(); results.push({ ok: true, name }); }
  catch (err) { results.push({ ok: false, name, error: String(err?.stack ?? err) }); }
}
const ok = (c, w) => { if (!c) throw new Error(w); };
const eq = (a, b, w) => { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${w ?? ''} 期望 ${JSON.stringify(b)}，实际 ${JSON.stringify(a)}`); };

try {
  await check('第一天：基线 = 当前余额，消耗 0', async () => {
    const r = updateAccount(null, { day: '2026-11-18', total: 9.99 });
    eq(r.acct.start, 9.99);
    eq(r.spent, 0);
  });

  await check('同一日：花掉多少就是多少', async () => {
    let acct = { day: '2026-11-18', start: 9.99, now: 9.99 };
    const r = updateAccount(acct, { day: '2026-11-18', total: 9.57 });
    eq(r.spent, 0.42);
  });

  await check('换日：基线重置为当天第一次看到的余额', async () => {
    const prev = { day: '2026-11-17', start: 9.99, now: 9.57 };
    const r = updateAccount(prev, { day: '2026-11-18', total: 9.57 });
    eq(r.acct.day, '2026-11-18');
    eq(r.spent, 0);
  });

  await check('充值：余额涨了，不算负消耗，基线抬到当前', async () => {
    const prev = { day: '2026-11-18', start: 9.99, now: 9.57 };
    const r = updateAccount(prev, { day: '2026-11-18', total: 19.57 });
    eq(r.spent, 0);
    const r2 = updateAccount(r.acct, { day: '2026-11-18', total: 19.30 });
    eq(r2.spent, 0.27);
  });

  await check('坏输入：没有 total 时不炸、消耗 0', async () => {
    const r = updateAccount(emptyAcct(), { day: '2026-11-18' });
    eq(r.spent, 0);
  });
} finally {
  const failed = results.filter((r) => !r.ok);
  for (const r of results) console.log(`${r.ok ? '✅' : '❌'} ${r.name}`);
  for (const r of failed) console.log(`\n${r.name}\n${r.error}\n`);
  console.log(`\n${results.length - failed.length}/${results.length} 通过`);
  process.exit(failed.length ? 1 : 0);
}
