// 语音播放队列单测（2026-11-26 定稿）。
// 覆盖：逐句入队/取句/游标清空、流式多句连排、直接打断清空不续播。
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
require('../shell/ui/voice-queue.js');
// IIFE 把状态机挂在 window/globalThis 上；Node 里 require 只为执行这段脚本。
const { createVoiceQueue } = globalThis.VoiceQueue;

test('正常播放：入队、取句、游标清空', () => {
  const q = createVoiceQueue();
  q.enqueue({ rel: 'a.wav' });
  q.enqueue({ rel: 'b.wav' });
  assert.equal(q.pending(), 2);
  assert.deepEqual(q.take(), { rel: 'a.wav' });
  assert.equal(q.pending(), 1);
  assert.equal(q.snapshot().current.rel, 'a.wav');
  q.endCurrent();
  assert.equal(q.isEmpty(), false);   // b 还在队里
  q.take();
  q.endCurrent();
  assert.equal(q.isEmpty(), true);
});

test('peek 预加载：看下一项不动队列，取出的正是 peek 到的那项', () => {
  const q = createVoiceQueue();
  q.enqueue({ rel: 'a.wav' });
  q.enqueue({ rel: 'b.wav' });
  assert.deepEqual(q.peek(), { rel: 'a.wav' });   // peek 看队列头，不消费
  assert.equal(q.pending(), 2);
  assert.deepEqual(q.take(), { rel: 'a.wav' });   // 播走当前块
  assert.deepEqual(q.peek(), { rel: 'b.wav' });   // 剩余的队列头就是「下一块」
  q.enqueue({ rel: 'c.wav' });
  assert.deepEqual(q.peek(), { rel: 'b.wav' });   // peek 仍不消费
  assert.equal(q.pending(), 2);
});

test('流式多句连排：一句接一句，不丢中间句', () => {
  const q = createVoiceQueue();
  for (const rel of ['a.wav', 'b.wav', 'c.wav']) q.enqueue({ rel });
  const got = [];
  while (!q.isEmpty()) {
    const item = q.take();
    if (!item) break;
    got.push(item.rel);
    q.endCurrent();
  }
  assert.deepEqual(got, ['a.wav', 'b.wav', 'c.wav']);
});

test('直接打断（按住 F3 / 他开口 / 按停止）：clear 清空队列和游标，不续播', () => {
  const q = createVoiceQueue();
  q.enqueue({ rel: 'a.wav' });
  q.take();
  q.enqueue({ rel: 'b.wav' });
  q.clear();
  assert.equal(q.isEmpty(), true);
  assert.equal(q.pending(), 0);
  assert.equal(q.snapshot().current, null);
  assert.equal(q.take(), null);   // 没有隐藏断点会把原话吐回来
});

test('空队列 clear 不报错', () => {
  const q = createVoiceQueue();
  q.clear();
  assert.equal(q.isEmpty(), true);
  assert.equal(q.take(), null);
});

test('enqueue 返回 true，兼容旧调用方', () => {
  const q = createVoiceQueue();
  assert.equal(q.enqueue({ rel: 'a.wav' }), true);
});
