// 作息/主动行为：18:00 起点 + 0=不限次数
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { makeLife } from '../hub/life.js';

const results = [];
async function check(name, fn) {
  try { await fn(); results.push({ ok: true, name }); }
  catch (err) { results.push({ ok: false, name, error: String(err?.stack ?? err) }); }
}
const ok = (c, w) => { if (!c) throw new Error(w); };

// 用「今天」而不是写死日期：跨过午夜跑回归时，rollover 会把计数清零，
// 硬编码日期会让额度用例假失败（2026-11-29 夜跑全量时踩过）。
const today = (() => {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
})();
const tmp = await mkdtemp(path.join(tmpdir(), 'life-sched-'));
const mk = (config) => makeLife({
  config,
  dataDir: tmp,
  registry: {
    get: () => ({ status: 'online', instance: {} }),
    askBrain: async () => '主动说一句',
  },
  bus: { emitFromHub() {}, subscribe: () => () => {} },
  log: { write() {} },
});

try {
  await check('mode：18:00 之前休息、18:00 整开始活跃、23:30 后休息', async () => {
    const life = mk({ activeFrom: '18:00', activeTo: '23:30' });
    ok(life.mode(new Date(2026, 10, 29, 17, 59).getTime()) === 'quiet', '17:59 应是休息');
    ok(life.mode(new Date(2026, 10, 29, 18, 0).getTime()) === 'active', '18:00 应开始活跃');
    ok(life.mode(new Date(2026, 10, 29, 22, 0).getTime()) === 'active', '22:00 应活跃');
    ok(life.mode(new Date(2026, 10, 29, 23, 31).getTime()) === 'quiet', '23:31 应休息');
    life.stop();
  });

  await check('dailyProactiveCap=0 不再把「0>=0」当成到上限', async () => {
    const life = mk({
      activeFrom: '00:00', activeTo: '23:59', dailyProactiveCap: 0,
      minGapMinutes: 0, idleBeforeProactiveMinutes: 0, pushToQQ: false,
    });
    life.state.date = today;
    life.state.proactiveCount = 999;   // 远超旧的 3 次上限
    life.state.lastProactiveAt = 0;
    life.state.lastChatAt = 0;
    const r = await life.maybeProactive();
    ok(r.ok === true, `不限次数时应放行，实际 ${JSON.stringify(r)}`);
    life.stop();
  });

  await check('dailyProactiveCap>0 时仍按额度闭嘴', async () => {
    const life = mk({
      activeFrom: '00:00', activeTo: '23:59', dailyProactiveCap: 3,
      minGapMinutes: 0, idleBeforeProactiveMinutes: 0, pushToQQ: false,
    });
    life.state.date = today;
    life.state.proactiveCount = 3;
    life.state.lastProactiveAt = 0;
    life.state.lastChatAt = 0;
    const r = await life.maybeProactive();
    ok(r.ok === false && /够多/.test(r.reason ?? ''), `到额度应拒绝，实际 ${JSON.stringify(r)}`);
    life.stop();
  });
} finally {
  const failed = results.filter((r) => !r.ok);
  for (const r of results) console.log(`${r.ok ? '✅' : '❌'} ${r.name}`);
  for (const r of failed) console.log(`\n${r.name}\n${r.error}\n`);
  console.log(`\n${results.length - failed.length}/${results.length} 通过`);
  await rm(tmp, { recursive: true, force: true }).catch(() => {});
  process.exit(failed.length ? 1 : 0);
}
