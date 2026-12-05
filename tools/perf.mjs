// Gate 4 性能：独立进程口径（spawn 一个真 hub，量它自己的 RSS/CPU，RTT 走 WS）
import { spawn, execFileSync } from 'node:child_process';
import { mkdtemp, rm, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import WebSocket from 'ws';

const root = process.cwd();
const seconds = Number(process.env.PERF_SECONDS || 20);
const rtts = Number(process.env.PERF_RTTS || 150);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const pct = (arr, p) => {
  if (!arr.length) return 0;
  const s = [...arr].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))];
};

function procStats(pid) {
  try {
    const out = execFileSync('powershell.exe', ['-NoProfile', '-Command',
      `$p=Get-Process -Id ${pid}; "$($p.WorkingSet64) $($p.CPU)"`], { encoding: 'utf8' }).trim();
    const [ws, cpu] = out.split(/\s+/).map(Number);
    return { rssMB: ws / 1048576, cpuSec: cpu };
  } catch { return null; }
}

const tmp = await mkdtemp(path.join(tmpdir(), 'perf-'));
const dataDir = path.join(tmp, 'data');
const cfgFile = path.join(tmp, 'cfg.json');
await mkdir(dataDir, { recursive: true });
await writeFile(cfgFile, JSON.stringify({
  dataDir,
  adaptersDir: path.join(root, 'hub', 'adapters'),
  config: { adapters: { brain: { enabled: true, config: { driver: 'mock', storageDir: path.join(tmp, 'brain') } } } },
}), 'utf8');

const child = spawn(process.execPath, [path.join(root, 'tools', 'test-hub.mjs'), cfgFile], { cwd: root, stdio: ['pipe', 'pipe', 'pipe'] });
const port = await new Promise((resolve, reject) => {
  let buf = '';
  child.stdout.on('data', (c) => {
    buf += c.toString('utf8');
    const r = /READY (\d+) (\d+)/.exec(buf);
    if (r) resolve(Number(r[1]));
  });
  setTimeout(() => reject(new Error('hub 没起来')), 15000);
});

const ws = new WebSocket(`ws://127.0.0.1:${port}`, { headers: { 'x-hub-token': 't' } });
const acks = new Map();
ws.on('message', (raw) => {
  const m = JSON.parse(raw.toString());
  if (m.t === 'ack' && m.rid && acks.has(m.rid)) { acks.get(m.rid)(); acks.delete(m.rid); }
});
await new Promise((res, rej) => { ws.on('open', res); ws.on('error', rej); });
ws.send(JSON.stringify({ t: 'hello', want: 'snapshot', seqMap: {} }));
await sleep(300);

const lat = [];
for (let i = 0; i < rtts; i++) {
  const rid = `p${i}`;
  const t0 = Date.now();
  await new Promise((resolve) => {
    acks.set(rid, resolve);
    ws.send(JSON.stringify({ t: 'memory:list', rid }));
    setTimeout(() => { if (acks.has(rid)) { acks.delete(rid); resolve(); } }, 3000);
  });
  lat.push(Date.now() - t0);
  await sleep(10);
}

const a = procStats(child.pid);
await sleep(seconds * 1000);
const b = procStats(child.pid);

const report = {
  ts: new Date().toISOString(),
  durationSec: seconds,
  note: '独立进程口径：spawn 一个真 hub，指标取该进程自身',
  rssMB: { start: a?.rssMB?.toFixed(1), end: b?.rssMB?.toFixed(1) },
  cpuPctAvg: a && b ? +(((b.cpuSec - a.cpuSec) / seconds) * 100).toFixed(2) : null,
  rttMs: { p50: pct(lat, 50), p95: pct(lat, 95), p99: pct(lat, 99), max: Math.max(...lat) },
  rttSamples: lat.length,
};
console.log(JSON.stringify(report, null, 2));
await writeFile(path.join(root, 'docs', `perf-child-${new Date().toISOString().slice(0, 10)}.json`), JSON.stringify(report, null, 2), 'utf8');

ws.close();
try { child.stdin.end(); } catch { /* 已退 */ }
await sleep(500);
try { child.kill(); } catch { /* 已退 */ }
await rm(tmp, { recursive: true, force: true }).catch(() => {});
process.exit(0);
