// 真流式 ASR 客户端（游戏语音字幕专用）—— 2026-11-30
//
// 常驻 spawn hub/asr/stream_daemon.py（sherpa-onnx streaming zipformer）：
//   * feed() 把 16k/mono Int16 PCM 帧逐块送进去，Python 回 partial 文本；
//   * commit() 在一句结束时定稿，Promise 拿到最终文本；
//   * reset() 在灵溪开口 / 队友模式暂停时清掉攒着的半句，避免把她的话转进去。
//
// 和 asr-daemon.js（faster-whisper）并存：流式起不来时，字幕窗自动回退到整句转写。
// spawnFn 可注入，单测用假进程验证行协议与队列，不需要真模型。

import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const SCRIPT = path.join(ROOT, 'hub', 'asr', 'stream_daemon.py');
const DEFAULT_PY = path.join(ROOT, 'vendor', 'asr-stream-venv', 'Scripts', 'python.exe');
const DEFAULT_MODEL = path.join(ROOT, 'vendor', 'asr-stream-model');

export function makeAsrStreamDaemon({ config = {}, log, spawnFn = spawn, onPartial } = {}) {
  const cfg = {
    python: DEFAULT_PY,
    modelDir: DEFAULT_MODEL,
    script: SCRIPT,
    threads: 2,
    timeoutMs: 15000,
    ...config,
  };

  let child = null;
  let ready = false;
  let starting = null;
  let buf = '';
  let seq = 0;
  let lastError = '';
  const jobs = new Map();
  const readyWaiters = [];

  function emitPartial(text) {
    try { onPartial?.(String(text ?? '')); } catch { /* 通知失败不影响识别 */ }
  }

  function failJobs(err) {
    for (const job of jobs.values()) {
      clearTimeout(job.timer);
      job.reject(err);
    }
    jobs.clear();
  }

  function resolveReady(err) {
    for (const w of readyWaiters.splice(0)) {
      if (err) w.reject(err); else w.resolve(true);
    }
  }

  function onLine(line) {
    let msg;
    try { msg = JSON.parse(line); } catch { return; }
    if (msg.t === 'ready') {
      ready = true;
      lastError = '';
      log?.info?.('asr-stream', `流式转写就绪（${msg.model}）`);
      resolveReady(null);
      starting = null;
      return;
    }
    if (msg.t === 'fatal') {
      lastError = String(msg.error || '模型加载失败');
      log?.warn?.('asr-stream', `启动失败：${lastError}`);
      ready = false;
      try { child?.kill?.(); } catch { /* 已退 */ }
      const err = new Error(`流式 ASR 启动失败：${lastError}`);
      failJobs(err);
      resolveReady(err);
      starting = null;
      return;
    }
    if (msg.t === 'partial') {
      emitPartial(msg.text);
      return;
    }
    if (msg.t === 'final') {
      const job = jobs.get(Number(msg.id));
      if (!job) return;
      jobs.delete(Number(msg.id));
      clearTimeout(job.timer);
      if (msg.ok === false) job.reject(new Error(String(msg.error ?? '流式转写失败')));
      else job.resolve({ ok: true, text: String(msg.text ?? ''), id: Number(msg.id) });
      return;
    }
    if (msg.t === 'error') {
      const id = Number(msg.id);
      const err = new Error(String(msg.error || '流式 ASR 处理失败'));
      log?.warn?.('asr-stream', err.message);
      if (jobs.has(id)) {
        const job = jobs.get(id);
        jobs.delete(id);
        clearTimeout(job.timer);
        job.reject(err);
      }
    }
  }

  function killChild() {
    const c = child;
    child = null;
    ready = false;
    if (!c) return;
    try { c.stdin?.end?.(); } catch { /* 已关 */ }
    try { c.kill?.(); } catch { /* 已退 */ }
  }

  function spawnNext() {
    if (child) return;
    const c = spawnFn(cfg.python, [
      cfg.script,
      '--model-dir', cfg.modelDir,
      '--threads', String(Number(cfg.threads) || 2),
    ], {
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, PYTHONIOENCODING: 'utf-8' },
    });
    child = c;
    buf = '';
    c.stdout?.setEncoding?.('utf8');   // partial 有中文，按字节拼会在 chunk 边界乱码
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
      if (s) log?.warn?.('asr-stream', s.slice(-200));
    });
    c.on?.('error', (e) => {
      if (child !== c) return;
      const err = new Error(`${cfg.python}: ${String(e?.message ?? e)}`);
      child = null;
      ready = false;
      lastError = err.message;
      failJobs(err);
      resolveReady(err);
      starting = null;
    });
    c.on?.('close', (code) => {
      if (child !== c) return;
      child = null;
      ready = false;
      const err = new Error(`流式 ASR 已退出（码 ${code}）${lastError ? `：${lastError}` : ''}`);
      log?.warn?.('asr-stream', err.message);
      failJobs(err);
      resolveReady(err);
      starting = null;
    });
  }

  function start() {
    if (ready) return Promise.resolve(true);
    if (starting) return starting;
    starting = new Promise((resolve, reject) => {
      readyWaiters.push({ resolve, reject });
      spawnNext();
    });
    return starting;
  }

  function send(obj) {
    if (!child || !ready) throw new Error('流式 ASR 未就绪');
    child.stdin.write(`${JSON.stringify(obj)}\n`);
  }

  function reset() {
    if (!child || !ready) return false;
    try { send({ cmd: 'reset' }); return true; } catch { return false; }
  }

  function feed(audio) {
    if (!child || !ready) return false;
    try { send({ cmd: 'feed', audio: String(audio ?? '') }); return true; } catch { return false; }
  }

  function commit() {
    return new Promise((resolve, reject) => {
      if (!child || !ready) { reject(new Error('流式 ASR 未就绪')); return; }
      const id = ++seq;
      const job = {
        id, resolve, reject,
        timer: setTimeout(() => {
          jobs.delete(id);
          reject(new Error('流式 ASR 定稿超时'));
        }, Number(cfg.timeoutMs) || 15000),
      };
      jobs.set(id, job);
      try { send({ cmd: 'commit', id }); } catch (err) {
        clearTimeout(job.timer);
        jobs.delete(id);
        reject(err);
      }
    });
  }

  function close() {
    killChild();
    failJobs(new Error('流式 ASR 已关闭'));
    resolveReady(new Error('流式 ASR 已关闭'));
    starting = null;
  }

  return {
    start, reset, feed, commit, close,
    stats: () => ({ ready, queued: jobs.size, pid: child?.pid ?? 0, lastError }),
  };
}
