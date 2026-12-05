// 系统声音采集（WASAPI Loopback）主进程封装 —— 2026-12-01
//
// 为什么在 Python：Chromium 的 getUserMedia 枚举不到 [Loopback] 端点，
// 浏览器侧采不到「系统默认扬声器正在播的声音」。hub/asr/loopback_capture.py
// 用 pyaudiowpatch 采好 16k/mono Int16 帧，这里 spawn 它并把 PCM 转发给字幕窗。
//
// 边界：
//   * 只读系统输出的环回，不碰麦克风、音频不落盘、不出网；
//   * 单飞：同一时刻只有一个采集子进程；stop/close 必须真收进程，不留孤儿；
//   * spawnFn 可注入，单测不用真 Python、真设备。

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn as nodeSpawn } from 'node:child_process';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const SCRIPT = path.join(ROOT, 'hub', 'asr', 'loopback_capture.py');
const DEFAULT_PY = path.join(ROOT, 'vendor', 'asr-stream-venv', 'Scripts', 'python.exe');

export function makeLoopbackCapture({
  config = {},
  log,
  spawnFn,
  onPCM,
  onStatus,
} = {}) {
  const cfg = {
    python: DEFAULT_PY,
    script: SCRIPT,
    inputDevice: null,
    stopTimeoutMs: 2500,
    startTimeoutMs: 5000,
    ...config,
  };
  // 注入的 spawnFn 签名：(argsArray, opts) → child（和默认实现一致，单测好写）。
  const spawnIt = typeof spawnFn === 'function' ? spawnFn
    : ((args, opts) => nodeSpawn(args[0], args.slice(1), opts));

  let child = null;
  let startResolve = null;   // start() 的 resolve 只有一个，ready/fatal/timeout 都能收口
  let buf = '';
  let lastError = '';
  let deviceInfo = null;

  function emitStatus(state, extra = {}) {
    try { onStatus?.({ state, ...extra, error: extra.error ?? lastError, device: deviceInfo?.device ?? '' }); } catch { /* 通知失败不影响采集 */ }
  }

  function settleStart(ok) {
    const r = startResolve;
    startResolve = null;
    try { r?.(ok); } catch { /* 忽略 */ }
  }

  function killChild() {
    const c = child;
    child = null;
    if (!c) return;
    try { c.stdin?.write(`${JSON.stringify({ cmd: 'stop' })}\n`); } catch { /* 已关 */ }
    try { c.stdin?.end?.(); } catch { /* 已关 */ }
    const timer = setTimeout(() => { try { c.kill?.(); } catch { /* 已退 */ } }, Number(cfg.stopTimeoutMs) || 2500);
    if (typeof timer.unref === 'function') timer.unref();
  }

  function onLine(line) {
    let msg;
    try { msg = JSON.parse(line); } catch { return; }
    if (msg.t === 'ready') {
      deviceInfo = { device: String(msg.device ?? ''), index: msg.index, rate: msg.rate, channels: msg.channels, outRate: msg.outRate };
      lastError = '';
      emitStatus('ready');
      settleStart(true);
      return;
    }
    if (msg.t === 'pcm') {
      const audio = String(msg.audio ?? '');
      if (audio) { try { onPCM?.(audio); } catch { /* 下游失败不杀采集 */ } }
      return;
    }
    if (msg.t === 'error') {
      lastError = String(msg.error || '采集出错');
      emitStatus('error');
      return;
    }
    if (msg.t === 'fatal') {
      lastError = String(msg.error || '采集启动失败');
      emitStatus('fatal');
      deviceInfo = null;
      settleStart(false);
      try { child?.kill?.(); } catch { /* 已退 */ }
      child = null;
      return;
    }
  }

  function start() {
    if (child || startResolve) return Promise.resolve(!!child);
    return new Promise((resolve) => {
      startResolve = resolve;
      const args = [cfg.python, cfg.script];
      if (cfg.inputDevice !== null && cfg.inputDevice !== undefined) args.push('--input-device', String(cfg.inputDevice));
      let c;
      try {
        c = spawnIt(args, { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
      } catch (err) {
        lastError = String(err?.message ?? err);
        startResolve = null;
        emitStatus('fatal');
        resolve(false);
        return;
      }
      child = c;
      buf = '';
      lastError = '';
      c.stdout?.setEncoding?.('utf8');
      c.stdout?.on?.('data', (d) => {
        buf += d;
        let i;
        while ((i = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, i).trim();
          buf = buf.slice(i + 1);
          if (line) onLine(line);
        }
      });
      c.stderr?.on?.('data', (d) => {
        const s = String(d).trim();
        if (s) log?.warn?.('loopback', s.slice(-200));
      });
      c.on?.('error', (e) => {
        if (child !== c) return;
        lastError = `${cfg.python}: ${String(e?.message ?? e)}`;
        child = null;
        deviceInfo = null;
        emitStatus('fatal');
        settleStart(false);
      });
      c.on?.('close', () => {
        if (child !== c) return;
        child = null;
        deviceInfo = null;
        emitStatus('stopped');
        settleStart(false);
      });
      // 兜底：超时没 ready 就放行，别让 UI 卡在「启动中」（fatal 会另行通知）。
      const guard = setTimeout(() => settleStart(false), Number(cfg.startTimeoutMs) || 5000);
      if (typeof guard.unref === 'function') guard.unref();
    });
  }

  async function stop() {
    if (!child && !startResolve) return false;
    killChild();
    startResolve = null;
    deviceInfo = null;
    emitStatus('stopped');
    return true;
  }

  return {
    start, stop,
    stats: () => ({ running: !!child, starting: !!startResolve, device: deviceInfo?.device ?? '', error: lastError }),
  };
}
