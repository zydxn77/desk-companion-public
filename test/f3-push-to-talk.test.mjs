import { readAppSource } from './_app-source.mjs';
// F3 按住直接停播（2026-11-26 最终定）。
// 语义：按住 F3 = 停当前语音、清空队列；松开 = 不做事。不弹打字栏、不录音、不续播。
// 覆盖：reader 的 down/up 边沿解析、ready、坏行不误触发、PS 轮询参数，
//       以及 UI/main 源码里确实没有断点/门闸/打字栏/录音残留。
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { makeF3Reader } = await import('../shell/f3-reader.js');

// 用假 spawn 喂 PowerShell 的 stdout 行，验证事件解析
function fakeSpawn(lines) {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stdout.setEncoding = () => {};
  child.stderr = new EventEmitter();
  child.stderr.setEncoding = () => {};
  child.stdin = { write() {}, end() {} };
  child.kill = () => {};
  const emit = () => { for (const l of lines) child.stdout.emit('data', l + '\n'); };
  return { spawn: () => child, emit, child };
}

test('reader：ready / down / up 正确解析', () => {
  const fx = fakeSpawn([]);
  const events = [];
  const r = makeF3Reader({
    spawn: fx.spawn,
    log: () => {},
    onDown: () => events.push('down'),
    onUp: () => events.push('up'),
  });
  fx.emit();  // 先空，建立监听
  fx.child.stdout.emit('data', '{"type":"ready"}\n');
  fx.child.stdout.emit('data', '{"type":"down","key":"F3"}\n');
  fx.child.stdout.emit('data', '{"type":"up","key":"F3"}\n');
  assert.equal(r.ready(), true);
  assert.deepEqual(events, ['down', 'up']);
  r.close();
});

test('reader：坏行/其他事件不误触发', () => {
  const fx = fakeSpawn([]);
  const events = [];
  const r = makeF3Reader({
    spawn: fx.spawn,
    log: () => {},
    onDown: () => events.push('down'),
    onUp: () => events.push('up'),
  });
  fx.child.stdout.emit('data', 'not json\n');
  fx.child.stdout.emit('data', '{"type":"selection","text":"x"}\n');
  fx.child.stdout.emit('data', '\n');
  assert.deepEqual(events, []);
  r.close();
});

test('PS 脚本：用 VK_F3(0x70) 的 0x8000 位判按下，40ms 轮询', () => {
  const src = require('node:fs').readFileSync(new URL('../shell/f3-reader.js', import.meta.url), 'utf8');
  assert.match(src, /GetAsyncKeyState/, '没用 GetAsyncKeyState');
  assert.match(src, /\$VK_F3\s*=\s*0x70/, 'VK_F3 不是 0x70');
  assert.match(src, /0x8000/, '没判最高位');
  assert.match(src, /\$down\s*-ne\s*\$held/, '没做边沿检测（会一直狂发 down）');
  assert.match(src, /Milliseconds\s+40/, '轮询间隔不是 40ms（25Hz）');
});

test('源码断言：app.js 按下 F3 直接 stopSpeaking，断点/门闸/打字栏/录音全拆干净', () => {
  const src = readAppSource();
  assert.match(src, /api\.onVoiceStart\?\.\(\(\) => stopSpeaking\(\)\)/, 'F3 按下没直接停播');
  assert.doesNotMatch(src, /pauseSpeakingForInsert/, '还留着断点函数');
  assert.doesNotMatch(src, /maybeResume/, '还留着续播门闸');
  assert.doesNotMatch(src, /f3Released/, '还留着松手门闸状态');
  assert.doesNotMatch(src, /quickInput\?\.\('show'\)/, '按下 F3 还在弹打字栏');
  assert.doesNotMatch(src, /navigator\.mediaDevices\.getUserMedia/, '录音逻辑没拆干净');
  assert.doesNotMatch(src, /hub\.voice/, '还在提交录音 hub.voice');
});

test('源码断言：main.js 只消费 F3 down，不再发 hub:voice-stop', () => {
  const src = require('node:fs').readFileSync(new URL('../shell/main.js', import.meta.url), 'utf8');
  assert.match(src, /onDown:.*hub:voice-start/, 'F3 down 没发给 UI');
  assert.doesNotMatch(src, /onUp:.*hub:voice-stop/, 'F3 up 还在发停播事件');
});
