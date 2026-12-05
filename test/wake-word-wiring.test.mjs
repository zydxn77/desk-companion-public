import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => readFileSync(path.join(ROOT, p), 'utf8');

const app = read('shell/ui/app.js');
const main = read('shell/main.js');
const preload = read('shell/preload.cjs');
const html = read('shell/ui/index.html');
const cfg = JSON.parse(read('config/hub.json'));

test('配置：wakeWord 默认关闭，参数齐全', () => {
  const w = cfg.voice?.wakeWord;
  assert.ok(w, 'voice.wakeWord 存在');
  assert.equal(w.enabled, false, '默认关闭，不常驻偷录');
  assert.deepEqual(w.words, ['灵溪', '灵犀', '零溪', 'lingxi']);
  assert.equal(w.confirmMs, 300);
  assert.equal(w.cooldownMs, 3000);
  assert.equal(w.listenMs, 30000);
  assert.equal(w.maxWaitMs, 6000);
  assert.equal(w.silenceRms, 120);
});

test('主进程：wake:config 只读本窗口，且有默认值兜底', () => {
  assert.ok(main.includes("ipcMain.handle('wake:config'"), '有 wake:config 接口');
  assert.ok(main.includes("fromAnyUi(event)"), '校验来源');
  assert.ok(main.includes("cfg?.voice?.wakeWord"), '读 voice.wakeWord');
  assert.ok(main.includes("w.enabled === true"), '默认关闭');
});

test('preload：暴露 getWakeConfig，不直接给 ipcRenderer', () => {
  assert.ok(preload.includes("getWakeConfig: () => ipcRenderer.invoke('wake:config')"));
  assert.ok(!preload.includes("exposeInMainWorld('desk', ipcRenderer"), '没有裸暴露');
});

test('主窗口 HTML：引入 wake-word.js 与 vad.js', () => {
  assert.ok(html.includes('src="wake-word.js"'));
  assert.ok(html.includes('src="vad.js"'));
});

test('app.js 链路：命中 → 停播 → 亮起 → 开麦 → VAD → 超时退回', () => {
  assert.ok(app.includes("const WK = window.WakeWord"), '接了判定模块');
  assert.ok(app.includes("stopSpeaking();"), '命中停播');
  assert.ok(app.includes("api.setPassthrough?.(false)"), '亮起（取消穿透）');
  assert.ok(app.includes("void toggleVoiceToText();"), '复用转文字链路开麦，不自动发送');
  assert.ok(app.includes("armWakeVad()"), 'VAD 断句');
  assert.ok(app.includes('wakeListenTimer = setTimeout'), '倾听超时兜底');
  assert.ok(app.includes('scheduleWakeResume('), '收尾后恢复监听');
});

test('app.js 边界：只在本机转写、不碰 F3/asrBtn/micBtn 原语义', () => {
  assert.ok(app.includes('api.transcribeAudio?.(audio'), '本机 ASR');
  assert.ok(app.includes("api.onVoiceStart?.(() => stopSpeaking())"), 'F3 原样');
  assert.ok(app.includes("asrBtn?.addEventListener('click'"), '转文字按钮原样');
  assert.ok(app.includes("micBtn?.addEventListener('click'"), '听我说按钮原样');
  assert.ok(app.includes('stopAsrOnPanelClose = () =>'), '关面板收尾');
});

test('app.js 隐私：静音不攒帧、有声才送、常驻可关', () => {
  assert.ok(app.includes('rms >= (wakeCfg.silenceRms'), '静音门控');
  assert.ok(app.includes('durationMs < 600'), '太短不送');
  assert.ok(app.includes('wakeDetector?.setArmed(false)'), '倾听期关闭检测');
  assert.ok(app.includes('!cfg?.ok || !cfg.enabled'), '配置关则不启动');
  assert.ok(app.includes('音频不落盘不上传'), '注释声明边界');
});
