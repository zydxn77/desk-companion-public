import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
require('../shell/ui/vad.js');
const Vad = globalThis.Vad;

const SAMPLES = 4096;                       // 16k / 256ms 一帧
const frame = (amp) => Int16Array.from({ length: SAMPLES }, (_, i) => Math.round(amp * Math.sin(i / 8)));
const SILENT = frame(0);
const VOICE = frame(2000);                  // RMS ≈ 1400 > 300

test('rms：静音为 0，声音为正', () => {
  assert.equal(Vad.rms(SILENT), 0);
  assert.ok(Vad.rms(VOICE) > 300);
  assert.equal(Vad.rms(null), 0);
});

test('说话 → 连续静音 800ms → 断一句', () => {
  const utterances = [];
  let clock = 1000;
  const vad = Vad.createVad({ onUtterance: (f, info) => utterances.push({ f, info }), now: () => clock });
  vad.feed(VOICE, 0);
  vad.feed(VOICE, 256);
  vad.feed(VOICE, 512);
  assert.equal(utterances.length, 0, '还在说话，不该断');
  vad.feed(SILENT, 768);    // 静音 256ms
  vad.feed(SILENT, 1024);   // 512ms
  assert.equal(utterances.length, 0, '静音不够 800ms');
  vad.feed(SILENT, 1280);   // 768ms
  vad.feed(SILENT, 1536);   // 1024ms ≥ 800
  assert.equal(utterances.length, 1, '该断一句');
  assert.equal(utterances[0].f.length, 3, '断出来的帧数正确');
  assert.equal(vad.speaking, false);
});

test('太短的 cough 被丢，不算一句；onDrop 通知上游清流式状态', () => {
  let clock = 0;
  const utterances = [];
  let drops = 0;
  const vad = Vad.createVad({
    onUtterance: (f) => utterances.push(f),
    onDrop: () => { drops += 1; },
    now: () => clock,
    minSpeechMs: 350,
  });
  vad.feed(VOICE, 0);       // 200ms 就停
  vad.feed(SILENT, 256);
  vad.feed(SILENT, 512);
  vad.feed(SILENT, 768);
  vad.feed(SILENT, 1024);
  assert.equal(utterances.length, 0, '短于 350ms 不该出句');
  assert.equal(drops, 1, '丢帧要通知流式端 reset，避免并进下一句');
});

test('不限总时长：连说 3 分钟不断，每句独立断', () => {
  let clock = 0;
  const utterances = [];
  const vad = Vad.createVad({ onUtterance: (f) => utterances.push(f), now: () => clock });
  // 模拟 3 分钟：10 句，每句 768ms 话 + 1.28s 静音
  for (let i = 0; i < 10; i++) {
    for (let v = 0; v < 3; v++) { vad.feed(VOICE, clock); clock += 256; }
    for (let s = 0; s < 5; s++) { vad.feed(SILENT, clock); clock += 256; }
  }
  assert.equal(utterances.length, 10, '10 句各断一次，总时长 3 分钟无上限');
});

test('她说话时 setMuted(true)：丢掉攒着的半句，期间不收帧', () => {
  const utterances = [];
  const vad = Vad.createVad({ onUtterance: (f) => utterances.push(f) });
  vad.feed(VOICE, 0);
  vad.feed(VOICE, 256);
  assert.equal(vad.pendingFrames, 2);
  vad.setMuted(true);
  assert.equal(vad.pendingFrames, 0, '屏蔽时清掉半句');
  assert.equal(vad.speaking, false);
  vad.feed(VOICE, 512);     // 屏蔽期间的队友话也丢
  assert.equal(vad.pendingFrames, 0);
  vad.setMuted(false);
  vad.feed(VOICE, 768);     // 恢复后重新收
  assert.equal(vad.pendingFrames, 1);
});

test('单句超长强制断（防内存爆），断完继续听下一句', () => {
  let clock = 0;
  const utterances = [];
  const vad = Vad.createVad({
    onUtterance: (f, info) => utterances.push({ n: f.length, force: info.durationMs }),
    now: () => clock, maxUtteranceMs: 1000, minSpeechMs: 0,
  });
  for (let i = 0; i < 8; i++) { vad.feed(VOICE, clock); clock += 256; }
  assert.ok(utterances.length >= 1, '2 秒连续说话至少强制断一次');
  vad.feed(SILENT, clock); clock += 256;
  for (let s = 0; s < 5; s++) { vad.feed(SILENT, clock); clock += 256; }
  assert.ok(utterances.length >= 2, '收尾再断一次');
});

test('end() 收尾吐出半句并重置', () => {
  const utterances = [];
  const vad = Vad.createVad({ onUtterance: (f) => utterances.push(f), minSpeechMs: 0 });
  vad.feed(VOICE, 0);
  vad.feed(VOICE, 256);
  vad.end();
  assert.equal(utterances.length, 1);
  assert.equal(utterances[0].length, 2);
  assert.equal(vad.pendingFrames, 0);
});
