// Genie-TTS 合成 —— 走本地 Python sidecar（hub/genie_bridge.py）。
//
// 与 tts-gsvi.js 同形状，作为可替换的 TTS provider：
//   synth / speakable / health / warm / stopService / listVoices / setVoice / info
// 中枢只建一个实例；适配器、播放层、动作契约都不用改。
//
// 为什么走 sidecar：Genie 是 Python 库，内部用全局 speaker/参考音和全局播放器，
// 不能并发；桥里用 threading.Lock 串行，这里也要串行（两层保险）。
// /speak 返回的是**带 WAV 头**的字节（桥用 save_path 写好后回传），
// 不是上游 /tts 的裸 PCM 流，渲染端能直接播。
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { normalizeForSpeech } from './core/tts/speech-text.js';

// 2026-12-04：与 ↑↓ 回放历史对齐（200 条 / 24 小时）。Genie 是整句 wav，
// 比 GSVI 的流式块大，上限按 200 条留余量；时间到的先清。
const KEEP = 400;
const KEEP_AGE_MS = 24 * 60 * 60 * 1000;
const DEFAULT_VOICES = ['feibi', 'mika', 'thirtyseven'];
const DEFAULT_BRIDGE = 'genie_bridge.py';

function pythonCandidates(explicit) {
  const venv = process.env.LOCALAPPDATA
    ? path.join(process.env.LOCALAPPDATA, 'desk-companion-genie', 'venv', 'Scripts', 'python.exe')
    : '';
  return [explicit, process.env.GENIE_PYTHON, venv, 'python'].filter(Boolean);
}

