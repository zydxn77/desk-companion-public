// 盯盘（2026-11-20）：条件到了才念；冷却、交易时段、状态落盘
import { createWatcher, isTradingHours } from '../hub/core/watch/index.js';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

const results = [];
async function check(name, fn) {
  try { await fn(); results.push({ ok: true, name }); }
  catch (err) { results.push({ ok: false, name, error: String(err?.message ?? err) }); }
}
const ok = (c, w) => { if (!c) throw new Error(w ?? '应成立'); };

const dir = await mkdtemp(path.join(tmpdir(), 'watch-'));
try {
  const item = { id: 'hs300', name: '沪深300', query: '沪深300', field: 'changePct', op: '<=', value: -1, cooldownMin: 60, say: '{name} 现价 {price}，跌 {changePct}%' };

  await check('条件没到：不念', async () => {
    const said = [];
    const w = createWatcher({ items: [item], fetchQuote: async () => ({ name: '沪深300', price: 4000, changePct: -0.3 }), speak: (t) => said.push(t), hoursCheck: () => true });
    const r = await w.tick();
    ok(r.length === 0 && said.length === 0, '不该触发');
  });

  await check('条件到了：念一次，带真实数字', async () => {
    const said = [];
    const w = createWatcher({ items: [item], fetchQuote: async () => ({ name: '沪深300', price: 3950.12, changePct: -1.24 }), speak: (t) => said.push(t), hoursCheck: () => true, statePath: '' });
    const r = await w.tick();
    ok(r.length === 1, '应触发一次');
    ok(said[0].includes('3950.12') && said[0].includes('-1.24'), `文案应带数字：${said[0]}`);
  });

  await check('冷却期内不重复念', async () => {
    const said = [];
    const w = createWatcher({ items: [item], fetchQuote: async () => ({ name: '沪深300', price: 3950, changePct: -1.24 }), speak: (t) => said.push(t), hoursCheck: () => true, statePath: '' });
    const t0 = Date.UTC(2026, 10, 20, 2, 0, 0);
    await w.tick(t0);
    await w.tick(t0 + 10 * 60_000);       // 10 分钟后，还在冷却
    ok(said.length === 1, `应只念一次，实际 ${said.length}`);
    await w.tick(t0 + 61 * 60_000);       // 过冷却
    ok(said.length === 2, `过冷却应再念，实际 ${said.length}`);
  });

  await check('非交易时段不查', async () => {
    const said = [];
    let called = 0;
    const w = createWatcher({ items: [item], fetchQuote: async () => { called += 1; return { changePct: -2 }; }, speak: (t) => said.push(t), statePath: '' });
    await w.tick(Date.UTC(2026, 10, 20, 13, 0, 0));   // 北京时间 21:00
    ok(called === 0, '非交易时段不该去取数');
    ok(said.length === 0, '不该念');
  });

  await check('取数失败不炸，也不念', async () => {
    const said = [];
    const logs = [];
    const w = createWatcher({ items: [item], fetchQuote: async () => { throw new Error('网断了'); }, speak: (t) => said.push(t), hoursCheck: () => true, log: (l, m) => logs.push(m), statePath: '' });
    const r = await w.tick();
    ok(r.length === 0 && said.length === 0, '不该触发');
    ok(logs.some((m) => m.includes('网断了')), '要记一条日志');
  });

  await check('状态落盘：重启后还记得刚念过', async () => {
    const statePath = path.join(dir, 'state.json');
    const saidA = [];
    const w1 = createWatcher({ items: [item], fetchQuote: async () => ({ changePct: -1.5 }), speak: (t) => saidA.push(t), hoursCheck: () => true, statePath });
    const t0 = Date.UTC(2026, 10, 20, 2, 0, 0);
    await w1.tick(t0);
    ok(saidA.length === 1, '第一次应念');

    const saidB = [];
    const w2 = createWatcher({ items: [item], fetchQuote: async () => ({ changePct: -1.5 }), speak: (t) => saidB.push(t), hoursCheck: () => true, statePath });
    await w2.load();
    await w2.tick(t0 + 5 * 60_000);
    ok(saidB.length === 0, '重启后冷却期内不该再念');
  });

  await check('运行时加一条：能加、能落盘、能删', async () => {
    let persisted = null;
    const w = createWatcher({ items: [], fetchQuote: async () => ({}), speak: () => {}, hoursCheck: () => true, persist: async (items) => { persisted = items; } });
    const it = await w.add({ query: '沪深300', field: 'price', op: '>=', value: 2500, say: '到 2500 了' });
    ok(it.id && it.query === '沪深300' && it.value === 2500, '字段应齐全');
    ok(persisted && persisted.length === 1, '加完要落盘');
    await w.remove(it.id);
    ok(persisted.length === 0, '删完也要落盘');
  });

  await check('加一条：参数不对要拒绝', async () => {
    const w = createWatcher({ items: [], fetchQuote: async () => ({}), speak: () => {}, persist: async () => {} });
    const bad = async (spec, hint) => {
      let msg = '';
      try { await w.add(spec); } catch (e) { msg = String(e.message); }
      ok(msg.includes(hint), `应报「${hint}」，实际「${msg}」`);
    };
    await bad({ query: '', value: 1 }, '标的');
    await bad({ query: '沪深300', op: '==', value: 1 }, '比较符');
    await bad({ query: '沪深300', value: 'x' }, '一个数');
    await bad({ query: '沪深300', field: 'pe', value: 1 }, 'price');
  });

  await check('新能力进了清单与契约', async () => {
    const { CAPABILITIES } = await import('../hub/capabilities.js');
    const { contractFor } = await import('../hub/core/action/contract.js');
    for (const id of ['watch_add', 'watch_list']) {
      ok(CAPABILITIES.some((c) => c.id === id), `能力清单缺 ${id}`);
      ok(contractFor(id), `契约缺 ${id}`);
    }
  });
  await check('交易时段判定', async () => {
    const at = (h, m) => new Date(2026, 10, 20, h, m, 0);   // 2026-11-20 是周五
    ok(isTradingHours(at(9, 29)) === false, '9:29 不该算');
    ok(isTradingHours(at(9, 30)) === true, '9:30 应算');
    ok(isTradingHours(at(12, 0)) === false, '午休不该算');
    ok(isTradingHours(at(13, 0)) === true, '13:00 应算');
    ok(isTradingHours(at(15, 30)) === false, '15:30 不该算');
    ok(isTradingHours(new Date(2026, 10, 21, 10, 0, 0)) === false, '周六不该算');
  });
} finally {
  const failed = results.filter((r) => !r.ok);
  for (const r of results) console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${r.name}${r.error ? '  ' + r.error : ''}`);
  console.log(`\n${results.length - failed.length}/${results.length} 通过`);
  await rm(dir, { recursive: true, force: true });
  process.exit(failed.length ? 1 : 0);
}
