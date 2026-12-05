// 中枢锁判定契约（2026-12-01）：
//   PID 被 Windows 复用后，旧锁里的 pid 仍然「活着」（比如变成了 conhost.exe），
//   只靠 process.kill(pid,0) 会误判「中枢已在跑」，中枢永远起不来。
//   真中枢必须同时有 runtime.json（pid 吻合）且网关端口能连上。
import { readFileSync } from 'node:fs';
import { isStaleHubLock } from '../hub/index.js';

const results = [];
async function check(name, fn) {
  try { await fn(); results.push({ ok: true, name }); }
  catch (err) { results.push({ ok: false, name, error: String(err?.stack ?? err) }); }
}
function eq(a, b, w) { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${w ?? ''} 期望 ${JSON.stringify(b)}，实际 ${JSON.stringify(a)}`); }
function ok(c, w) { if (!c) throw new Error(w); }

const NOW = 1_800_000_000_000;
const old = { pid: 20848, startedAt: NOW - 5 * 60_000 };
const rt = { pid: 20848, port: 8790 };

try {
  await check('PID 被复用（老锁 + 无 runtime）：判定为残留，允许抢占', async () => {
    eq(isStaleHubLock(old, NOW, null, false), true);
    eq(isStaleHubLock(old, NOW, null, true), true, '连 runtime 都没有，端口通也不算');
  });

  await check('真中枢（pid 吻合 + 端口通）：不抢', async () => {
    eq(isStaleHubLock(old, NOW, rt, true), false);
  });

  await check('runtime 的 pid 与锁不吻合：抢', async () => {
    eq(isStaleHubLock(old, NOW, { pid: 999, port: 8790 }, true), true);
  });

  await check('pid 吻合但端口不通：抢（中枢已死或网关没起来）', async () => {
    eq(isStaleHubLock(old, NOW, rt, false), true);
  });

  await check('刚写下的锁：30 秒宽限期内不抢（防并发双开）', async () => {
    const fresh = { pid: 20848, startedAt: NOW - 3_000 };
    eq(isStaleHubLock(fresh, NOW, rt, true), false);
    eq(isStaleHubLock(fresh, NOW, null, false), false, '就算 runtime 没写也先让一让');
  });

  await check('startedAt 缺失/非法：当作残留', async () => {
    eq(isStaleHubLock({ pid: 1 }, NOW, rt, true), true);
    eq(isStaleHubLock({ pid: 1, startedAt: 'x' }, NOW, rt, true), true);
  });

  await check('源码契约：acquireLock 用 runtime + 端口复核，不再裸判 pid', async () => {
    const src = readFileSync(new URL('../hub/index.js', import.meta.url), 'utf8');
    const fn = src.match(/async function acquireLock\(lockFile, startedAt\) \{[\s\S]*?\n\}/);
    ok(fn, '找不到 acquireLock');
    ok(/isStaleHubLock\(existing, Date\.now\(\), runtime, open\)/.test(fn[0]), '没有用复核判定');
    ok(/readFile\(path\.join\(path\.dirname\(lockFile\), 'runtime\.json'\)/.test(fn[0]), '没读 runtime.json');
    ok(/isAlive\(existing\.pid\)/.test(fn[0]), '仍应保留 pid 快筛');
  });
} finally {
  const failed = results.filter((r) => !r.ok);
  for (const r of results) console.log(`${r.ok ? '✅' : '❌'} ${r.name}`);
  for (const r of failed) console.log(`\n${r.name}\n${r.error}\n`);
  console.log(`\n${results.length - failed.length}/${results.length} 通过`);
  process.exit(failed.length ? 1 : 0);
}
