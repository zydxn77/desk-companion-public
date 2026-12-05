import { readAppSource } from './_app-source.mjs';
// 2026-11-25：语音输出设备 —— 让灵溪的话单独走虚拟声卡（如 VoiceMeeter Input → 游戏语音）。
// 覆盖：UI 接线 + 只作用于 TTS 语音（提示音不改道）+ setSinkId 失败回退 + 持久化。
import { readFileSync } from 'node:fs';
import path from 'node:path';

const results = [];
async function check(name, fn) {
  try { await fn(); results.push({ ok: true, name }); }
  catch (err) { results.push({ ok: false, name, error: String(err?.stack ?? err) }); }
}
const ok = (c, w) => { if (!c) throw new Error(w); };

const html = readFileSync(path.resolve('shell/ui/index.html'), 'utf8');
const app = readAppSource();
const css = readFileSync(path.resolve('shell/ui/style.css'), 'utf8');

await check('UI：「语音输出」收进「其他」一级清单 + 设备选择浮层', () => {
  // 2026-12-01：按用户要求从设置行移到「其他」里
  ok(/\{ key: 'audioOut', label: '语音输出', setting: 'audioOut' \}/.test(app), '「其他」缺语音输出行');
  ok(/entry\.row\.setting === 'audioOut'[\s\S]{0,120}openAudioOutEditor\(\)/.test(app), '语音输出没打开设备浮层');
  ok(/id="audioOutEditor"/.test(html), '缺设备选择浮层');
  ok(/id="audioOutList"/.test(html), '缺设备列表容器');
  ok(/id="audioOutTest"/.test(html), '缺试听按钮');
  ok(/#audioOutEditor\.on \{ display: flex; \}/.test(css), '浮层没有显示样式');
});

await check('枚举输出设备：enumerateDevices + audiooutput 过滤 + 系统默认项', () => {
  ok(/navigator\.mediaDevices\.enumerateDevices\(\)/.test(app), '没枚举媒体设备');
  ok(/d\.kind === 'audiooutput'/.test(app), '没过滤输出设备');
  ok(/系统默认（跟电脑声音一起）/.test(app), '缺「系统默认」选项');
});

await check('状态持久化：写入并恢复 voiceSinkId', () => {
  ok(/localStorage\.getItem\('voiceSinkId'\)/.test(app), '没读取存档设备');
  ok(/localStorage\.setItem\('voiceSinkId', voiceSinkId\)/.test(app), '没保存设备选择');
  ok(/localStorage\.setItem\('voiceSinkLabel', voiceSinkLabel\)/.test(app), '没保存设备别名');
});

await check('核心：setSinkId 应用 + 失败自动回退，不会没声音', () => {
  ok(/async function applyVoiceSink\(a\)/.test(app), '缺 applyVoiceSink');
  ok(/a\.setSinkId\(voiceSinkId\)/.test(app), '没给音频元素设输出设备');
  ok(/typeof a\.setSinkId !== 'function'/.test(app), '没挡住老浏览器');
  ok(/catch \(err\)/.test(app) && /warnSink\(err\)/.test(app), 'setSinkId 失败没兜底');
  ok(/function warnSink\(err\)/.test(app) && /现在走系统默认/.test(app), '改道失败没有可见提示');
  ok(/const result = \{ ok: got === voiceSinkId/.test(app), '没读回确认实际生效设备');
  ok(/lastSinkResult/.test(app.slice(app.indexOf('audioOutTest'), app.indexOf('audioOutTest') + 700)), '试听按钮没播报改道结论');
});

await check('试听：只读真实 setSinkId 回执，跨窗读回，别名设备不列出', () => {
  const probe = app.slice(app.indexOf("getElementById('audioOutTest')"), app.indexOf('// —— 设置：语音输出走专门浮层'));
  ok(/voiceProbeAt/.test(probe) && /voiceProbeResult/.test(probe), '试听没写/读跨窗回执时间戳');
  ok(/Number\(got\.ts\) >= probeAt/.test(probe), '试听可能读到上一次的旧回执');
  ok(/没切到/.test(probe) && /现在走系统默认/.test(probe), '切设备失败没有解释「哪个通道都听得到」');
  ok(/onSinkResult: \(r\) => recordSinkResult\(r\)/.test(app), '无缝引擎回执没接进试听');
  const voice = app.slice(app.indexOf('function playVoice('), app.indexOf('function drainVoice('));
  ok(/if \(!shouldPlayVoice\(\)\) return/.test(voice), 'TTS 没有单窗租约，会双份出声或手势窗静默');
  ok(/function shouldPlayVoice/.test(app) && /voiceOwner/.test(app) && /15000/.test(app), '缺最近手势窗租约（15 秒）');
  ok(app.includes("!/^(default|communications)\\b/i.test"), '没过滤 Default / Communications 别名');
});

await check('隔离：只有 TTS 语音改道，提示音/老录音不进虚拟声卡', () => {
  // 流式 playVoice 的 Audio 必定 applyVoiceSink
  const flow = app.slice(app.indexOf('function drainVoice()'), app.indexOf('function playFile('));
  ok(/applyVoiceSink\(a\)/.test(flow), '流式语音没改道');
  // 2026-11-27 句尾回音修复：切设备必须 await 完再 play，且打断时作废在途起播
  ok(/await applyVoiceSink\(a\)/.test(flow) && /await a\.play\(\)/.test(flow), '切设备没串行在 play 之前（句尾回音根因）');
  ok(flow.indexOf('await applyVoiceSink(a)') < flow.indexOf('await a.play()'), 'play 在切设备完成前就开播');
  ok(/voicePlayGen\+\+/.test(app) && /gen !== voicePlayGen/.test(flow), '打断时没有作废在途起播');
  // 2026-11-27 句中停顿根治：播当前块时预加载下一块，播完接已加载 Audio
  ok(/peek\(\)/.test(readFileSync(path.resolve('shell/ui/voice-queue.js'), 'utf8')), '队列缺 peek（无法预加载下一块）');
  ok(/function preloadNext\(\)/.test(app) && /vq\.peek\(\)/.test(app), '没有预加载下一块');
  ok(/a\.preload = 'auto'/.test(app) && /a\.load\(\)/.test(app), 'Audio 没提前 load，仍会重新解码');
  ok(/preloadedChunk\.rel === item\.rel/.test(flow), '预加载块没被复用');
  // 非流式 playFile 里只有 voice-dyn/ 才改道
  const file = app.slice(app.indexOf('function playFile('), app.indexOf('function pickClip('));
  ok(/rel\.startsWith\('voice-dyn\/'\)\) applyVoiceSink\(a\)/.test(file), 'playFile 没限定只有 TTS 语音改道');
  ok(!/a\.volume = volume;\s*\n\s*applyVoiceSink\(a\)/.test(file), '音效也被改道了（不该）');
});

await check('来源可信：设备 id 用的是 enumerateDevices 的 deviceId', () => {
  ok(/btn\.dataset\.id = o\.id/.test(app), '选项没带 deviceId');
  ok(/voiceSinkId = o\.id/.test(app), '选中没写入 deviceId');
  ok(/id: d\.deviceId/.test(app), '枚举项没用真实 deviceId');
});

const pass = results.filter((r) => r.ok).length;
for (const r of results) {
  if (!r.ok) console.error(`FAIL ${r.name}\n${r.error}`);
}
console.log(`tts-audio-output: ${pass}/${results.length} 通过`);
process.exit(pass === results.length ? 0 : 1);
