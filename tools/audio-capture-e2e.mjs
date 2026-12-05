// ① P1 真机采集验证（2026-11-28）
//
// 不靠 mock 泵帧：起真 Chromium，把一段真实 wav 当麦克风喂进去
// （--use-file-for-fake-audio-capture），在浏览器里跑真正的
// getUserMedia → AudioContext → ScriptProcessorNode → PCM 链路。
// 这是 Electron 45 用的同一个 Chromium 引擎，采集代码就是 audio-source.js 本身。
//
// 跑法：node tools/audio-capture-e2e.mjs [--seconds 60] [--wav <文件>]
// 产物：data/asr-spike/audio-capture-e2e.json

import { spawn } from 'node:child_process';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { once } from 'node:events';
import http from 'node:http';
import path from 'node:path';

const args = process.argv.slice(2);
const flag = (n, d) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : d; };
const SECONDS = Number(flag('--seconds', '60'));
const WAV = path.resolve(flag('--wav', 'data/asr-spike/mic-input-16k.wav'));
const ROOT = path.resolve('.');
const CHROME = path.join(process.env.LOCALAPPDATA || '', 'ms-playwright/chromium-1187/chrome-win/chrome.exe');

const results = [];
async function check(name, fn) {
  try { const v = await fn(); results.push({ ok: true, name }); console.log(`✅ ${name}`); return v; }
  catch (err) { results.push({ ok: false, name, error: String(err?.stack ?? err) }); console.log(`❌ ${name}\n   ${err?.message ?? err}`); return null; }
}
const ok = (c, w) => { if (!c) throw new Error(w); };

// —— 起带假麦克风的 Chromium ——
const profile = path.join(ROOT, 'data/asr-spike/.chrome-profile');
const port = 9333 + Math.floor(Math.random() * 100);
const chrome = spawn(CHROME, [
  '--no-sandbox', `--remote-debugging-port=${port}`, `--user-data-dir=${profile}`,
  '--use-fake-device-for-media-stream',
  `--use-file-for-fake-audio-capture=${WAV}`,
  '--use-fake-ui-for-media-stream',
  '--autoplay-policy=no-user-gesture-required',
  '--headless=new', '--disable-gpu', '--disable-extensions',
  '--no-first-run', '--no-default-browser-check',
  'about:blank',
], { windowsHide: true, stdio: 'ignore' });

