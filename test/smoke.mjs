// 冒烟：起真中枢 → 连 WS → hello 拿快照 → 发动作（含危险动作的二次确认）。
// 用完即删，正式断言在 contract.test.mjs / h1.test.mjs。
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import WebSocket from 'ws';
import { createHub } from '../hub/index.js';

const dataDir = await mkdtemp(path.join(tmpdir(), 'hub-smoke-'));
const hub = await createHub({ dataDir, port: 0, token: 'smoke-token', skipLock: true });
console.log(`中枢起在 127.0.0.1:${hub.port}`);

const ws = new WebSocket(`ws://127.0.0.1:${hub.port}`, { headers: { 'x-hub-token': 'smoke-token' } });
const got = [];
ws.on('message', (raw) => {
  const m = JSON.parse(raw.toString());
  got.push(m);
  if (m.t === 'snapshot') {
    console.log('\n=== 快照 ===');
    console.log('世代 startedAt:', m.startedAt);
    console.log('适配器:', JSON.stringify(m.adapters));
    console.log('lastSeq:', JSON.stringify(m.lastSeq));
    for (const [src, st] of Object.entries(m.state)) {
      console.log(`  [${src}] metric=${st.metric.length} session=${st.session.length} stream=${Object.keys(st.streams).length}`);
      for (const r of st.metric) console.log(`     metric ${r.value.id} = ${JSON.stringify(r.value.value)} (${r.value.level})`);
      for (const r of st.session) console.log(`     session ${r.value.id} = ${r.value.title} playing=${r.value.playing} prog=${r.value.prog} vol=${r.value.vol}`);
    }
    ws.send(JSON.stringify({ t: 'action', id: 'mock.nudge', correlationId: 'c1' }));
  }
  if (m.type === 'notice') console.log(`\n[notice] ${m.payload.title}: ${m.payload.text} (level=${m.payload.level} chat=${!!m.payload.chat})`);
  if (m.type === 'action') {
    console.log(`[action] ${m.payload.id} -> ${m.payload.state}${m.payload.error ? ' err=' + m.payload.error : ''} (corr=${m.correlationId})`);
    if (m.payload.state === 'confirming' && m.correlationId === 'c2') {
      console.log('  → 危险动作进了 confirming，现在确认它');
      ws.send(JSON.stringify({ t: 'confirm', correlationId: 'c2' }));
    }
    if (m.payload.state === 'done' && m.correlationId === 'c2') {
      console.log('  → 确认后执行完成，收工');
      finish();
    }
  }
  if (m.type === 'stream' && m.seq <= 3) console.log(`[stream] ${m.payload.id} sample=${JSON.stringify(m.payload.sample)}`);
});

ws.on('open', () => {
  console.log('壳已连上，发 hello');
  ws.send(JSON.stringify({ t: 'hello', want: 'snapshot', seqMap: {} }));
});

// 快照之后隔一会儿发危险动作，让 mock 先跳几拍
setTimeout(() => {
  console.log('\n=== 发危险动作 mock.game_on（应走 confirming）===');
  ws.send(JSON.stringify({ t: 'action', id: 'mock.game_on', correlationId: 'c2' }));
}, 1500);

let done = false;
async function finish() {
  if (done) return;
  done = true;
  console.log('\n=== 白名单外动作应被拒 ===');
  ws.send(JSON.stringify({ t: 'action', id: 'open_folder', correlationId: 'c3' }));
  setTimeout(async () => {
    ws.close();
    await hub.shutdown(0, 'smoke done');
    await rm(dataDir, { recursive: true, force: true });
  }, 600);
}

setTimeout(() => { if (!done) { console.log('\n超时，没走完'); finish(); } }, 8000);
