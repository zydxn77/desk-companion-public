// 日期块：必须带当前时分，否则群里问「现在几点」她只能答「只有日期」
import { buildDateBlock, dateLine } from '../hub/core/date/index.js';

const results = [];
async function check(name, fn) {
  try { await fn(); results.push({ ok: true, name }); }
  catch (err) { results.push({ ok: false, name, error: String(err?.stack ?? err) }); }
}
const ok = (c, w) => { if (!c) throw new Error(w); };

try {
  // 固定一个本地时间：2026-11-29 22:07（周日）
  const t = new Date(2026, 10, 29, 22, 7).getTime();

  await check('日期块带当前时分（补上「只有日期」的缺口）', async () => {
    const block = buildDateBlock({ now: () => t });
    ok(/现在 22:07/.test(block), `应给出当前时分：${block}`);
    ok(/本机时间/.test(block), '应标注是本机时间，免得被当成权威 UTC');
  });

  await check('时分补零、跨零点到 00:0x 不出 24:xx', async () => {
    const midnight = new Date(2026, 10, 30, 0, 5).getTime();
    const block = buildDateBlock({ now: () => midnight });
    ok(/现在 00:05/.test(block), `零点后应是 00:05：${block}`);
    ok(!/24:/.test(block), '不该出现 24 点');
  });

  await check('日期/星期/农历仍在', async () => {
    const block = buildDateBlock({ now: () => t });
    ok(/2026-11-29/.test(block), '今天日期还在');
    ok(/周日/.test(block), '星期还在');
    ok(/明天 2026-11-30/.test(block), '明天还在');
    ok(/dateLine 单列仍不含时分/.test('') || !/22:07/.test(dateLine(new Date(t))), 'dateLine 本身保持只有日期');
  });

  await check('时间源异常时安全降级为空串', async () => {
    const block = buildDateBlock({ now: () => { throw new Error('clock broken'); } });
    ok(block === '', `异常应返回空串，实际：${block}`);
  });
} finally {
  for (const r of results) console.log(`${r.ok ? '✅' : '❌'} ${r.name}${r.ok ? '' : '\n   ' + r.error}`);
  const failed = results.filter((r) => !r.ok).length;
  console.log(`\n${results.length - failed}/${results.length} 通过`);
  if (failed) process.exitCode = 1;
}
