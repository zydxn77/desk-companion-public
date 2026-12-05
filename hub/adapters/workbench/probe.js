// 工作台 HTTP 诊断探针（临时，定位「请求卡在哪一阶段」用）
//
// A：net.createConnection（纯 TCP，最底层）
// B：http.request + 默认 globalAgent（keepAlive）
// C：http.request + new Agent({ keepAlive:false })
// D：fetch（undici）+ AbortSignal.timeout
//
// 每组记录：socket / lookup / connect / finish / response / firstData / end /
//           timeout / error / close / deadline，全部是相对探针起点的毫秒。
// 另外记录事件循环最大延迟（排除「定时器被阻塞」）。

import http from 'node:http';
import fsSync from 'node:fs';
import net from 'node:net';
import { writeFile, mkdir } from 'node:fs/promises';
import path from 'node:path';

function now(t0) { return Date.now() - t0; }

function envSnapshot() {
  const pick = (k) => (process.env[k] === undefined ? null : String(process.env[k]));
  return {
    execPath: process.execPath,
    node: process.version,
    platform: process.platform,
    cwd: process.cwd(),
    pid: process.pid,
    NODE_OPTIONS: pick('NODE_OPTIONS'),
    NODE_USE_ENV_PROXY: pick('NODE_USE_ENV_PROXY'),
    HTTP_PROXY: pick('HTTP_PROXY') ?? pick('http_proxy'),
    HTTPS_PROXY: pick('HTTPS_PROXY') ?? pick('https_proxy'),
    NO_PROXY: pick('NO_PROXY') ?? pick('no_proxy'),
  };
}

function agentSnapshot(agent, label) {
  return {
    label,
    keepAlive: agent.keepAlive,
    maxSockets: agent.maxSockets,
    maxFreeSockets: agent.maxFreeSockets,
    scheduling: agent.scheduling,
    totalSocketCount: typeof agent.totalSocketCount === 'number' ? agent.totalSocketCount : null,
    freeSockets: Object.keys(agent.freeSockets ?? {}).length,
    sockets: Object.keys(agent.sockets ?? {}).length,
    requests: Object.keys(agent.requests ?? {}).length,
  };
}

