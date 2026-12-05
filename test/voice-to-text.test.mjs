import { readAppSource } from './_app-source.mjs';
// 语音转文字（2026-11-28）：按钮显式开麦 → PCM 编 WAV → 本机 faster-whisper → 文本填入输入框。
// 静态断言守四条线：编码正确、IPC 只读且限流、UI 显式开麦不自动发送、不新开监听/不落盘。
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => readFileSync(path.join(ROOT, p), 'utf8');
const require = createRequire(import.meta.url);
require(path.join(ROOT, 'shell/ui/pcm-wav.js'));
const PW = globalThis.PcmWav;

const results = [];
function check(name, fn) {
  try { fn(); results.push({ ok: true, name }); }
  catch (err) { results.push({ ok: false, name, error: String(err?.stack ?? err) }); }
}
const ok = (c, w) => { if (!c) throw new Error(w); };
const eq = (a, b, w) => ok(a === b, `${w}: ${a} vs ${b}`);

const main = read('shell/main.js');
const preload = read('shell/preload.cjs');
const app = readAppSource();
const html = read('shell/ui/index.html');
const css = read('shell/ui/style.css');

check('PCM → WAV：标准 44 字节头，16k/mono/int16，多帧按序拼接', () => {
  ok(PW && typeof PW.encodeWav === 'function' && typeof PW.toBase64 === 'function', 'WAV 模块没挂出来');
  eq(PW.SAMPLE_RATE, 16000, '采样率不对');
  eq(PW.CHANNELS, 1, '声道数不对');
  eq(PW.BITS, 16, '位深不对');
  const buf = PW.encodeWav([new Int16Array([1, -2, 3000]), new Int16Array([-32768, 32767])]);
  eq(buf.byteLength, 44 + 5 * 2, 'WAV 长度不对');
  const v = new DataView(buf);
  const str = (o) => String.fromCharCode(v.getUint8(o), v.getUint8(o + 1), v.getUint8(o + 2), v.getUint8(o + 3));
  eq(str(0), 'RIFF', '缺 RIFF'); eq(str(8), 'WAVE', '缺 WAVE');
  eq(str(12), 'fmt ', '缺 fmt chunk'); eq(str(36), 'data', '缺 data chunk');
  eq(v.getUint32(4, true), 36 + 10, 'RIFF 长度不对');
  eq(v.getUint16(20, true), 1, '不是 PCM 编码');
  eq(v.getUint16(22, true), 1, '不是单声道');
  eq(v.getUint32(24, true), 16000, '采样率字段不对');
  eq(v.getUint32(28, true), 32000, 'byte rate 不对');
  eq(v.getUint16(32, true), 2, 'block align 不对');
  eq(v.getUint16(34, true), 16, '位深字段不对');
  eq(v.getUint32(40, true), 10, 'data 长度不对');
  eq(v.getInt16(44, true), 1, '第 1 个采样不对');
  eq(v.getInt16(46, true), -2, '第 2 个采样不对');
  eq(v.getInt16(52, true), 32767, '第 5 个采样不对');
  const b64 = PW.toBase64(buf);
  eq(Buffer.from(b64, 'base64').length, buf.byteLength, 'base64 往返丢字节');
  let threw = false;
  try { PW.encodeWav([]); } catch { threw = true; }
  ok(threw, '空帧不该编出静音 WAV');
});

