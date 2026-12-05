// 音视频适配器测试：用「假桥」验事件形状（不 spawn PowerShell）
//
//   node test/smtc.test.mjs
//
// 真桥（tools/media.ps1）单独验：
//   powershell -NoProfile -ExecutionPolicy Bypass -File tools/media.ps1 -Once
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import WebSocket from 'ws';
import { createHub } from '../hub/index.js';
import audioAdapter from '../hub/adapters/audio/index.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
async function check(name, fn) {
  try { await fn(); results.push({ ok: true, name }); }
  catch (err) { results.push({ ok: false, name, error: String(err?.stack ?? err) }); }
}
const ok = (c, w) => { if (!c) throw new Error(w); };
const eq = (a, b, w) => { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${w}: 期望 ${JSON.stringify(b)}，实际 ${JSON.stringify(a)}`); };

const tmpRoot = await mkdtemp(path.join(tmpdir(), 'audio-test-'));

try {
  await check('映射：app 归一化成稳定 id、进度算成百分比、音量带上', async () => {
    const emitted = [];
    const ctx = {
      config: { bridge: 'fake', intervalMs: 5000, scriptPath: 'tools\\media.ps1', actionTimeoutMs: 3000 },
      emit: (e) => emitted.push(e),
      log: () => {},
      signal: new AbortController().signal,
    };
    const a = Object.create(audioAdapter);
    a._ctx = null;
    await a.start(ctx);
    a.stop(); // 关掉假桥的定时器，后面手动喂数据
    a._ctx = ctx; // stop 会清 ctx，重新挂上给 _ingest 用

    a._ingest({ sessions: [{ app: 'MSEdge', title: '歌', playing: true, vol: 33, positionMs: 50, durationMs: 200 }] });
    const s = emitted.find((e) => e.type === 'session');
    ok(s, '应发 session');
    eq(s.payload.id, 'msedge', 'id 归一化');
    eq(s.payload.prog, 25, '进度 50/200 = 25%');
    eq(s.payload.vol, 33, '音量');
    const m = emitted.find((e) => e.type === 'metric' && e.payload.id === 'media.now');
    ok(m, '顺带发 media.now');
    eq(m.payload.value, '歌', '正在放');
  });

  await check('会话消失 → 发 session{gone:true}', async () => {
    const emitted = [];
    const ctx = { config: { bridge: 'fake', intervalMs: 5000 }, emit: (e) => emitted.push(e), log: () => {}, signal: new AbortController().signal };
    const a = Object.create(audioAdapter);
    a._ctx = null;
    await a.start(ctx);
    a.stop();
    a._ctx = ctx;

    a._ingest({ sessions: [{ app: 'msedge', title: '歌', playing: true }] });
    emitted.length = 0;
    a._ingest({ sessions: [] });
    const gone = emitted.find((e) => e.type === 'session' && e.payload.gone === true);
    ok(gone, '应发 gone');
    eq(gone.payload.id, 'msedge', 'gone 的 id');
  });

  await check('假桥能通过中枢跑通（snapshot 里出现会话）', async () => {
    const dataDir = path.join(tmpRoot, 'data');
    const hub = await createHub({
      dataDir,
      adaptersDir: path.resolve('hub/adapters'),
      port: 0,
      token: 't',
      skipLock: true,
      exitOnShutdown: false,
      config: { adapters: { audio: { enabled: true, config: { bridge: 'fake', intervalMs: 600 } } } },
    });
    const ws = new WebSocket(`ws://127.0.0.1:${hub.port}`, { headers: { 'x-hub-token': 't' } });
    const msgs = [];
    ws.on('message', (raw) => msgs.push(JSON.parse(raw.toString())));
    await new Promise((res, rej) => { ws.on('open', res); ws.on('error', rej); });
    ws.send(JSON.stringify({ t: 'hello', want: 'snapshot', seqMap: {} }));
    await sleep(1600);
    const sessions = msgs.filter((m) => m.type === 'session').map((m) => m.payload.id);
    ok(sessions.includes('fakeplayer'), `应收到 fakeplayer 的会话，实际 ${sessions.join(',')}`);
    // menu 里应该有 audio.* 的两项
    const snap = msgs.find((m) => m.t === 'snapshot');
    ok(snap.adapters.some((a) => a.id === 'audio' && a.status === 'online'), 'audio 适配器应 online');
    ws.close();
    await hub.shutdown(0, 'test');
  });
} finally {
  const failed = results.filter((r) => !r.ok);
  for (const r of results) console.log(`${r.ok ? '✅' : '❌'} ${r.name}`);
  for (const r of failed) console.log(`\n${r.name}\n${r.error}\n`);
  console.log(`\n${results.length - failed.length}/${results.length} 通过`);
  await rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
  process.exit(failed.length ? 1 : 0);
}