export async function runProbe({ port, token, outFile, deadlineMs = 8000 }) {
  const mark = (s) => { try { fsSync.appendFileSync('data/wb-probe-marks.txt', s + ' ' + new Date().toISOString() + String.fromCharCode(10)); } catch {} };
  mark('enter');
  const t0 = Date.now();
  const out = {
    at: new Date().toISOString(),
    target: { host: '127.0.0.1', port, path: '/api/status' },
    env: envSnapshot(),
    agents: [agentSnapshot(http.globalAgent, 'globalAgent')],
    loop: { maxLagMs: 0, samples: 0 },
    groups: {},
  };

  // —— 事件循环延迟监测（贯穿全程）——
  let last = Date.now();
  const loopTimer = setInterval(() => {
    const t = Date.now();
    out.loop.maxLagMs = Math.max(out.loop.maxLagMs, t - last - 100);
    out.loop.samples += 1;
    last = t;
  }, 100);

  const headers = { 'X-DFY-Token': token, Accept: 'application/json' };

  async function savePartial() {
    if (!outFile) return;
    try { await mkdir(path.dirname(outFile), { recursive: true }); await writeFile(outFile, JSON.stringify(out, null, 2), 'utf8'); } catch { /* 忽略 */ }
  }

  // —— A：纯 TCP ——
  mark('A start');
  const tcpTo = (host, targetPort, ms) => new Promise((resolve) => {
    const ev = [];
    let done = false;
    const finish = (why) => { if (done) return; done = true; ev.push([why, now(t0)]); resolve(ev); };
    const s = net.createConnection({ host, port: targetPort });
    s.on('connect', () => { ev.push(['connect', now(t0)]); s.end(); });
    s.on('error', (e) => { ev.push(['error', now(t0), e.code ?? e.message]); finish('error'); });
    s.on('close', () => finish('close'));
    setTimeout(() => { ev.push(['deadline', now(t0)]); try { s.destroy(); } catch {} finish('deadline'); }, ms);
  });
  out.groups.A1_workbench = await tcpTo('127.0.0.1', port, 3000);
  mark('A1 workbench done ' + JSON.stringify(out.groups.A1_workbench).slice(0, 90));
  out.groups.A2_ownWs = await tcpTo('127.0.0.1', 8790, 3000);
  mark('A2 own-ss done ' + JSON.stringify(out.groups.A2_ownWs).slice(0, 90));
  out.groups.A3_external = await tcpTo('1.1.1.1', 443, 3000);
  mark('A3 done (1.1.1.1:443) ' + JSON.stringify(out.groups.A3_external ?? []).slice(0, 90));
  out.groups.A_tcp = await new Promise((resolve) => {
    const ev = [];
    const s = net.createConnection({ host: '127.0.0.1', port });
    const done = () => resolve(ev);
    s.on('lookup', (_e, addr) => ev.push(['lookup', now(t0), addr]));
    s.on('connect', () => ev.push(['connect', now(t0)]));
    s.on('timeout', () => ev.push(['timeout', now(t0)]));
    s.on('error', (e) => ev.push(['error', now(t0), e.code ?? e.message]));
    s.on('close', () => { ev.push(['close', now(t0)]); });
    s.setTimeout(4000, () => { ev.push(['idleTimeout', now(t0)]); s.destroy(); });
    setTimeout(() => { ev.push(['deadline', now(t0)]); s.destroy(); done(); }, 5000);
    s.on('close', () => setTimeout(done, 10));
    // 建立了就发一个最小请求再关（顺便看服务是否回）
    s.on('connect', () => {
      s.write(`GET /api/status HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nX-DFY-Token: ${token}\r\nConnection: close\r\n\r\n`);
    });
    s.on('data', (d) => ev.push(['data', now(t0), d.length]));
  });

  // —— B / C：http.request ——
  const httpOnce = (agentLabel, agent) => new Promise((resolve) => {
    const ev = [];
    let settled = false;
    const finish = (why) => { if (!settled) { settled = true; ev.push(['settled', now(t0), why]); resolve(ev); } };
    const req = http.request({ host: '127.0.0.1', port, path: '/api/status', method: 'GET', headers, ...(agent === undefined ? {} : { agent }) },
      (res) => {
        ev.push(['response', now(t0), res.statusCode]);
        res.once('data', (d) => ev.push(['firstData', now(t0), d.length]));
        res.on('end', () => ev.push(['end', now(t0)]));
        res.on('error', (e) => ev.push(['resError', now(t0), e.code ?? e.message]));
      });
    req.on('socket', (s) => {
      ev.push(['socket', now(t0)]);
      s.on('lookup', (_e, addr) => ev.push(['lookup', now(t0), addr]));
      s.on('connect', () => ev.push(['connect', now(t0)]));
    });
    req.on('finish', () => ev.push(['finish', now(t0)]));
    req.on('timeout', () => { ev.push(['timeout', now(t0)]); req.destroy(new Error('idle timeout')); });
    req.on('error', (e) => { ev.push(['error', now(t0), e.code ?? e.message]); finish('error'); });
    req.on('close', () => { ev.push(['close', now(t0)]); finish('close'); });
    req.setTimeout(4000);
    const hard = setTimeout(() => {
      ev.push(['deadline', now(t0)]);
      try { req.destroy(); } catch { /* 已退 */ }
      finish('deadline');
    }, deadlineMs);
    req.on('close', () => clearTimeout(hard));
    req.end();
  });

  mark('A done ' + JSON.stringify(out.groups.A_tcp ?? []).slice(0, 80));
  await savePartial();
  out.groups.B_defaultAgent = await httpOnce('globalAgent', undefined);
  await savePartial();

  const noKeep = new http.Agent({ keepAlive: false });
  out.agents.push(agentSnapshot(noKeep, 'keepAlive:false'));
  mark('B done');
  out.groups.C_noKeepAlive = await httpOnce('noKeepAlive', noKeep);
  await savePartial();
  noKeep.destroy();

  // —— D：fetch ——
  mark('C done');
  out.groups.D_fetch = await (async () => {
    await savePartial();
    const ev = [];
    try {
      const started = Date.now();
      const res = await fetch(`http://127.0.0.1:${port}/api/status`, {
        headers, signal: AbortSignal.timeout(4000),
      });
      ev.push(['response', now(t0), res.status, `${Date.now() - started}ms to headers`]);
      const text = await res.text();
      ev.push(['end', now(t0), text.length]);
    } catch (err) {
      ev.push(['error', now(t0), err?.name + ': ' + (err?.message ?? '')]);
    }
    return ev;
  })();

  mark('D done');
  clearInterval(loopTimer);
  out.elapsedMs = now(t0);
  out.agents.push(agentSnapshot(http.globalAgent, 'globalAgent-after'));

  if (outFile) {
    await mkdir(path.dirname(outFile), { recursive: true });
    await writeFile(outFile, JSON.stringify(out, null, 2), 'utf8');
  }
  return out;
}

// 把结果压成一行人话，便于 notice / 日志
export function summarize(r) {
  const tail = (ev) => (ev?.length ? ev[ev.length - 1].join(' ') : 'no events');
  return [
    `A(tcp): ${tail(r.groups.A_tcp)}`,
    `B(global): ${tail(r.groups.B_defaultAgent)}`,
    `C(noKeep): ${tail(r.groups.C_noKeepAlive)}`,
    `D(fetch): ${tail(r.groups.D_fetch)}`,
    `loopLag=${r.loop.maxLagMs}ms`,
  ].join(' | ');
}
