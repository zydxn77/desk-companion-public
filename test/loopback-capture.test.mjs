// 系统声音 Loopback 采集（冒险岛走默认扬声器、不进 VM 时的字幕采声源）。
// 覆盖三块：① Python 采集脚本协议与采样率转换（静态 + 纯函数）；
//          ② 主进程 loopback-capture 模块的单飞/行协议/清理（假 spawn）；
//          ③ 主进程 IPC / preload / 字幕窗 UI 的接线（静态契约）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { EventEmitter } from 'node:events';
import { makeLoopbackCapture } from '../shell/loopback-capture.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => readFileSync(path.join(ROOT, p), 'utf8');
const py = read('hub/asr/loopback_capture.py');
const main = read('shell/main.js');
const capPreload = read('shell/captions-preload.cjs');
const capJs = read('shell/ui/captions.js');
const capHtml = read('shell/ui/captions.html');

// ── ① Python 采集脚本 ─────────────────────────────────────────
test('loopback.py：用 pyaudiowpatch 采默认输出 loopback，16k mono 输出', () => {
  assert.ok(/import pyaudiowpatch/.test(py), '必须用 pyaudiowpatch 才能枚举 [Loopback] 端点');
  assert.ok(/get_loopback_device_info_generator/.test(py), '应枚举 loopback 端点');
  assert.ok(/defaultOutputDevice/.test(py), '默认应匹配系统默认输出对应的 loopback');
  assert.ok(/TARGET_RATE\s*=\s*16000/.test(py), '目标采样率必须 16k');
  assert.ok(/resample_mono/.test(py) && /np\.interp/.test(py), '要有重采样（48k→16k）');
  assert.ok(/mean\(axis=1\)/.test(py), '多声道要降成 mono');
});

test('loopback.py：行协议 ready/pcm/error/fatal + stdin stop 优雅退出', () => {
  for (const t of ['ready', 'pcm', 'error', 'fatal']) {
    assert.ok(new RegExp(`"t":\\s*"${t}"`).test(py) || py.includes(`'t': '${t}'`) || py.includes(`"t": "${t}"`), `缺 ${t} 事件`);
  }
  assert.ok(/cmd.*stop/.test(py), '要支持 stdin stop 命令');
  assert.ok(/threading\.Thread/.test(py), 'stdin 监听要在独立线程，不阻塞采集');
  assert.ok(/FRAME_SAMPLES\s*=\s*TARGET_RATE\s*\*\s*FRAME_MS/.test(py), '帧长由 16k × 帧时长推出');
  assert.ok(/exception_on_overflow=False/.test(py), '读块溢出不能中断采集');
});

test('loopback.py：0x8889000A（独占未关）要给明确回执', () => {
  assert.ok(/0x8889000A/.test(py), 'fatal 要提示独占未关这个最常见原因');
  assert.ok(/独占/.test(py), '错误信息要有中文可操作提示');
});

// ── ② 主进程 loopback-capture 模块 ────────────────────────────
function fakeSpawnFactory(emitter) {
  return (args, opts) => {
    emitter.args = args;
    emitter.opts = opts;
    const c = new EventEmitter();
    c.stdout = new EventEmitter();
    c.stdout.setEncoding = () => {};
    c.stdin = { write() { return true; }, end() {} };
    c.killed = false;
    c.kill = () => { c.killed = true; };
    emitter.emit('child', c, args);
    return c;
  };
}

test('loopback-capture：ready → pcm 帧转发，start 单飞', async () => {
  const bus = new EventEmitter();
  const frames = [];
  const statuses = [];
  let children = 0;
  bus.on('child', (c) => {
    children++;
    setImmediate(() => {
      c.stdout.emit('data', `${JSON.stringify({ t: 'ready', device: '扬声器 (Realtek) [Loopback]', index: 62, rate: 48000, channels: 2, outRate: 16000 })}\n`);
      c.stdout.emit('data', `${JSON.stringify({ t: 'pcm', audio: 'AQI=' })}\n${JSON.stringify({ t: 'pcm', audio: 'AgM=' })}\n`);
    });
  });
  const cap = makeLoopbackCapture({
    spawnFn: fakeSpawnFactory(bus),
    onPCM: (a) => frames.push(a),
    onStatus: (s) => statuses.push(s.state),
    config: { startTimeoutMs: 1000 },
  });
  const r1 = cap.start();
  const r2 = cap.start();   // 单飞：第二次不应再 spawn
  assert.equal(await r1, true);
  assert.equal(await r2, true);
  assert.equal(children, 1, '并发 start 只能有一个子进程');
  assert.deepEqual(frames, ['AQI=', 'AgM=']);
  assert.ok(statuses.includes('ready'));
  await cap.stop();
});

test('loopback-capture：fatal 立即收口 start（不等超时），不残留子进程', async () => {
  const bus = new EventEmitter();
  let child = null;
  bus.on('child', (c) => {
    child = c;
    setImmediate(() => c.stdout.emit('data', `${JSON.stringify({ t: 'fatal', error: '独占未关' })}\n`));
  });
  const statuses = [];
  const cap = makeLoopbackCapture({
    spawnFn: fakeSpawnFactory(bus),
    onStatus: (s) => statuses.push(s.state),
    config: { startTimeoutMs: 3000 },
  });
  const t0 = Date.now();
  const ok = await cap.start();
  assert.equal(ok, false);
  assert.ok(Date.now() - t0 < 1500, 'fatal 应立即 reject，不等 3s 超时');
  assert.ok(statuses.includes('fatal'));
  assert.equal(cap.stats().running, false);
  assert.equal(child.killed, true, 'fatal 要 kill 子进程');
});