export function createGenie({ config, appRoot, log } = {}) {
  const cfg = config ?? {};
  const enabled = cfg.enabled !== false;
  const baseUrl = String(cfg.baseUrl ?? 'http://127.0.0.1:8765').replace(/\/+$/, '');
  const svc = cfg.service ?? {};
  const managed = svc.managed !== false;
  const maxChars = Number(cfg.maxChars) || 180;
  const skipOverChars = Number(cfg.skipOverChars) || 300;
  const timeoutMs = Number(cfg.timeoutMs) || 120000;
  const startTimeoutMs = Number(svc.startTimeoutMs) || 120000; // 资源已本地化；要下资源时配置里调大
  const scriptRaw = String(svc.script ?? DEFAULT_BRIDGE).replace(/^[/\\]+/, '');
  // 配置里可能写 "genie_bridge.py" 或 "hub/genie_bridge.py"，两种都认，别拼出 hub\hub。
  const script = path.isAbsolute(scriptRaw)
    ? scriptRaw
    : (scriptRaw.startsWith('hub/') || scriptRaw.startsWith('hub\\')
        ? path.resolve(appRoot, scriptRaw)
        : path.join(appRoot, 'hub', scriptRaw));
  const dataDir = String(svc.dataDir ?? '').trim();
  // 自定义参考音：把 config.genie.references 序列化给 Python 桥。
  // 相对路径按 appRoot 解析，wav 必须存在才暴露（缺文件的音色切过去只会报错）。
  const references = {};
  for (const [name, ref] of Object.entries(cfg.references ?? {})) {
    if (!ref || typeof ref !== 'object') continue;
    const wav = String(ref.wav ?? '').trim();
    if (!wav) continue;
    const abs = path.isAbsolute(wav) ? wav : path.resolve(appRoot, wav);
    try {
      if (!fsSync.statSync(abs).isFile()) continue;
    } catch { continue; }
    references[name] = {
      wav: abs,
      promptText: String(ref.promptText ?? ''),
      promptLanguage: String(ref.promptLanguage ?? 'zh'),
    };
  }
  const referenceVoices = Object.keys(references);
  const allVoices = [...new Set([...referenceVoices, ...DEFAULT_VOICES,
    ...(Array.isArray(cfg.voices) ? cfg.voices.map((v) => (typeof v === 'string' ? v : v?.id)).filter(Boolean) : [])])];
  let voice = String(cfg.character ?? 'feibi').trim() || 'feibi';
  let busy = false;
  let lastError = '';
  let startError = '';   // 子进程起来就崩（路径错/缺模块）时立刻报错，不再空等超时

  const outDir = path.join(appRoot, 'shell', 'assets', 'sounds', 'voice-dyn');

  async function prune() {
    try {
      const names = (await fs.readdir(outDir)).filter((f) => f.endsWith('.wav'));
      const stats = await Promise.all(names.map(async (f) => {
        try { const s = await fs.stat(path.join(outDir, f)); return { f, t: s.mtimeMs }; } catch { return null; }
      }));
      const files = stats.filter(Boolean).sort((a, b) => a.t - b.t);
      const cutoff = Date.now() - KEEP_AGE_MS;
      const drop = new Set([
        ...files.filter((x) => x.t < cutoff).map((x) => x.f),
        ...files.slice(0, Math.max(0, files.length - KEEP)).map((x) => x.f),
      ]);
      for (const f of drop) await fs.rm(path.join(outDir, f), { force: true });
    } catch { /* 目录还没建 */ }
  }

  // 与 GSVI 一致：从回复里挑「能念的人话」。显式【说】…优先，raw 模式绕过。
  function speakable(raw) {
    let s = String(raw ?? '');
    const marked = /【(?:口述|说)】\s*([^\n]{2,160})/.exec(s);
    if (marked) return normalizeForSpeech(marked[1].trim());
    s = s.replace(/```[\s\S]*?```/g, ' ');
    s = s.replace(/`[^`]*`/g, ' ');
    s = s.replace(/!?\[[^\]]*\]\([^)]*\)/g, ' ');
    s = s.replace(/^\s*\|.*$/gm, ' ');
    s = s.replace(/^[\s>#*\-+]+/gm, ' ');
    s = s.replace(/^(\d+[.、)]\s*)/gm, ' ');
    s = s.replace(/\*\*/g, '');
    const keep = [];
    for (const part of s.split(/(?<=[。！？!?；;])|\n+/)) {
      const t = part.replace(/\s+/g, ' ').trim();
      if (t.length < 4) continue;
      // 与 GSVI 一致：数字/英文先转成可念中文，再判断中文比例
      const spoken = normalizeForSpeech(t);
      const cjk = (spoken.match(/[\u4e00-\u9fff]/g) || []).length;
      const hasLatin = /[A-Za-z]{2,}/.test(spoken);
      if (cjk / Math.max(1, spoken.length) < (hasLatin ? 0.62 : 0.5)) continue;
      if (/[\\/{}<>=\[\]|_^~#$]/.test(t)) continue;
      if (/[A-Za-z]{4,}\.[A-Za-z]{2,}/.test(t)) continue;
      if (/https?:/.test(t)) continue;
      keep.push(spoken);
    }
    const spoken = keep.join('');
    if (spoken.length < 8 || spoken.length > skipOverChars) return '';
    return spoken.slice(0, maxChars);
  }

  /**
   * synth(text, { raw?, maxChars?, mood?, wait?, waitMs? })
   * 返回 { ok, file: 'voice-dyn/spoken-*.wav', abs, ms }，失败 { ok:false, error }。
   * error 文案与 GSVI 对齐：适配器特判了「合成服务没起来」。
   */
  async function synth(text, opts = {}) {
    if (!enabled) return { ok: false, error: '未启用' };
    const limit = Number(opts.maxChars) || maxChars;
    const clean = opts.raw
      ? normalizeForSpeech(String(text ?? '').trim()).slice(0, limit)
      : speakable(text);
    if (!clean) return { ok: false, error: opts.raw ? '没有要念的字' : '没有可念的正文（speakable 筛掉了）' };
    if (busy) {
      const waitMs = Number(opts.waitMs) || 0;
      if (!opts.wait || waitMs <= 0) return { ok: false, error: '上一句还在合成' };
      const t0 = Date.now();
      while (busy && Date.now() - t0 < waitMs) await new Promise((r) => setTimeout(r, 80));
      if (busy) return { ok: false, error: '上一句还在合成（等待超时）' };
    }
    if (busy) return { ok: false, error: '上一句还在合成' };
    const started = Date.now();
    // 先把服务拉起来再占合成锁：首次启动/加载模型要十几秒，
    // 若把 busy 架在 ensure 外面，这十几秒里所有代说都会报「上一句还在合成」。
    if (!(await ensure())) {
      lastError = startError || '合成服务没起来';
      log?.warn?.('tts', `Genie 不可用：${lastError}`);
      return { ok: false, error: '合成服务没起来' };
    }
    if (busy) return { ok: false, error: '上一句还在合成' };
    busy = true;
    try {
      const res = await fetch(`${baseUrl}/speak`, {
        method: 'POST',
        headers: { 'content-type': 'application/json; charset=utf-8' },
        body: JSON.stringify({ text: clean, voice, mood: String(opts.mood ?? '') }),
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const buf = Buffer.from(await res.arrayBuffer());
      if (!buf.length) throw new Error('Genie 返回空音频');
      if (buf.toString('ascii', 0, 4) !== 'RIFF') throw new Error('Genie 返回的不是 wav（检查桥的 save_path）');
      await fs.mkdir(outDir, { recursive: true });
      const name = `spoken-${Date.now()}.wav`;
      const abs = path.join(outDir, name);
      await fs.writeFile(abs, buf);
      await prune();
      lastError = '';
      log?.info?.('tts', `Genie 合成完成 ${name}（${Math.round((Date.now() - started) / 100) / 10}s，${Math.round(buf.length / 1024)} KB）`);
      return { ok: true, file: `voice-dyn/${name}`, abs, ms: Date.now() - started };
    } catch (err) {
      lastError = String(err?.message ?? err);
      log?.warn?.('tts', `Genie 合成失败：${lastError}`);
      return { ok: false, error: lastError };
    } finally {
      busy = false;
    }
  }

  // —— sidecar 托管：与 tts-gsvi 的 createServiceHost 同思路，首次可能要下资源，超时给足 ——
  let child = null;
  let starting = null;

  async function health() {
    try {
      const res = await fetch(`${baseUrl}/health`, { signal: AbortSignal.timeout(1500) });
      // 同 tts-gsvi：响应体必须消费完，否则 undici 在连接关闭时断言崩溃中枢。
      await res.arrayBuffer();
      return res.ok;
    } catch { return false; }
  }

  async function stop(reason) {
    if (!child) return;
    const c = child;
    child = null;
    try { c.kill(); } catch { /* 已经没了 */ }
    log?.info?.('tts', `Genie 服务已收（${reason}）`);
  }

  async function ensure() {
    if (await health()) return true;
    if (!managed) return false;
    if (starting) return starting;
    starting = (async () => {
      const port = String(new URL(baseUrl).port || 8765);
      const exe = pythonCandidates(svc.python)[0];
      const env = {
        ...process.env,
        GENIE_CHARACTER: voice,
        PYTHONUNBUFFERED: '1',
        // Windows 中文系统默认 GBK，Genie 打印 ✔ 会让 startup 直接抛 codec 错误。
        PYTHONIOENCODING: 'utf-8',
        PYTHONUTF8: '1',
        GENIE_REFERENCES: JSON.stringify(references),
        ...(dataDir ? { GENIE_WORK_DIR: path.resolve(appRoot, dataDir) } : {}),
      };
      try {
        const stat = await fs.stat(script);
        if (!stat.isFile()) throw new Error(`桥脚本不存在：${script}`);
        await fs.access(exe);
      } catch (err) {
        startError = `Genie 启动前置检查失败：${String(err?.message ?? err)}`;
        log?.warn?.('tts', startError);
        return false;
      }
      startError = '';
      log?.info?.('tts', `拉起 Genie 服务（${exe} ${script}）…`);
      let childGone = false;
      const c = spawn(exe, [script, '--host', '127.0.0.1', '--port', port], {
        cwd: appRoot,
        windowsHide: true,
        stdio: ['ignore', 'ignore', 'pipe'],
        detached: false,
        env,
      });
      child = c;
      let errTail = '';
      c.stderr?.on('data', (b) => {
        const s = String(b ?? '');
        errTail = (errTail + s).slice(-1200);
      });
      c.once('error', (err) => {
        startError = `拉起 Genie 失败：${String(err?.message ?? err)}`;
        log?.warn?.('tts', startError);
        childGone = true;
        child = null;
      });
      c.once('exit', (code) => {
        childGone = true;
        child = null;
        // 正常退出（被 kill）不算启动失败；异常退出要留下堆栈尾巴
        if (code && code !== 0) {
          startError = `Genie 服务退出（code ${code}）：${errTail.trim().slice(-400) || '无错误输出'}`;
          log?.warn?.('tts', startError);
        }
      });
      const deadline = Date.now() + startTimeoutMs;
      while (Date.now() < deadline && !childGone) {
        if (await health()) return true;
        await new Promise((r) => setTimeout(r, 800));
      }
      if (!startError) startError = `Genie 启动超时（${Math.round(startTimeoutMs / 1000)}s）${errTail ? `：${errTail.trim().slice(-300)}` : ''}`;
      return false;
    })().finally(() => { starting = null; });
    return starting;
  }

  async function listVoices() {
    return [...allVoices];
  }

  function setVoice(id) {
    const name = String(id ?? '').trim();
    voice = !name || name === 'reference' ? (String(cfg.character ?? 'feibi').trim() || 'feibi') : name;
    return { ok: true, voice, model: voice };
  }

  return {
    synth, speakable, health, warm: ensure,
    stopService: (reason) => stop(reason),
    listVoices, setVoice,
    info: () => ({
      model: voice,
      baseUrl,
      voice,
      provider: 'genie-tts',
      script,
      startError,
      moods: referenceVoices,
      voices: allVoices,
      lastError,
    }),
  };
}
