// 常驻 ASR 客户端（字幕窗专用）—— 2026-11-29
//
// 一次 spawn `hub/asr/daemon.py`，模型只加载一次；之后每断一句送一行 base64，
// 拿一行 JSON 结果。串行队列：CTranslate2 不做并发推理，排队也保证字幕顺序。
//
// 设计约束：
//   * 不碰 hub/asr/index.js 的一次性引擎（对话输入框「转文字」仍走原链路）；
//   * 不接管进程退出：父进程退出 → stdin EOF → Python 自己结束，不留孤儿；
//   * 失败要「响」：超时 / 崩溃 / 解释器缺失都 reject，由调用方回退一次性引擎，
//     绝不静默吞掉一句字幕。
//   * spawnFn 可注入，单测用假进程验证队列与失败路径，不需要真加载模型。

import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SCRIPT = path.join(HERE, '..', 'hub', 'asr', 'daemon.py');

function pythonCandidates(explicit) {
  return [
    explicit,
    process.env.ASR_PYTHON,
    process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'desk-companion-asr', 'venv', 'Scripts', 'python.exe') : '',
    'python',
  ].filter(Boolean);
}

export function makeAsrDaemon({ config = {}, log, spawnFn = spawn, onReady } = {}) {
  const cfg = {
    model: 'small', language: 'zh', device: 'cpu', compute: 'int8', beam: 5,
    timeoutMs: 30000, hfEndpoint: process.env.ASR_HF_ENDPOINT || 'https://hf-mirror.com',
    ...config,
  };
  const pys = pythonCandidates(cfg.python);

  let child = null;
  let pyIndex = 0;
  let buf = '';
  let ready = false;
  let seq = 0;
  let restarts = 0;
  let lastError = '';
  let inFlight = null;
  const queue = [];

  function failAll(err) {
    const jobs = inFlight ? [inFlight, ...queue] : [...queue];
    inFlight = null;
    queue.length = 0;
    for (const j of jobs) {
      clearTimeout(j.timer);
      j.reject(err);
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

  function onLine(line) {
    let msg;
    try { msg = JSON.parse(line); } catch { return; }
    if (msg.t === 'ready') {
      ready = true;
      log?.info?.('asr-daemon', `常驻转写就绪（${msg.model}/${msg.compute}）`);
      try { onReady?.(); } catch { /* 通知失败不影响转写 */ }
      pump();
      return;
    }
    if (msg.t === 'fatal') {
      lastError = String(msg.error || '模型加载失败');
      log?.warn?.('asr-daemon', `启动失败：${lastError}`);
      killChild();
      failAll(new Error(`常驻 ASR 启动失败：${lastError}`));
      return;
    }
    if (msg.t !== 'result') return;
    const job = inFlight;
    if (!job || (msg.id != null && Number(msg.id) !== job.id)) return;
    inFlight = null;
    clearTimeout(job.timer);
    if (msg.ok) {
      job.resolve({
        ok: true,
        text: String(msg.text ?? ''),
        language: msg.language,
        seconds: msg.seconds,
        ms: msg.ms,
      });
    } else {
      job.reject(new Error(String(msg.error ?? '转写失败')));
    }
    pump();
  }

  function spawnNext() {
    if (child) return;
    if (pyIndex >= pys.length) {
      failAll(new Error(`没有可用的 Python 解释器${lastError ? `（${lastError}）` : ''}`));
      return;
    }
    const py = pys[pyIndex++];
    const c = spawnFn(py, [
      SCRIPT,
      '--model', String(cfg.model), '--language', String(cfg.language),
      '--device', String(cfg.device), '--compute', String(cfg.compute),
      '--beam', String(cfg.beam),
    ], {
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, PYTHONIOENCODING: 'utf-8', HF_ENDPOINT: cfg.hfEndpoint },
    });
    child = c;
    buf = '';
    c.stdout?.on?.('data', (d) => {
      buf += String(d);
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        if (line) onLine(line);
      }
    });
    c.stderr?.on?.('data', (d) => {
      const s = String(d).trim();
      if (s) log?.warn?.('asr-daemon', s.slice(-200));
    });
    c.on?.('error', (e) => {
      if (child !== c) return;
      const msg = String(e?.message ?? e);
      child = null; ready = false;
      lastError = `${py}: ${msg}`;
      if (/ENOENT/.test(msg) || e?.code === 'ENOENT') { spawnNext(); return; }  // 换下一个解释器
      log?.warn?.('asr-daemon', `进程错误：${lastError}`);
      failAll(new Error(`常驻 ASR 进程错误：${msg}`));
    });
    c.on?.('close', (code) => {
      if (child !== c) return;
      child = null; ready = false;
      restarts += 1;
      const err = new Error(`常驻 ASR 已退出（码 ${code}）${lastError ? `：${lastError}` : ''}`);
      log?.warn?.('asr-daemon', err.message);
      failAll(err);   // 下次请求会重新拉起，不在退出事件里自动重启，避免崩溃循环
    });
  }

  function pump() {
    if (!ready || inFlight || !queue.length || !child) return;
    const job = queue.shift();
    inFlight = job;
    job.timer = setTimeout(() => {
      log?.warn?.('asr-daemon', `一句转写超时（${cfg.timeoutMs}ms），重启进程`);
      killChild();
      failAll(new Error('常驻 ASR 转写超时'));
    }, Number(cfg.timeoutMs) || 30000);
    try {
      child.stdin.write(`${JSON.stringify({ id: job.id, audio: job.audio, ext: job.ext })}\n`);
    } catch (e) {
      clearTimeout(job.timer);
      killChild();
      failAll(new Error(`常驻 ASR 写入失败：${String(e?.message ?? e)}`));
    }
  }

  // 开窗就预热：模型首次加载约 20s，不能让队友说的第一句话替它买单。
  function warmup() {
    if (!child) { pyIndex = 0; spawnNext(); }
  }

  function transcribeBase64(audio, { ext = 'wav' } = {}) {
    return new Promise((resolve, reject) => {
      const job = {
        id: ++seq,
        audio: String(audio ?? ''),
        ext: String(ext || 'wav').replace(/[^a-z0-9]/gi, '') || 'wav',
        resolve, reject, timer: null,
      };
      queue.push(job);
      // 字幕是「看现在」：积压太多就丢最旧的，别让队友三分钟前的话迟到刷屏。
      while (queue.length > 8) {
        const drop = queue.shift();
        drop.reject(new Error('字幕转写积压，丢弃最旧一句'));
      }
      warmup();
      pump();
    });
  }

  function close() {
    killChild();
    failAll(new Error('常驻 ASR 已关闭'));
  }

  return {
    transcribeBase64, warmup, close,
    stats: () => ({ ready, queued: queue.length, inFlight: !!inFlight, restarts, pid: child?.pid ?? 0, lastError }),
  };
}
