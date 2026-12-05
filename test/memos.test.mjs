// 提醒事项（2026-11-20）：一条分三种 —— 待办 / 定时 / 条件
import { parseDue, MemoStore } from '../hub/memos.js';
import { createHub } from '../hub/index.js';
import { mkdtemp, rm, mkdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

const results = [];
async function check(name, fn) {
  try { await fn(); results.push({ ok: true, name }); }
  catch (err) { results.push({ ok: false, name, error: String(err?.message ?? err) }); }
}
const ok = (c, w) => { if (!c) throw new Error(w ?? '应成立'); };
const eq = (a, b, w) => { if (a !== b) throw new Error(`${w ?? ''} 期望 ${JSON.stringify(b)}，实际 ${JSON.stringify(a)}`); };

const dir = await mkdtemp(path.join(tmpdir(), 'memos-'));
try {
  await check('不带时间 = 待办', async () => {
    const r = parseDue('交话费');
    eq(r.kind, 'todo');
    eq(r.text, '交话费');
    eq(r.dueAt, null);
  });

  await check('带 @每天21:30 = 定时（每天）', async () => {
    const r = parseDue('交话费 @每天21:30');
    eq(r.kind, 'time');
    eq(r.text, '交话费');
    eq(r.repeat, 'daily');
    eq(r.hhmm, '21:30');
    ok(r.dueAt > 0, '应算出时间点');
  });

  await check('带 @21:30 = 定时（一次）', async () => {
    const r = parseDue('买电池 @21:30');
    eq(r.kind, 'time');
    eq(r.repeat, null);
    eq(r.hhmm, '21:30');
  });

  await check('#条件 完整写法', async () => {
    const r = parseDue('看沪深300 #条件 沪深300 price <= 2500');
    eq(r.kind, 'cond');
    eq(r.text, '看沪深300');
    eq(r.cond.query, '沪深300');
    eq(r.cond.field, 'price');
    eq(r.cond.op, '<=');
    eq(r.cond.value, 2500);
  });

  await check('#条件 简写（默认 price、跌到）', async () => {
    const r = parseDue('盯沪深300 #条件 沪深300 2500');
    eq(r.kind, 'cond');
    eq(r.cond.field, 'price');
    eq(r.cond.op, '<=');
    eq(r.cond.value, 2500);
  });

  await check('#条件 涨跌幅写法', async () => {
    const r = parseDue('沪指跌 #条件 上证指数 changePct <= -1');
    eq(r.kind, 'cond');
    eq(r.cond.field, 'changePct');
    eq(r.cond.value, -1);
  });

  await check('存进去以后 kind/cond 还在，划过不留', async () => {
    const store = new MemoStore(path.join(dir, 'memos.json'));
    await store.load();
    store.add('看沪深300 #条件 沪深300 price <= 2500');
    store.add('交话费 @每天21:30');
    store.add('随手记一句');
    const list = store.list();
    eq(list.length, 3);
    eq(list[0].kind, 'cond');
    ok(list[0].cond && list[0].cond.query === '沪深300', '条件要存下来');
    eq(list[1].kind, 'time');
    eq(list[2].kind, 'todo');
  });

  await check('改文字会改类型', async () => {
    const store = new MemoStore(path.join(dir, 'm2.json'));
    await store.load();
    store.add('随手记一句');
    const id = store.list()[0].id;
    store.update(id, '改成定时的 @每天09:00');
    const it = store.list()[0];
    eq(it.kind, 'time');
    eq(it.text, '改成定时的');
    store.update(id, '看沪深300 #条件 沪深300 price >= 4000');
    eq(store.list()[0].kind, 'cond');
    eq(store.list()[0].cond.op, '>=');
  });
  await check('一次性提醒响过即删：dueNow 返回项带 autoRemoved，列表与文件都清掉', async () => {
    const file = path.join(dir, 'once.json');
    const store = new MemoStore(file);
    await store.load();
    store.add('买电池 @21:30');
    const id = store.list()[0].id;
    const due = store.dueNow(new Date('2026-12-05T21:31:00+08:00'));
    eq(due.length, 1, '到点应报一条');
    ok(due[0].autoRemoved, '回执要带 autoRemoved 让中枢推新列表');
    eq(due[0].id, id);
    eq(store.list().length, 0, '响过就删，列表里不该留');
    await store.flush();
    const raw = JSON.parse(await readFile(file, 'utf8'));
    eq(raw.items.length, 0, '文件里也该清掉');
    // 再扫一次不该重复报（已经删了）
    eq(store.dueNow(new Date('2026-12-05T21:32:00+08:00')).length, 0, '删了就不该再响');
  });

  await check('每天重复的提醒响过不删，只标当天 firedDay', async () => {
    const store = new MemoStore(path.join(dir, 'daily.json'));
    await store.load();
    store.add('交话费 @每天21:30');
    const t1 = new Date('2026-12-05T21:31:00+08:00');
    const first = store.dueNow(t1);
    eq(first.length, 1);
    ok(!first[0].autoRemoved, '重复的不能标自动删除');
    eq(store.list().length, 1, '每天重复的必须留着');
    eq(store.list()[0].firedDay, '2026-12-05', '标当天已响');
    eq(store.dueNow(t1).length, 0, '同一天不重复响');
    // 第二天同一时刻又响
    const t2 = new Date('2026-12-06T21:31:00+08:00');
    eq(store.dueNow(t2).length, 1, '第二天应再响');
    eq(store.list().length, 1);
  });

  await check('待办与未到点的一次性提醒都不动', async () => {
    const store = new MemoStore(path.join(dir, 'todo.json'));
    await store.load();
    store.add('随手记一句');
    store.add('买电池 @21:30');
    const due = store.dueNow(new Date('2026-12-05T20:00:00+08:00'));
    eq(due.length, 0, '没到点不该响');
    eq(store.list().length, 2, '没到点不该删');
  });

  await check('历史遗留 fired 的一次性项加载时清掉，重复的保留', async () => {
    const file = path.join(dir, 'legacy.json');
    await writeFile(file, JSON.stringify({ v: 1, items: [
      { id: 'old', text: '抢东西', kind: 'time', done: false, ts: 1, dueAt: 2, hhmm: '23:58', fired: true },
      { id: 'daily', text: '每天喝水', kind: 'time', done: false, ts: 2, dueAt: 3, hhmm: '09:00', repeat: 'daily', fired: true },
      { id: 'todo', text: '交话费', kind: 'todo', done: false, ts: 3 },
    ] }), 'utf8');
    const store = new MemoStore(file);
    await store.load();
    const ids = store.list().map((m) => m.id);
    ok(!ids.includes('old'), '已响过的一次性遗留该清掉');
    ok(ids.includes('daily') && ids.includes('todo'), '重复的与待办该留着');
    await store.flush();
  });

  await check('中枢：响过即删后把新列表广播给壳', async () => {
    const src = await readFile(new URL('../hub/index.js', import.meta.url), 'utf8');
    ok(/if \(m\.autoRemoved\) dropped = true;/.test(src), '闹钟要认 autoRemoved 回执');
    ok(/if \(dropped\) gateway\.broadcastControl\(\{ t: 'memos', items: memos\.list\(\) \}\)/.test(src), '删完要推新列表给提醒页');
  });

  await check('中枢起来后，条件型提醒会进盯盘清单', async () => {
    const data = path.join(dir, 'hubdata');
    await mkdir(data, { recursive: true });
    await writeFile(path.join(data, 'memos.json'), JSON.stringify({
      items: [{ id: 'm1', text: '看沪深300', kind: 'cond', done: false, ts: 1, cond: { query: '沪深300', field: 'price', op: '<=', value: 2500 } }],
    }), 'utf8');
    const hub = await createHub({
      dataDir: data,
      adaptersDir: path.resolve('hub/adapters'),
      port: 0, token: 't', skipLock: true, exitOnShutdown: false,
      config: { adapters: {} },
    });
    try {
      await new Promise((r) => setTimeout(r, 400));
      const hit = hub.watcher.items.find((x) => x.id === 'memo:m1');
      ok(hit, '条件型便笺应同步进盯盘');
      eq(hit.value, 2500, '阈值应一致');
      eq(hit.op, '<=', '比较符应一致');
      eq(hit.query, '沪深300', '标的应一致');
    } finally {
      await hub.shutdown?.().catch(() => {});
    }
  });

} finally {
  const failed = results.filter((r) => !r.ok);
  for (const r of results) console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${r.name}${r.error ? '  ' + r.error : ''}`);
  console.log(`\n${results.length - failed.length}/${results.length} 通过`);
  await new Promise((r) => setTimeout(r, 300));   // 等后台落盘收尾，别在 rename 中途删目录
  await rm(dir, { recursive: true, force: true });
  process.exit(failed.length ? 1 : 0);
}
