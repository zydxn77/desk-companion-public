// Gate 1 补测：单实例 —— 第二个壳连上来必须被拒（close 1008）
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import WebSocket from 'ws';
import { createHub } from '../hub/index.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
async function check(name, fn) {
  try {
    await fn();
    results.push({ ok: true, name });
    console.log(`✅ ${name}`);
  } catch (err) {
    results.push({ ok: false, name, error: String(err?.stack ?? err) });
    console.log(`❌ ${name}\n   ${err?.message ?? err}`);
  }
}
const ok = (c, w) => { if (!c) throw new Error(w); };

const tmpRoot = await mkdtemp(path.join(tmpdir(), 'dual-'));
let hub = null;
const open = (token = hub.token) =>
  new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${hub.port}`, { headers: { 'x-hub-token': token } });
    const events = [];
    ws.on('open', () => resolve({ ws, events }));
    ws.on('message', (r) => events.push({ t: 'msg', m: JSON.parse(r) }));
    ws.on('close', (code, reason) => events.push({ t: 'close', code, reason: String(reason) }));
    ws.on('error', (e) => events.push({ t: 'error', m: String(e?.message ?? e) }));
    setTimeout(() => reject(new Error('连接超时')), 5000);
  });

try {
  hub = await createHub({
    dataDir: path.join(tmpRoot, 'data'),
    adaptersDir: path.resolve('hub/adapters'),
    port: 0,
    token: 'dual-token',
    skipLock: true,
    exitOnShutdown: false,
    config: { adapters: { brain: { enabled: true, config: { driver: 'mock', storageDir: path.join(tmpRoot, 'brain') } } } },
  });

  await check('第一个壳能连上并收到快照', async () => {
    const a = await open();
    a.ws.send(JSON.stringify({ t: 'hello', want: 'snapshot', seqMap: {} }));
    await sleep(400);
    ok(a.events.some((e) => e.t === 'msg' && e.m.t === 'snapshot'), '第一个壳应收到 snapshot');
    globalThis.__first = a;
  });

  await check('第二个壳被拒（close 1008），且第一个不受影响', async () => {
    const b = await open();
    b.ws.send(JSON.stringify({ t: 'hello', want: 'snapshot', seqMap: {} }));
    for (let i = 0; i < 30 && !b.events.some((e) => e.t === 'close'); i++) await sleep(100);
    const closed = b.events.find((e) => e.t === 'close');
    ok(closed, `第二个壳应被关闭，事件：${JSON.stringify(b.events)}`);
    ok(closed.code === 1008, `关闭码应为 1008，实际 ${closed.code}`);
    // 第一个壳仍然可用：发一条控制消息还能拿到 ack
    const a = globalThis.__first;
    a.ws.send(JSON.stringify({ t: 'memory:list', rid: 'still-alive' }));
    for (let i = 0; i < 20 && !a.events.some((e) => e.t === 'msg' && e.m.rid === 'still-alive'); i++) await sleep(100);
    ok(a.events.some((e) => e.t === 'msg' && e.m.t === 'ack' && e.m.rid === 'still-alive'), '第一个壳应仍能收到 ack');
  });

  await check('错的 token 连不上（1011 或直接关闭）', async () => {
    const c = await open('wrong-token').catch((e) => ({ error: String(e.message) }));
    if (c.error) return; // 连不上也算通过
    c.ws.send(JSON.stringify({ t: 'hello', want: 'snapshot', seqMap: {} }));
    for (let i = 0; i < 20 && !c.events.some((e) => e.t === 'close'); i++) await sleep(100);
    ok(c.events.some((e) => e.t === 'close'), '错 token 应被断开');
  });
} finally {
  try { globalThis.__first?.ws?.close(); } catch { /* 忽略 */ }
  try { await hub?.shutdown?.('test'); } catch { /* 忽略 */ }
  await rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
}

const failed = results.filter((r) => !r.ok);
if (failed.length) {
  console.log(`\n${results.length - failed.length}/${results.length} 通过`);
  process.exit(1);
}
console.log(`\n${results.length}/${results.length} 通过`);
process.exit(0);