check('主进程：复用本机 ASR，IPC 校验来源与大小，不新开端口/不落盘', () => {
  ok(/import \{ makeAsr \} from '\.\.\/hub\/asr\/index\.js'/.test(main), '没有复用中枢的 ASR 实例');
  ok(/ipcMain\.handle\('asr:transcribe'/.test(main), '没有 asr:transcribe 通道');
  ok(/fromAnyUi\(event\)/.test(main.slice(main.indexOf("ipcMain.handle('asr:transcribe'"), main.indexOf("ipcMain.handle('hub:action'"))), '没校验窗口来源');
  ok(/raw\.length > 40 \* 1024 \* 1024/.test(main), '没有音频大小上限');
  // 2026-11-29：字幕窗优先常驻引擎，ext 先抽成变量再分别交给两条引擎。
  ok(/const ext = String\(req\?\.ext \?\? 'wav'\)/.test(main)
    && /transcribeBase64\(raw, \{ ext \}\)/.test(main), '没把音频交给本机转写');
  ok(!/writeFile[Sync]*\([^)]*(?:clip|wav)/.test(main.slice(main.indexOf("ipcMain.handle('asr:transcribe'"), main.indexOf("ipcMain.handle('hub:action'"))), '转写不该往项目落音频文件');
  ok(!/createServer|listen\(/.test(main.slice(main.indexOf("ipcMain.handle('asr:transcribe'"), main.indexOf("ipcMain.handle('hub:action'"))), '不该为转写新开监听');
  ok(/transcribeAudio: \(audio, ext\) => ipcRenderer\.invoke\('asr:transcribe'/.test(preload), 'preload 没暴露转写通道');
});

check('UI 装配：按钮显式开麦、采集中可见、结果填输入框、关面板即停', () => {
  ok(/id="asrBtn"/.test(html), '输入框旁缺语音转文字按钮');
  ok(html.indexOf('audio-source.js') < html.indexOf('pcm-wav.js') && html.indexOf('pcm-wav.js') < html.indexOf('app.js'), 'WAV 模块没在 app 前加载');
  ok(/#chat \.say-tools #asrBtn\.recording/.test(css), '采集中没有可见状态');
  ok(/asrBtn\?\.addEventListener\('click'/.test(app), '按钮没接点击');
  ok(/const ok = await startAudioCapture\(\)/.test(app), '没有显式开麦');
  ok(/LingxiAudio\.onPCM\(\(frame\) =>/.test(app) && /asrFrames\.push\(frame\.pcm\)/.test(app), '没有订阅 PCM 帧');
  ok(/ASR_MAX_FRAMES = 240/.test(app), '没有 60 秒上限');
  ok(/api\.transcribeAudio\?\.\(audio, 'wav'\)/.test(app), '没把 WAV 送转写');
  ok(/input\.value = \(input\.value \? input\.value \+ ' ' : ''\) \+ r\.text/.test(app), '结果没填入输入框');
  ok(/input\.focus\(\)/.test(app), '转写完没有把焦点交回输入框');
  ok(/stopAsrOnPanelClose\(\)/.test(app), '关对话面板没有停麦钩子');
});

check('关面板停麦不能打断 × 关闭：ASR 状态留在 initTheme 内，closeChat 走顶层钩子', () => {
  // 2026-11-28 回归：closeChat 曾直接引用 initTheme() 内的 asrRecording/asrBusy/toggleVoiceToText，
  // 模块作用域够不着 → Uncaught ReferenceError → api.panelClose('chat') 走不到 → 对话面板 × 失效。
  const closeChatFn = app.slice(app.indexOf('function closeChat()'), app.indexOf('function closeChat()') + 400);
  ok(/stopAsrOnPanelClose\(\)/.test(closeChatFn), 'closeChat 没走顶层停麦钩子');
  ok(!/asrRecording|asrBusy|toggleVoiceToText/.test(closeChatFn), 'closeChat 仍直接引用 initTheme 内的 ASR 局部量，会抛 ReferenceError 打断关闭');
  ok(/let stopAsrOnPanelClose = \(\) => \{\}/.test(app), '模块顶层没有停麦钩子默认值');
  ok(/stopAsrOnPanelClose = \(\) => \{ if \(asrRecording && !asrBusy\) toggleVoiceToText\(\); \}/.test(app),
    'initTheme 里没有把停麦实现注入钩子');
});

check('不自动发送：转写只落输入框，不碰 chatCid / sendChat / hub.voice', () => {
  const seg = app.slice(app.indexOf('// —— 语音转文字（2026-11-28）——'), app.indexOf('const R = 32;'));
  ok(!/sendChat\(|chatCid|sendAction\?\.\('chat'|hub\.voice/.test(seg), '转写后自动发送了');
  ok(/不自动发送/.test(seg), '没有写明不自动发送的边界');
  ok(!/setInterval|onStatus|onEvent/.test(seg), '不该常驻监听');
});

const failed = results.filter((r) => !r.ok);
for (const r of results) console.log(`${r.ok ? '✓' : '✗'} ${r.name}${r.error ? `\n    ${r.error.split('\n')[0]}` : ''}`);
console.log(`\n${results.length - failed.length}/${results.length} 通过`);
process.exit(failed.length ? 1 : 0);
