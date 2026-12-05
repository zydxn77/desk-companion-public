import { readAppSource } from './_app-source.mjs';
// 2026-12-04：两件事 —— 历史回放整句一次播（不流式）；信息卡「语音」格显在线状态。
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { concatWavBuffers, readWavInfo } from '../shell/replay-wav.js';

const results = [];
async function check(name, fn) {
  try { await fn(); results.push({ ok: true, name }); }
  catch (err) { results.push({ ok: false, name, error: String(err?.stack ?? err) }); }
}
const ok = (c, w) => { if (!c) throw new Error(w); };
const eq = (a, b, w) => {
  if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${w}: 期望 ${JSON.stringify(b)}，实际 ${JSON.stringify(a)}`);
};
const read = (p) => readFileSync(path.resolve(p), 'utf8');

/** 造一块标准 44 字节头 wav（32k/mono/16bit），data 是一串递增字节 */
function block(bytes, { sampleRate = 32000, channels = 1, bits = 16 } = {}) {
  const data = Buffer.from(bytes);
  const b = Buffer.alloc(44 + data.length);
  b.write('RIFF', 0, 'ascii'); b.writeUInt32LE(36 + data.length, 4);
  b.write('WAVE', 8, 'ascii'); b.write('fmt ', 12, 'ascii');
  b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20);
  b.writeUInt16LE(channels, 22); b.writeUInt32LE(sampleRate, 24);
  b.writeUInt32LE(sampleRate * channels * (bits / 8), 28);
  b.writeUInt16LE(channels * (bits / 8), 32); b.writeUInt16LE(bits, 34);
  b.write('data', 36, 'ascii'); b.writeUInt32LE(data.length, 40);
  data.copy(b, 44);
  return b;
}

await check('两块同格式 wav 拼成整句：头正确、PCM 按原顺序接上', () => {
  const a = block([1, 2, 3, 4]);
  const b = block([5, 6, 7, 8]);
  const merged = concatWavBuffers([a, b]);
  ok(Buffer.isBuffer(merged), '应拼出 wav');
  eq(merged.length, 44 + 8, '长度=头+两段 data');
  eq(readWavInfo(merged)?.sampleRate, 32000, '采样率保持');
  eq([...merged.subarray(44)], [1, 2, 3, 4, 5, 6, 7, 8], '数据顺序');
  eq(merged.readUInt32LE(40), 8, 'data 长度字段');
  eq(merged.readUInt32LE(4), 44, 'RIFF 长度字段');
});

await check('单块原样返回；拼不了（格式不一/坏数据/空）返回 null', () => {
  const a = block([1, 2]);
  ok(concatWavBuffers([a]) === a, '单块不应重编码');
  eq(concatWavBuffers([]), null, '空数组');
  eq(concatWavBuffers([a, block([3, 4], { sampleRate: 16000 })]), null, '采样率不同不能硬拼');
  eq(concatWavBuffers([a, block([3, 4], { channels: 2 })]), null, '声道不同不能硬拼');
  eq(concatWavBuffers([a, Buffer.from('not a wav')]), null, '坏数据不能硬拼');
  eq([...concatWavBuffers([a, block([])]).subarray(44)], [1, 2], '空块不贡献数据，但仍能拼');
});

await check('主进程回放：先合并再送，只有一块时照旧', () => {
  const main = read('shell/main.js');
  ok(/concatWavBuffers\(bufs\)/.test(main), '回放没拼块');
  ok(/let playFiles = files;/.test(main), '没准备退回逐块');
  ok(/replay-\$\{e\.index\}\.wav/.test(main), '整句回放文件没固定名（会越攒越多）');
  ok(/catch \{ \/\* 块被清了\/读不到：退回逐块播/.test(main), '读不到块时没退回');
  ok(/files: playFiles/.test(main), '送出去的还是老 files');
});

await check('主进程回放：一条语音只播最近一次发声，不倒出整条历史', () => {
  const main = read('shell/main.js');
  const seg = main.slice(main.indexOf("ipcMain.on('voice:replay'"), main.indexOf("ipcMain.on('voice:replay'") + 500);
  ok(/playVoiceEntry\(entries\[entries\.length - 1\]\)/.test(seg), '没取最后一段发声');
  ok(!/for \(const e of entries\)/.test(seg), '还在遍历整条历史（会连播多段）');
});

await check('渲染层回放：先打断当前播放再播，避免排进共享游标', () => {
  const app = readAppSource();
  const seg = app.slice(app.indexOf('api.onVoiceReplay'), app.indexOf('api.onVoiceReplay') + 700);
  ok(/stopSpeaking\(\)/.test(seg), '回放前没打断当前播放');
  const stopIdx = seg.indexOf('stopSpeaking()');
  const playIdx = seg.indexOf('playVoice(');
  ok(stopIdx >= 0 && playIdx > stopIdx, '打断必须发生在播放之前');
});

await check('信息卡语音格：读 tts.state，online 翻成中文，端口留在悬停', () => {
  const app = readAppSource();
  ok(/: id === 'voice\.impl'\s*\n\s*\/\/ 2026-12-04/.test(app), '分支 id 还是写错的 voice');
  ok(!/: id === 'voice'\s*$/m.test(app.slice(app.indexOf('function renderCard'), app.indexOf('function renderCard') + 3500)), '旧的死分支还在');
  ok(/const st = view\.metrics\.get\('tts\.state'\)/.test(app), '没读后台状态');
  ok(/raw === 'online' \? '在线'/.test(app), 'online 没翻中文');
  ok(/impl\?\.label \?\? '语音'/.test(app), '端口全称没留在 label');
});

await check('信息卡语音格：状态后带引擎版本（GSV-Lite v2 / Genie 轻量）', () => {
  const app = readAppSource();
  const seg = app.slice(app.indexOf("id === 'voice.impl'"), app.indexOf("id === 'voice.impl'") + 1400);
  ok(/const engine = view\.metrics\.get\('voice\.engine'\)/.test(seg), '没读引擎指标');
  ok(/GSV-Lite v2/.test(seg), 'GSVI 没映射到底模版本');
  ok(/Genie 轻量/.test(seg), 'Genie 版本文案缺了');
  ok(/value: ver \? `\$\{state\} · \$\{ver\}` : state/.test(seg), '版本没拼进显示值');
  // 指标原值不能被改：设置项靠 /GSVI/ 认当前引擎
  ok(/label: engineRaw \? `\$\{impl\?\.label \?\? '语音'\} · \$\{engineRaw\}`/.test(seg), '引擎原值没留给用户看');
});

await check('队友关→代说：播放端实时读设备，不靠窗口加载时的旧内存', () => {
  const app = readAppSource();
  // 引擎注入：必须实时读 localStorage，否则另一个窗关队友后，出声窗仍往虚拟声卡送
  const deps = app.slice(app.indexOf('gaplessEngine = window.VoiceGapless.createGapless'), app.indexOf('gaplessEngine = window.VoiceGapless.createGapless') + 1100);
  ok(/getSinkId: \(\) => localStorage\.getItem\('voiceSinkId'\) \|\| ''/.test(deps), '主路没有实时读输出设备');
  ok(/getMonitorSinkId: \(\) => \(localStorage\.getItem\('teamMonitor'\) === 'on' \? '' : null\)/.test(deps), '本地监听没实时读持久化开关');
  ok(/getTeamGain: \(\) => \(localStorage\.getItem\('teamMonitor'\)/.test(deps), '队友音量没跟着持久化开关走');
  ok(!/getSinkId: \(\) => voiceSinkId,/.test(deps), '还在用旧的内存 voiceSinkId');
  // 旧逐块路径同样要实时读
  const ap = app.slice(app.indexOf('async function applyVoiceSink'), app.indexOf('async function applyVoiceSink') + 700);
  ok(/const wantSink = localStorage\.getItem\('voiceSinkId'\) \|\| ''/.test(ap), '旧播放路径没实时读设备');
});

await check('队友本地监听开关持久化 + 跨窗同步', () => {
  const app = readAppSource();
  ok(/let teamMonitorOn = localStorage\.getItem\('teamMonitor'\) === 'on'/.test(app), '监听开关没从本地存储初始化');
  ok(/function setTeamMonitor\(on\)[\s\S]{0,220}localStorage\.setItem\('teamMonitor'/.test(app), '没持久化监听开关');
  ok(!/^\s*teamMonitorOn = (true|false);/m.test(app.replace(/function setTeamMonitor[\s\S]*?\n}/, '')), '还有绕过持久化的裸赋值');
  const stAt = app.lastIndexOf("window.addEventListener('storage'");
  const st = app.slice(stAt, stAt + 1400);
  ok(/e\.key === 'voiceSinkId' \|\| e\.key === 'voiceSinkLabel'/.test(st), '设备切换没跨窗同步');
  ok(/e\.key === 'teamMonitor'/.test(st), '监听开关没跨窗同步');
  ok(/gaplessEngine\?\.invalidateSink\?\.\(\)/.test(st), '跨窗切换后没让引擎重切设备');
});

const failed = results.filter((r) => !r.ok);
for (const r of results) console.log(`${r.ok ? '✓' : '✗'} ${r.name}${r.ok ? '' : `\n  ${r.error}`}`);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
if (failed.length) process.exitCode = 1;
