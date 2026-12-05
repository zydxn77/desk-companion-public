import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
require('../shell/ui/wake-word.js');
const WakeWord = globalThis.WakeWord;

test('normalize：空白/标点/大小写不影响命中', () => {
  assert.equal(WakeWord.normalize('灵 溪'), '灵溪');
  assert.equal(WakeWord.normalize('灵溪！'), '灵溪');
  assert.equal(WakeWord.normalize('Ling Xi'), 'lingxi');
});

test('单次闪过不算唤醒：要连续喂到 confirmMs', () => {
  let t = 1000;
  const hits = [];
  const w = WakeWord.createWakeWord({ now: () => t, onWake: (e) => hits.push(e) });
  assert.equal(w.feed('灵溪'), false, '第一次只是 pending');
  t += 100;
  assert.equal(w.feed('灵溪'), false, '100ms 不够确认');
  t += 250;
  assert.equal(w.feed('灵溪'), true, '累计 350ms ≥ 300 才命中');
  assert.equal(hits.length, 1);
  assert.equal(hits[0].word, '灵溪');
});

test('没喊名字 / 别的词：pending 被清掉，不唤醒', () => {
  let t = 0;
  const hits = [];
  const w = WakeWord.createWakeWord({ now: () => t, onWake: (e) => hits.push(e) });
  w.feed('灵溪'); t += 100;
  w.feed('今天天气不错'); t += 500;
  assert.equal(w.feed('灵溪'), false, '中间断了要重新计时');
  t += 350;
  assert.equal(w.feed('灵溪'), true);
  assert.equal(hits.length, 1);
});

test('冷却期内连喊不重复触发', () => {
  let t = 0;
  let hits = 0;
  const w = WakeWord.createWakeWord({ now: () => t, onWake: () => { hits++; }, cooldownMs: 3000 });
  w.feed('灵溪'); t += 350; w.feed('灵溪');
  assert.equal(hits, 1);
  t += 100; w.feed('灵溪'); t += 350; w.feed('灵溪');
  assert.equal(hits, 1, '冷却没过，不触发');
  t += 3000; w.feed('灵溪'); t += 350; w.feed('灵溪');
  assert.equal(hits, 2, '冷却过了可以再次唤醒');
});

test('setArmed(false) 期间完全不响应，reset 清冷却', () => {
  let t = 0;
  let hits = 0;
  const w = WakeWord.createWakeWord({ now: () => t, onWake: () => { hits++; } });
  w.feed('灵溪'); t += 350; w.feed('灵溪');
  assert.equal(hits, 1);
  w.setArmed(false);
  t += 5000; w.feed('灵溪'); t += 350; w.feed('灵溪');
  assert.equal(hits, 1, '待机态不响应');
  w.setArmed(true);
  t += 350; w.feed('灵溪');
  assert.equal(hits, 1, '刚解除待机还在冷却');
  w.reset();
  w.feed('灵溪'); t += 350; w.feed('灵溪');
  assert.equal(hits, 2, 'reset 后可立即再唤醒');
});

test('feedOnce：整句识别一次判定，短于确认时长不算', () => {
  let t = 0;
  const hits = [];
  const w = WakeWord.createWakeWord({ now: () => t, onWake: (e) => hits.push(e) });
  assert.equal(w.feedOnce('灵溪', 200), false, '200ms 太短');
  assert.equal(w.feedOnce('你好', 1000), false, '没喊名字');
  assert.equal(w.feedOnce('灵溪！', 600), true, '600ms 且喊了名字');
  assert.equal(hits.length, 1);
  assert.equal(w.feedOnce('灵溪', 600), false, '立刻再喂在冷却中');
});

test('默认词表覆盖 ASR 常见误转写（灵犀/零溪/lingxi）', () => {
  for (const c of ['灵溪', '灵犀', '零溪', 'Lingxi', 'ling xi', '灵 溪']) {
    const d = WakeWord.createWakeWord({ now: () => 0 });
    assert.equal(d.feedOnce(c, 500), true, `${c} 应命中`);
  }
});

test('别名可配：只认配置的词', () => {
  let t = 0;
  const hits = [];
  const w = WakeWord.createWakeWord({
    now: () => t, onWake: (e) => hits.push(e), words: ['小灵', 'lingxi'],
  });
  w.feed('灵溪'); t += 350; w.feed('灵溪');
  assert.equal(hits.length, 0, '默认词不再命中');
  w.feed('小灵'); t += 350; w.feed('小灵');
  assert.equal(hits.length, 1);
  assert.equal(hits[0].word, '小灵');
});
