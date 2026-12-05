// 盯盘（2026-11-20）：盘中每隔几分钟查一次，条件触发才出声
//
// 和便笺闹钟不一样：便笺是「到点说一句话」，这里是「行情到了某个数才说」。
// 数据从 MCP 来（fetchQuote 由中枢注入），所以这个模块自己不碰网络、不碰股市接口，方便测。
//
// 三条规矩（都是踩过的坑）：
//   1. 只在交易时段查，收盘/周末不吵；
//   2. 触发一次后冷却（默认 60 分钟），不然一秒一条；
//   3. 状态落盘，重启不会把「刚提醒过」忘掉又立刻响。

import { readFile, writeFile, mkdir } from 'node:fs/promises';
import path from 'node:path';

const OPS = {
  '>=': (a, b) => a >= b,
  '<=': (a, b) => a <= b,
  '>': (a, b) => a > b,
  '<': (a, b) => a < b,
};

// A 股交易时段：周一到周五 9:30–11:30、13:00–15:00
export function isTradingHours(d = new Date()) {
  const wd = d.getDay();
  if (wd === 0 || wd === 6) return false;
  const m = d.getHours() * 60 + d.getMinutes();
  return (m >= 9 * 60 + 30 && m <= 11 * 60 + 30) || (m >= 13 * 60 && m <= 15 * 60);
}

export function createWatcher({
  items = [],
  fetchQuote,
  speak,
  log = () => {},
  statePath = '',
  persist = async () => {},
  tickMs = 180_000,
  now = () => Date.now(),
  hoursCheck = isTradingHours,
} = {}) {
  const state = new Map();   // id -> 上次触发的 ms
  let timer = null;

  async function load() {
    if (!statePath) return;
    try {
      const raw = JSON.parse(await readFile(statePath, 'utf8'));
      for (const [k, v] of Object.entries(raw ?? {})) state.set(k, Number(v) || 0);
    } catch { /* 第一次没有文件 */ }
  }

  async function save() {
    if (!statePath) return;
    try {
      await mkdir(path.dirname(statePath), { recursive: true });
      await writeFile(statePath, JSON.stringify(Object.fromEntries(state), null, 2), 'utf8');
    } catch { /* 存不下来不影响这次提醒 */ }
  }

  const render = (tpl, data) => String(tpl ?? '').replace(/\{(\w+)\}/g, (_, k) => (data[k] ?? ''));

  async function checkItem(item, when) {
    if (!item || item.enabled === false) return null;
    if (!item.id || !item.query) return null;
    const op = OPS[item.op ?? '<='];
    if (!op) return null;
    if (item.hoursOnly !== false && !hoursCheck(new Date(when))) return null;

    let data;
    try {
      data = await fetchQuote(item.query);
    } catch (err) {
      log('warn', `盯盘取数失败（${item.name ?? item.id}）：${String(err?.message ?? err)}`);
      return null;
    }
    if (!data) return null;

    const field = item.field ?? 'changePct';
    const actual = Number(data[field]);
    if (!Number.isFinite(actual)) return null;
    if (!op(actual, Number(item.value))) return null;

    const last = state.get(item.id) ?? 0;
    if (when - last < Number(item.cooldownMin ?? 60) * 60_000) return null;

    state.set(item.id, when);
    await save();
    const text = render(item.say ?? '{name} 触发了：{value}', { ...data, name: item.name ?? item.query, field, value: actual });
    return { id: item.id, text, data: { ...data, [field]: actual } };
  }

  async function tick(when = now()) {
    const fired = [];
    for (const item of items) {
      const hit = await checkItem(item, when);
      if (!hit) continue;
      fired.push(hit);
      try { speak?.(hit.text); } catch (err) { log('warn', `盯盘念不出来：${String(err?.message ?? err)}`); }
      log('info', `盯盘触发：${hit.text}`);
    }
    return fired;
  }

  function start() {
    if (timer) return;
    timer = setInterval(() => { tick().catch(() => {}); }, tickMs);
    if (typeof timer.unref === 'function') timer.unref();
  }

  function stop() {
    if (!timer) return;
    clearInterval(timer);
    timer = null;
  }

  // —— 运行时新增（她说「沪深300 到 2500 点提醒我」时走这里） ——
  function normalize(input = {}) {
    const item = {
      id: String(input.id ?? `w-${Date.now().toString(36)}`),
      name: String(input.name ?? input.query ?? '').trim(),
      query: String(input.query ?? input.name ?? '').trim(),
      field: String(input.field ?? 'changePct'),
      op: String(input.op ?? '<='),
      value: Number(input.value),
      cooldownMin: Number(input.cooldownMin ?? 60),
      hoursOnly: input.hoursOnly !== false,
      say: String(input.say ?? ''),
      enabled: input.enabled !== false,
    };
    if (!item.query) throw new Error('缺标的（比如 沪深300）');
    if (!OPS[item.op]) throw new Error(`比较符只认 >= <= > <，收到 ${item.op}`);
    if (!Number.isFinite(item.value)) throw new Error('缺一个数（比如 2500）');
    if (!['price', 'changePct', 'volume'].includes(item.field)) throw new Error(`字段只认 price / changePct / volume，收到 ${item.field}`);
    if (!item.say) item.say = `{name} 到了 {${item.field}}，现价 {price}`;
    return item;
  }

  async function add(input) {
    const item = normalize(input);
    items.push(item);
    await persist(items);
    return item;
  }

  async function remove(id) {
    const i = items.findIndex((x) => x.id === id);
    if (i < 0) return false;
    items.splice(i, 1);
    await persist(items);
    return true;
  }

  function list() {
    return items.map((x) => ({ ...x, lastFiredAt: state.get(x.id) ?? 0 }));
  }

  return { load, tick, start, stop, state, items, add, remove, list };
}

export default createWatcher;
