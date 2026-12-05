// 流式 ASR spike 的 Node 侧包装（③ P0 · 2026-11-28）
//
// 边界：这是「可行性验证」通道，不接进 hub 主链路、不常驻。它回答规划里的长杆问题
// （首字延迟 / CPU），给 ④ P2/P3 的排期提供依据；整段转写仍走 hub/asr/index.js（faster-whisper）。
//
// 依赖独立 venv：vendor/asr-stream-venv（sherpa-onnx 1.13.8），与 asr venv（faster-whisper）隔离，
// 不互相污染；模型在 vendor/asr-stream-model（int8，纯 CPU）。
//
// 素材：真实「游戏语音 + 音效」混音优先；没有真游戏录音时，用现成语音 wav 叠低音量音效
// 做可复现的近似混音（见 makeMix），报告里如实注明，不冒充干净音频帧。

import { spawn } from 'node:child_process';
import { mkdir, access } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', '..');
const SCRIPT = path.join(HERE, 'stream_spike.py');
const DEFAULT_PY = path.join(ROOT, 'vendor', 'asr-stream-venv', 'Scripts', 'python.exe');
const DEFAULT_MODEL = path.join(ROOT, 'vendor', 'asr-stream-model');

function lastJson(text) {
  const lines = String(text ?? '').trim().split(/\r?\n/).filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i--) {
    try { return JSON.parse(lines[i]); } catch { /* 往上找 */ }
  }
  return null;
}

function run(cmd, args, { timeoutMs = 300000, env = {} } = {}) {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { windowsHide: true, env: { ...process.env, ...env } });
    let out = '';
    let err = '';
    const timer = setTimeout(() => { try { child.kill(); } catch { /* 已退 */ } }, timeoutMs);
    child.stdout.on('data', (d) => { out += String(d); });
    child.stderr.on('data', (d) => { err += String(d); });
    child.on('error', (e) => { clearTimeout(timer); resolve({ code: -1, out, err: String(e?.message ?? e) }); });
    child.on('close', (code) => { clearTimeout(timer); resolve({ code, out, err }); });
  });
}

export function makeStreamAsr({ config = {}, log } = {}) {
  const cfg = {
    python: DEFAULT_PY,
    modelDir: DEFAULT_MODEL,
    script: SCRIPT,
    chunkMs: 320,
    threads: 2,
    timeoutMs: 300000,
    ffmpeg: process.env.ASR_FFMPEG || 'ffmpeg',
    ...config,
  };

  async function ready() {
    const missing = [];
    for (const [label, p] of [['python', cfg.python], ['script', cfg.script], ['model', path.join(cfg.modelDir, 'tokens.txt')]]) {
      try { await access(p); } catch { missing.push(`${label}: ${p}`); }
    }
    return { ok: missing.length === 0, missing };
  }

  /** 跑一次流式 spike，返回实测指标。 */
  async function spike({ wav, realtime = false, stress = false, chunkMs, threads } = {}) {
    if (!wav) throw Object.assign(new Error('缺音频文件'), { code: 'NO_AUDIO' });
    const r = await ready();
    if (!r.ok) throw Object.assign(new Error(`spike 环境缺失：${r.missing.join('；')}`), { code: 'NO_ENV' });
    const args = [
      cfg.script,
      '--model-dir', cfg.modelDir,
      '--wav', wav,
      '--chunk-ms', String(Number(chunkMs) || cfg.chunkMs),
      '--threads', String(Number(threads) || cfg.threads),
    ];
    if (realtime) args.push('--realtime');
    if (stress) args.push('--stress');
    const res = await run(cfg.python, args, { timeoutMs: Number(cfg.timeoutMs) || 300000 });
    const parsed = lastJson(res.out);
    if (parsed?.ok) {
      log?.info?.('asr-stream', `首字 ${parsed.first_token_ms}ms / RTF ${parsed.rtf} / CPU ${parsed.cpu_percent}% / ${parsed.text.length} 字`);
      return parsed;
    }
    const msg = parsed?.error || lastJson(res.err)?.error || res.err.trim().split('\n').slice(-1)[0] || `退出码 ${res.code}`;
    throw Object.assign(new Error(`spike 失败：${msg}`), { code: 'SPIKE_FAILED' });
  }

  /**
   * 造可复现的「语音 + 背景音」混音（16k/mono）。
   * 注意：这是近似混音，不是真游戏录音；报告里必须如实说明。
   */
  async function makeMix({ voice, bg, out, bgVolume = 0.12 }) {
    if (!voice || !out) throw Object.assign(new Error('缺 voice / out'), { code: 'BAD_ARGS' });
    await mkdir(path.dirname(out), { recursive: true });
    const filters = bg
      ? ['[1:a]volume=' + Number(bgVolume) + '[b]', '[0:a][b]amix=inputs=2:duration=first:dropout_transition=0[a]']
      : ['[0:a]anull[a]'];
    const args = ['-y', '-hide_banner', '-loglevel', 'error', '-i', voice];
    if (bg) args.push('-stream_loop', '-1', '-i', bg);
    args.push('-filter_complex', filters.join(';'), '-map', '[a]', '-ar', '16000', '-ac', '1', out);
    const res = await run(cfg.ffmpeg, args, { timeoutMs: 120000 });
    if (res.code !== 0) throw Object.assign(new Error(`ffmpeg 混音失败：${res.err.slice(-300)}`), { code: 'FFMPEG_FAILED' });
    return out;
  }

  return { spike, makeMix, ready, config: () => ({ ...cfg }) };
}
