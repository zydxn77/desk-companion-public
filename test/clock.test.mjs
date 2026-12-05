// X12：内部时钟（连续，不随重启归零）
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { makeClock } from '../hub/core/clock/index.js';

const results = [];
async function check(name, fn) {
  try { await fn(); results.push({ ok: true, name }); }
  catch (err) { results.push({ ok: false, name, error: String(err?.stack ?? err) }); }
}
const ok = (c, w) => { if (!c) throw new Error(w); };
const eq = (a, b, w) => { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${w ?? ''} 期望 ${JSON.stringify(b)}，实际 ${JSON.stringify(a)}`); };

const H = 3600_000;
const DAY = 24 * H;
const tmp = await mkdtemp(path.join(tmpdir(), 'clock-'));

try {
  await check('认识天数：种子用最早时间；没有种子就从今天算', async () => {
    let t = 1_700_000_000_000;
    const c = makeClock({ dataDir: path.join(tmp, 'a'), now: () => t, firstSeenAt: t - 8 * DAY });
    await c.load();
    eq(c.days(), 9);
    t += DAY;
    eq(c.days(), 10);
    const c2 = makeClock({ dataDir: path.join(tmp, 'b'), now: () => t });
    await c2.load();
    eq(c2.days(), 1);
  });

  await check('跨重启累计：flush 后新实例读得回；停机时间不算「醒着」', async () => {
    let t = 1_700_000_000_000;
    const dir = path.join(tmp, 'c');
    const c = makeClock({ dataDir: dir, now: () => t });
    await c.load();
    t += 2 * H;
    eq(c.sessionMs(), 2 * H);
    await c.flush();
    eq(c.totalMs(), 2 * H);
    // 停机 5 小时后再起：累计还是 2 小时，本次从 0 开始
    t += 5 * H;
    const c2 = makeClock({ dataDir: dir, now: () => t });
    await c2.load();
    eq(c2.totalMs(), 2 * H, '停机不该算在岗');
    eq(c2.sessionMs(), 0);
    t += 1 * H;
    eq(c2.totalMs(), 3 * H, '本次 +1h 后累计 3h');
  });

  await check('摘要可读，且带「认识第 N 天 / 这次 / 累计」', async () => {
    let t = 1_700_000_000_000;
    const c = makeClock({ dataDir: path.join(tmp, 'd'), now: () => t, firstSeenAt: t - 3 * DAY });
    await c.load();
    t += 90 * 60_000;
    const s = c.summary();
    ok(s.includes('认识第 4 天'), s);
    ok(s.includes('这次醒着'), s);
    ok(s.includes('累计'), s);
  });

  await check('写不进去也不抛（目录不可写时静默）', async () => {
    const c = makeClock({ dataDir: path.join(tmp, 'nope', 'deep', 'x'), now: () => 1 });
    await c.load();
    await c.flush();
    ok(true);
  });
} finally {
  await rm(tmp, { recursive: true, force: true }).catch(() => {});
  const failed = results.filter((r) => !r.ok);
  for (const r of results) console.log(`${r.ok ? '✅' : '❌'} ${r.name}`);
  for (const r of failed) console.log(`\n${r.name}\n${r.error}\n`);
  console.log(`\n${results.length - failed.length}/${results.length} 通过`);
  process.exit(failed.length ? 1 : 0);
}