test('loopback-capture：stop 发 stop 命令且状态归零', async () => {
  const bus = new EventEmitter();
  let wrote = '';
  bus.on('child', (c) => {
    c.stdin.write = (s) => { wrote = s; return true; };
    setImmediate(() => c.stdout.emit('data', `${JSON.stringify({ t: 'ready', device: 'X' })}\n`));
  });
  const cap = makeLoopbackCapture({ spawnFn: fakeSpawnFactory(bus), config: { startTimeoutMs: 1000 } });
  assert.equal(await cap.start(), true);
  assert.equal(await cap.stop(), true);
  assert.ok(/"cmd":"stop"/.test(wrote), 'stop 要给 Python 发 stop 命令');
  assert.equal(cap.stats().running, false);
});

test('loopback-capture：指定 input-device 时透传 --input-device', async () => {
  const bus = new EventEmitter();
  let gotArgs = null;
  bus.on('child', (_c, args) => { gotArgs = args; });
  const cap = makeLoopbackCapture({
    spawnFn: fakeSpawnFactory(bus),
    config: { inputDevice: 62, startTimeoutMs: 300 },
  });
  cap.start();
  await new Promise((r) => setImmediate(r));
  assert.ok(gotArgs.includes('--input-device'), '缺 --input-device 参数');
  assert.ok(gotArgs.includes('62'), '设备 index 没透传');
  await cap.stop();
});

// ── ③ 接线静态契约 ───────────────────────────────────────────
test('主进程：loopback 子进程 spawn 管理 + IPC start/stop + 退出清理', () => {
  assert.ok(/from '\.\/loopback-capture\.js'/.test(main), '没引入 loopback 模块');
  assert.ok(/getLoopbackCapture\(\)/.test(main), '缺 loopback 单例管理');
  assert.ok(main.includes("'caption:loopback-start'"), '缺 start IPC');
  assert.ok(main.includes("'caption:loopback-stop'"), '缺 stop IPC');
  assert.ok(/caption:loopback-pcm/.test(main), '缺 PCM 转发频道');
  assert.ok(/isCaptionsSender\(event\)/.test(main), 'IPC 必须有字幕窗来源校验');
  assert.ok(/loopbackCapture\?\.stop\(\)/.test(main), '退出时必须收掉 loopback 子进程');
});

test('preload：暴露 loopback 四个具名函数，不漏 ipcRenderer', () => {
  for (const k of ['loopbackStart', 'loopbackStop', 'onLoopbackPCM', 'onLoopbackStatus']) {
    assert.ok(capPreload.includes(`${k}:`), `preload 应暴露 ${k}`);
  }
  assert.ok(/ipcRenderer\.invoke\('caption:loopback-start'/.test(capPreload));
  assert.ok(/ipcRenderer\.send\('caption:loopback-stop'/.test(capPreload));
  assert.ok(!/exposeInMainWorld\([^,]+,\s*ipcRenderer/.test(capPreload), '不能整只漏 ipcRenderer');
});

test('字幕窗：loopback 选项 + 源切换 + 复用现有 VAD/partial 链路', () => {
  assert.ok(capHtml.includes('id="loopback"'), '缺系统声按钮');
  assert.ok(/captionSourceModeV2/.test(capJs) && /localStorage/.test(capJs), '源模式要持久化（新 key）');
  assert.ok(/createLoopbackSource/.test(capJs), '缺 loopback 源适配器');
  assert.ok(/sourceMode === 'loopback'/.test(capJs), '缺模式判断');
  assert.ok(/api\.loopbackStart/.test(capJs) && /api\.onLoopbackPCM/.test(capJs), '字幕窗要接 preload API');
  // loopback 帧必须喂进现有链路：onPCM → updateLevel / asrStreamFeed / vad.feed
  assert.ok(/offPCM = source\.onPCM/.test(capJs), '仍走统一的 onPCM 订阅');
  assert.ok(/api\.asrStreamFeed\?\.\(PW\.toPcmBase64\(pcm\)\)/.test(capJs), 'loopback 帧也要喂给流式 ASR');
  assert.ok(/vad\.feed\(frame\)/.test(capJs), 'loopback 帧也要走 VAD 断句');
  // 互斥：loopback 模式下忽略 VM 总线切换、找声音无效、设备下拉禁用
  assert.ok(/if \(sourceMode === 'loopback'\) return;/.test(capJs), 'loopback 模式应忽略 onUseBus 改道');
  assert.ok(/deviceSel\.disabled = loopback/.test(capJs), 'loopback 模式禁用设备下拉');
  // atob 解码 Int16（little-endian）
  assert.ok(/atob\(/.test(capJs) && /Int16Array/.test(capJs), '要解码 base64 成 Int16 帧');
});
