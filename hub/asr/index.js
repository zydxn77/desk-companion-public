// 语音转文字（ASR）—— V2 之后「感官」第 3 样
//
// 边界：
//   * 只处理「你主动录的一段」；不开常驻监听、不偷偷录；
//   * 完全本机（faster-whisper，small 模型，CPU int8），音频出不了本机；
//   * 走中枢动作（`hub.voice`）时才有审计与终态；这里只是「把一段音频变文字」。
//
// Python 解释器解析顺序：显式配置 → 环境变量 ASR_PYTHON → 我们建好的 venv → 系统 python。
// 模型默认 small；第一次会自动下载（HF 镜像见 ASR_HF_ENDPOINT）。

import { spawn } from 'node:child_process';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SCRIPT = path.join(HERE, 'transcribe.py');

function pythonCandidates(explicit) {
  return [
    explicit,
    process.env.ASR_PYTHON,
    process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'desk-companion-asr', 'venv', 'Scripts', 'python.exe') : '',
    'python',
  ].filter(Boolean);
}

function run(cmd, args, { timeoutMs = 120000, env = {} } = {}) {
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

function lastJson(text) {
  const lines = String(text ?? '').trim().split(/\r?\n/).filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i--) {
    try { return JSON.parse(lines[i]); } catch { /* 继续往上找 */ }
  }
  return null;
}

export function makeAsr({ config = {}, log } = {}) {
  const cfg = {
    python: '',
    model: 'small',
    language: 'zh',
    device: 'cpu',
    compute: 'int8',
    timeoutMs: 120000,
    hfEndpoint: process.env.ASR_HF_ENDPOINT || 'https://hf-mirror.com',
    ...config,
  };

  async function transcribeFile(file) {
    if (!file) throw Object.assign(new Error('没有音频文件'), { code: 'NO_AUDIO' });
    const env = { HF_ENDPOINT: cfg.hfEndpoint, PYTHONIOENCODING: 'utf-8' };
    const errors = [];
    for (const py of pythonCandidates(cfg.python)) {
      const r = await run(py, [
        SCRIPT, '--file', file,
        '--model', String(cfg.model), '--language', String(cfg.language),
        '--device', String(cfg.device), '--compute', String(cfg.compute),
      ], { timeoutMs: Number(cfg.timeoutMs) || 120000, env });
      if (r.code === -1 && /ENOENT/.test(r.err)) { errors.push(`${py}: 找不到解释器`); continue; }
      const parsed = lastJson(r.out);
      if (parsed?.ok) {
        log?.info?.('asr', `转写完成：${parsed.text.length} 字 / ${parsed.seconds}s 音频 / ${parsed.ms}ms`);
        return { ok: true, text: String(parsed.text ?? ''), language: parsed.language, seconds: parsed.seconds, ms: parsed.ms, python: py };
      }
      errors.push(`${py}: ${parsed?.error ?? (r.err.trim().split('\n').slice(-1)[0] || `退出码 ${r.code}`)}`);
      log?.warn?.('asr', `用 ${py} 转写失败：${parsed?.error ?? r.err.slice(-200)}`);
      break;   // 解释器能跑但转写失败，换解释器通常也没用；把原因带回去
    }
    throw Object.assign(new Error(`转写失败（${errors.join('；')}）`), { code: 'ASR_FAILED' });
  }

  // 壳录完一段，base64 送过来；落临时文件再转（faster-whisper 自己会解 webm/wav/ogg）
  async function transcribeBase64(base64, { ext = 'webm' } = {}) {
    const raw = String(base64 ?? '').replace(/^data:[^;]+;base64,/, '');
    if (!raw) throw Object.assign(new Error('音频是空的'), { code: 'NO_AUDIO' });
    const buf = Buffer.from(raw, 'base64');
    if (!buf.length) throw Object.assign(new Error('音频解码后是空的'), { code: 'NO_AUDIO' });
    if (buf.length > 25 * 1024 * 1024) throw Object.assign(new Error('音频太大（>25MB）'), { code: 'AUDIO_TOO_BIG' });
    const dir = await mkdtemp(path.join(tmpdir(), 'lingxi-asr-'));
    const file = path.join(dir, `clip.${String(ext || 'webm').replace(/[^a-z0-9]/gi, '') || 'webm'}`);
    try {
      await writeFile(file, buf);
      return await transcribeFile(file);
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  }

  return { transcribeFile, transcribeBase64, config: () => ({ model: cfg.model, language: cfg.language, device: cfg.device }) };
}
