// Gate 1：控制消息 rid/ack、bye 握手
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import WebSocket from 'ws';
import { createHub } from '../hub/index.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
async function check(name, fn) {
  try { await fn(); results.push({ ok: true, name }); }
  catch (err) { results.push({ ok: false, name, error: String(err?.stack ?? err) }); }
}
const ok = (c, w) => { if (!c) throw new Error(w); };

const tmpRoot = await mkdtemp(path.join(tmpdir(), 'gate1-'));
let hub = null;
let ws = null;
const msgs = [];

try {
  hub = await createHub({
    dataDir: path.join(tmpRoot, 'data'),
    adaptersDir: path.resolve('hub/adapters'),
    port: 0,
    token: 't',
    skipLock: true,
    exitOnShutdown: false,
    config: { adapters: { brain: { enabled: true, config: { driver: 'mock', storageDir: path.join(tmpRoot, 'brain') } } } },
  });
  ws = new WebSocket(`ws://127.0.0.1:${hub.port}`, { headers: { 'x-hub-token': hub.token } });
  await new Promise((res, rej) => { ws.on('open', res); ws.on('error', rej); });
  ws.on('message', (r) => msgs.push(JSON.parse(r)));
  ws.send(JSON.stringify({ t: 'hello', want: 'snapshot', seqMap: {} }));
  await sleep(500);

  const send = (o) => ws.send(JSON.stringify(o));

  await check('控制消息带 rid → 收到同 rid 的 ack', async () => {
    send({ t: 'memory:list', rid: 'r-list' });
    for (let i = 0; i < 20 && !msgs.some((m) => m.t === 'ack' && m.rid === 'r-list'); i++) await sleep(100);
    const ack = msgs.find((m) => m.t === 'ack' && m.rid === 'r-list');
    ok(ack, '应收到 ack');
    ok(ack.ok === true, 'ack 应标 ok');
  });

  await check('未知 t 也会先 ack（rid 语义统一）', async () => {
    send({ t: 'nope', rid: 'r-bad' });
    for (let i = 0; i < 20 && !msgs.some((m) => m.t === 'ack' && m.rid === 'r-bad'); i++) await sleep(100);
    ok(msgs.some((m) => m.t === 'ack' && m.rid === 'r-bad'), '未知也有 ack');
  });

  await check('bye → ack + 触发中枢退出流程', async () => {
    let byed = false;
    hub.gateway.onBye = () => { byed = true; };
    send({ t: 'bye', rid: 'r-bye' });
    for (let i = 0; i < 20 && !byed; i++) await sleep(100);
    ok(msgs.some((m) => m.t === 'ack' && m.rid === 'r-bye'), 'bye 应有 ack');
    ok(byed, '中枢应执行退出流程');
  });
} finally {
  const failed = results.filter((r) => !r.ok);
  for (const r of results) console.log(`${r.ok ? '✅' : '❌'} ${r.name}`);
  for (const r of failed) console.log(`\n${r.name}\n${r.error}\n`);
  console.log(`\n${results.length - failed.length}/${results.length} 通过`);
  try { ws?.close(); } catch {}
  try { await hub?.shutdown(0, 'test'); } catch {}
  await rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
  process.exit(failed.length ? 1 : 0);
}
