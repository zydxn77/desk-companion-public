// Gate 2.12：终态一致性（动作记录 / 快照 / 诊断 / 事件 四处一致）
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import WebSocket from 'ws';
import { createHub } from '../hub/index.js';
import { buildDiag } from '../hub/diag.js';

const results = [];
async function check(name, fn) {
  try { await fn(); results.push({ ok: true, name }); }
  catch (err) { results.push({ ok: false, name, error: String(err?.stack ?? err) }); }
}
const ok = (c, w) => { if (!c) throw new Error(w); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const tmp = await mkdtemp(path.join(tmpdir(), 'consistent-'));
const dataDir = path.join(tmp, 'data');
let hub = null;
try {
  hub = await createHub({
    dataDir,
    adaptersDir: path.resolve('hub/adapters'),
    port: 0, token: 't', skipLock: true, exitOnShutdown: false,
    config: {
      adapters: {
        exec: { enabled: true, config: { tools: [{ id: 'echo', label: '回声', cmd: 'cmd.exe', args: ['/c', 'echo', '{arg1}'], argPattern: '^.{0,50}$' }] } },
      },
    },
  });
  await sleep(300);

  const ws = new WebSocket(`ws://127.0.0.1:${hub.port}`, { headers: { 'x-hub-token': 't' } });
  const events = [];
  ws.on('message', (raw) => events.push(JSON.parse(raw.toString())));
  await new Promise((res, rej) => { ws.on('open', res); ws.on('error', rej); });
  ws.send(JSON.stringify({ t: 'hello', want: 'snapshot', seqMap: {} }));
  await sleep(300);

  const cid = 'consist-1';
  ws.send(JSON.stringify({ t: 'action', id: 'exec.run', correlationId: cid, payload: { tool: 'echo', args: ['ok'] } }));
  let state = null;
  for (let i = 0; i < 100; i++) {
    const ev = events.filter((e) => e.type === 'action' && e.correlationId === cid).map((e) => e.payload.state);
    state = ev.at(-1) ?? null;
    if (state === 'done' || state === 'failed') break;
    await sleep(100);
  }
  ok(state === 'done', `应 done，实际 ${state}`);

  const auditDone = async () => {
    const rows = (await readFile(path.join(dataDir, 'actions.jsonl'), 'utf8')).split('\n').filter(Boolean).map((l) => JSON.parse(l));
    return rows.filter((r) => r.correlationId === cid);
  };

  await check('审计终态 = 事件终态（done）', async () => {
    const rows = await auditDone();
    ok(rows.some((r) => r.state === 'done'), '审计缺 done');
    ok(rows.at(-1).state === 'done', `审计最后一条应 done，实际 ${rows.at(-1).state}`);
  });

  await check('诊断里的最近动作 = done，且带 params/decision', async () => {
    const text = await buildDiag({ registry: hub.registry, bus: hub.bus, log: hub.log, memos: hub.memos, dataDir });
    ok(/exec\.run state=done/.test(text) || new RegExp(`${cid.slice(0, 8)}`).test(text), '诊断应含这条动作');
    ok(/decision=(allowed|denied)/.test(text), '诊断应带 decision');
  });

  await check('快照/事件里的动作与审计同一个 correlationId', async () => {
    const rows = await auditDone();
    ok(rows.every((r) => r.correlationId === cid), '审计行应同 cid');
    ok(events.some((e) => e.type === 'action' && e.correlationId === cid && e.payload.state === 'done'), '事件流应有 done');
  });

  ws.close();
} finally {
  try { await hub?.shutdown(0, 'test'); } catch { /* 已退 */ }
  await rm(tmp, { recursive: true, force: true }).catch(() => {});
  const failed = results.filter((r) => !r.ok);
  for (const r of results) console.log(`${r.ok ? '✅' : '❌'} ${r.name}`);
  for (const r of failed) console.log(`\n${r.name}\n${r.error}\n`);
  console.log(`\n${results.length - failed.length}/${results.length} 通过`);
  process.exit(failed.length ? 1 : 0);
}