async function getJson(url) { const r = await fetch(url); return r.json(); }
async function waitDevtools() {
  for (let i = 0; i < 60; i++) {
    try { const v = await getJson(`http://127.0.0.1:${port}/json/version`); if (v?.webSocketDebuggerUrl) return v; } catch { /* 还没起 */ }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error('Chrome DevTools 没起来');
}

// localhost 是安全上下文，navigator.mediaDevices 才可用（about:blank 不行）
const httpPort = port + 100;
const server = http.createServer((_req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end('<!doctype html><html><body>audio capture test</body></html>');
});

let report = null;
try {
  const ver = await waitDevtools();
  console.log(`浏览器：${ver.Browser}`);
  await new Promise((r) => server.listen(httpPort, '127.0.0.1', r));

  await fetch(`http://127.0.0.1:${port}/json/new?http://127.0.0.1:${httpPort}/`, { method: 'PUT' });
  const targets = await getJson(`http://127.0.0.1:${port}/json/list`);
  const page = targets.find((t) => t.type === 'page' && t.url.includes(`127.0.0.1:${httpPort}`));
  ok(page?.webSocketDebuggerUrl, '要有页面 target');

  // 极简 CDP 客户端（原生 WebSocket）
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await once(ws, 'open');
  let seq = 0;
  const pending = new Map();
  ws.addEventListener('message', (ev) => {
    const m = JSON.parse(ev.data);
    if (m.id && pending.has(m.id)) { const { resolve, reject } = pending.get(m.id); pending.delete(m.id); m.error ? reject(new Error(JSON.stringify(m.error))) : resolve(m.result); }
  });
  function cdp(method, params = {}) {
    const id = ++seq;
    return new Promise((resolve, reject) => { pending.set(id, { resolve, reject }); ws.send(JSON.stringify({ id, method, params })); });
  }

  await cdp('Page.enable');
  await cdp('Runtime.enable');

  // 页面里加载 audio-source.js 源码（CSP 不适用于 about:blank 的 Runtime.evaluate）
  const src = await readFile(path.join(ROOT, 'shell/ui/audio-source.js'), 'utf8');
  await cdp('Runtime.evaluate', { expression: src, awaitPromise: false });

  // 在真浏览器里 start() → 采 N 秒 → stats() → stop()
  const script = `
    (async () => {
      const AS = window.AudioSource;
      const errors = [];
      const src = AS.createMicrophoneSource({ onError: (m) => errors.push(String(m)) });
      const frames = [];
      src.onPCM((frame) => {
        // frame = { pcm:Int16Array, sampleRate, channels, samples, ... }：只记统计
        const f = frame.pcm;
        let peak = 0, sum = 0;
        for (let i = 0; i < f.length; i++) { const v = Math.abs(f[i]); if (v > peak) peak = v; sum += v * v; }
        frames.push({ n: f.length, peak, rms: Math.round(Math.sqrt(sum / (f.length || 1))) });
      });
      const started = await src.start();
      await new Promise((r) => setTimeout(r, ${SECONDS * 1000}));
      const stats = src.stats();
      const stopped = await src.stop();
      return { started, stopped, stats, errors,
        frames: frames.length,
        firstFrames: frames.slice(0, 3),
        midFrames: frames.slice(Math.floor(frames.length / 2), Math.floor(frames.length / 2) + 3),
        peakMax: Math.max(...frames.map((x) => x.peak), 0),
        rmsAvg: Math.round(frames.reduce((a, x) => a + x.rms, 0) / (frames.length || 1)),
        allFrames16000: frames.every((x) => x.n === 16000),
      };
    })()
  `;
  const t0 = Date.now();
  const out = await cdp('Runtime.evaluate', { expression: script, awaitPromise: true, returnByValue: true, timeout: (SECONDS + 30) * 1000 });
  const elapsed = Date.now() - t0;
  if (out.exceptionDetails) console.log('页面异常详情：', JSON.stringify(out.exceptionDetails?.exception?.description ?? out.exceptionDetails).slice(0, 500));
  ok(!out.exceptionDetails, `页面执行异常：${JSON.stringify(out.exceptionDetails?.exception?.description ?? out.exceptionDetails)}`);
  const r = out.result?.value;
  if (!r) console.log('CDP 返回结构：', JSON.stringify(out).slice(0, 800));
  ok(r, '页面应返回结果对象');
  console.log(`\n采集结果：${JSON.stringify({ started: r.started, stopped: r.stopped, frames: r.frames, peak: r.peakMax, rms: r.rmsAvg, errors: r.errors, elapsedMs: elapsed }, null, 2)}`);

  await check(`真机采集：start() 成功`, () => ok(r.started === true, `start 返回 ${r.started}`));
  await check(`连续采 ${SECONDS}s：帧数合理（>80% 预期）`, () => {
    const expected = Math.floor(SECONDS * 16000 / 16000); // ScriptProcessorNode bufferSize=16000 → 1 帧/秒
    ok(r.frames > expected * 0.8, `帧数 ${r.frames}，预期约 ${expected}`);
  });
  await check(`逐帧 PCM：每帧样本数一致且等于浏览器 bufferSize(${r.stats?.bufferSize})`, () => {
    const n = r.firstFrames?.[0]?.n;
    ok(n > 0 && n === r.stats?.bufferSize, `帧样本数 ${n} vs bufferSize ${r.stats?.bufferSize}`);
  });
  await check(`真麦有声音：peak > 0（喂进去的 wav 被采到）`, () => ok(r.peakMax > 100, `峰值只有 ${r.peakMax}`));
  await check(`stop() 干净收尾`, () => ok(r.stopped === true, `stop 返回 ${r.stopped}`));
  await check(`stats() 计数正确`, () => ok(r.stats?.frames === r.frames, `stats.frames=${r.stats?.frames} vs 实际 ${r.frames}`));

  report = {
    at: new Date().toISOString(),
    engine: ver.Browser,
    wav: path.relative(ROOT, WAV),
    seconds: SECONDS,
    result: r,
    elapsedMs: elapsed,
    checks: results,
    passed: results.filter((x) => x.ok).length,
    total: results.length,
  };
  ws.close();
} finally {
  try { server.close(); } catch { /* 已关 */ }
  try { chrome.kill('SIGKILL'); } catch { /* 已退 */ }
}

if (report) {
  await mkdir(path.join(ROOT, 'data/asr-spike'), { recursive: true });
  await writeFile(path.join(ROOT, 'data/asr-spike/audio-capture-e2e.json'), JSON.stringify(report, null, 2));
  console.log(`\n报告：data/asr-spike/audio-capture-e2e.json（${report.passed}/${report.total}）`);
  if (report.passed !== report.total) process.exitCode = 1;
}
