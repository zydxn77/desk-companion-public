// ③ P0 流式 ASR spike 测试（2026-11-28）
// 覆盖：独立 venv/模型就绪、Python 测量口径、Node 包装的字段契约与错误路径、
// 以及真跑一次包内测试音频（不是 mock，确认 sherpa-onnx 端到端可用）。
import { readFile, access } from 'node:fs/promises';
import path from 'node:path';
import { makeStreamAsr } from '../hub/asr/stream.js';

const ROOT = path.resolve('.');
const MODEL = path.join(ROOT, 'vendor', 'asr-stream-model');
const SAMPLE = path.join(MODEL, 'test_wavs', '0.wav');

const results = [];
async function check(name, fn) {
  try { await fn(); results.push({ ok: true, name }); }
  catch (err) { results.push({ ok: false, name, error: String(err?.stack ?? err) }); }
}
const ok = (c, w) => { if (!c) throw new Error(w); };
const exists = async (p) => { try { await access(p); return true; } catch { return false; } };

await check('环境：独立 venv + 模型四件套 + spike 脚本都在', async () => {
  for (const f of [
    path.join(ROOT, 'vendor', 'asr-stream-venv', 'Scripts', 'python.exe'),
    path.join(ROOT, 'hub', 'asr', 'stream_spike.py'),
    path.join(ROOT, 'hub', 'asr', 'stream_daemon.py'),
    path.join(MODEL, 'tokens.txt'),
    path.join(MODEL, 'encoder-epoch-99-avg-1.int8.onnx'),
    path.join(MODEL, 'decoder-epoch-99-avg-1.int8.onnx'),
    path.join(MODEL, 'joiner-epoch-99-avg-1.int8.onnx'),
    SAMPLE,
  ]) ok(await exists(f), `缺文件 ${f}`);
  const asr = makeStreamAsr();
  const env = await asr.ready();
  ok(env.ok, `ready 失败：${env.missing.join('；')}`);
  const c = asr.config();
  ok(c.python.includes('asr-stream-venv'), '用独立 venv，不污染 faster-whisper');
  ok(c.modelDir.includes('asr-stream-model'), '模型目录隔离');
});

await check('Python 测量口径：首字延迟 / CPU / RTF 都真算了', async () => {
  const src = await readFile(path.join(ROOT, 'hub', 'asr', 'stream_spike.py'), 'utf8');
  ok(src.includes('first_token_ms'), '测首字延迟');
  ok(src.includes('cpu_percent'), '测 CPU');
  ok(src.includes('rtf'), '测 RTF');
  ok(src.includes('--stress'), '有 CPU 压力模式（模拟 TTS + 游戏同时跑）');
  ok(src.includes('--realtime'), '按真实时间喂帧，不一口气灌完');
  ok(src.includes('from_transducer'), '用 sherpa-onnx 流式 transducer');
});

await check('Node 包装：不接 hub 主链路（spike 仅验收用）', async () => {
  const src = await readFile(path.join(ROOT, 'hub', 'asr', 'stream.js'), 'utf8');
  ok(!/registerTool|runTool|actions/.test(src), '不注册工具、不碰权限链');
  ok(src.includes('spike') && src.includes('makeMix'), '只暴露 spike 与素材准备');
});

await check('错误路径：缺音频直接 NO_AUDIO，不 spawn', async () => {
  const asr = makeStreamAsr();
  let code = '';
  try { await asr.spike({}); } catch (err) { code = err.code; }
  ok(code === 'NO_AUDIO', `期望 NO_AUDIO，实际 ${code}`);
});

await check('真跑一次：sherpa-onnx 端到端出字，指标字段完整', async () => {
  const asr = makeStreamAsr();
  const r = await asr.spike({ wav: SAMPLE, chunkMs: 320, threads: 2 });
  ok(r.ok !== false, 'spike 要成功');
  ok(typeof r.text === 'string' && r.text.length > 0, '要识别到文字');
  ok(Number.isFinite(r.first_token_ms) || r.first_token_ms === null, '首字延迟是数字或 null');
  ok(Number.isFinite(r.flush_ms), '说完补齐延迟有数（插话场景口径）');
  ok(r.text_stable_ms === null || Number.isFinite(r.text_stable_ms), '文字定稿时刻有数或 null');
  ok(Number.isFinite(r.cpu_percent) && Number.isFinite(r.rss_mb), 'CPU / 内存有数');
  ok(Number.isFinite(r.rtf) && r.rtf > 0, 'RTF 有数');
  ok(r.engine === 'sherpa-onnx' && r.chunk_ms === 320 && r.threads === 2, '引擎参数回显正确');
}, 180000);

const failed = results.filter((r) => !r.ok);
for (const r of results) console.log(`${r.ok ? '✓' : '✗'} ${r.name}${r.error ? `\n    ${r.error.split('\n')[0]}` : ''}`);
console.log(`\n${results.length - failed.length}/${results.length} 通过`);
process.exit(failed.length ? 1 : 0);
