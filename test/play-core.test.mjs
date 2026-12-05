// 基础陪玩核心逻辑单测：解说提示词 / [SILENT] 解析 / 保守频控。
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildCommentaryPrompt, isSilent, parseCommentary, makePlayPacer,
  DEFAULT_MIN_GAP_MS, DEFAULT_DAILY_CAP,
} from '../hub/core/play/index.js';

/* —— 提示词 —— */
test('提示词带 SILENT 出口和短句/情绪约束', () => {
  const p = buildCommentaryPrompt({ ocr: '胜利', game: '某游戏' });
  assert.match(p, /\[SILENT\]/);
  assert.match(p, /20 字以内/);
  assert.match(p, /像个坐在旁边的朋友/);
  assert.match(p, /漂亮/);
  assert.match(p, /某游戏/);
  assert.match(p, /胜利/);
});

test('提示词不塞空游戏/空 OCR 行', () => {
  const p = buildCommentaryPrompt();
  assert.doesNotMatch(p, /\n游戏：/);
  assert.doesNotMatch(p, /画面 OCR/);
});

/* —— SILENT 解析 —— */
test('isSilent 认各种包裹写法', () => {
  for (const s of ['[SILENT]', '<silent>', '（Silent）', '「SILENT」。', 'silent', '  [SILENT]  ']) {
    assert.equal(isSilent(s), true, `应认沉默：${s}`);
  }
  assert.equal(isSilent('漂亮！'), false);
  assert.equal(isSilent(''), true);
});

test('parseCommentary：SILENT 和空回答都不出声', () => {
  assert.equal(parseCommentary('[SILENT]'), null);
  assert.equal(parseCommentary(''), null);
  assert.equal(parseCommentary('   '), null);
});

test('parseCommentary：清掉模型爱加的引号/markdown，保留情绪短评', () => {
  assert.equal(parseCommentary('「漂亮！」'), '漂亮！');
  assert.equal(parseCommentary('**好家伙**'), '好家伙');
  assert.equal(parseCommentary('漂亮！\n补充说明：画面很精彩'), '漂亮！');
  assert.equal(parseCommentary('- 诶哟'), '诶哟');
});

test('parseCommentary：长回答截到上限，不念长篇', () => {
  const out = parseCommentary('这是一句特别特别长的解说词用来测试长度上限是否会生效', { maxChars: 12 });
  assert.equal(out.length, 12);
  assert.match(out, /…$/);
});

test('parseCommentary：全是沉默标记的多余文本也不出声', () => {
  assert.equal(parseCommentary('[SILENT]（画面平静）'), null);
});

/* —— 频控 —— */
test('频控：默认 30 秒间隔、每天 20 次', () => {
  assert.equal(DEFAULT_MIN_GAP_MS, 30_000);
  assert.equal(DEFAULT_DAILY_CAP, 20);
  const p = makePlayPacer();
  assert.equal(p.state().cap, 20);
});

test('频控：冷却期内不放行，过后放行', () => {
  let t = Date.UTC(2026, 11, 5, 10, 0, 0);
  const p = makePlayPacer({ now: () => t });
  assert.equal(p.allow(t).ok, true);
  p.record(t);
  t += 10_000;
  assert.equal(p.allow(t).reason, 'gap');
  t += 25_000;               // 累计 35s > 30s
  assert.equal(p.allow(t).ok, true);
});

test('频控：每日上限挡住出声，跨天自动清零', () => {
  let t = Date.UTC(2026, 11, 5, 10, 0, 0);
  const p = makePlayPacer({ minGapMs: 0, dailyCap: 2, now: () => t });
  assert.equal(p.allow(t).ok, true); p.record(t);
  t += 1000; assert.equal(p.allow(t).ok, true); p.record(t);
  t += 1000; assert.equal(p.allow(t).reason, 'cap');
  assert.equal(p.state().count, 2);
  t = Date.UTC(2026, 11, 6, 9, 0, 0);   // 第二天
  assert.equal(p.allow(t).ok, true);
  assert.equal(p.state().count, 0, '跨天计数清零');
});

test('频控：cap=0 完全不出声；reset 清空状态', () => {
  let t = Date.UTC(2026, 11, 5, 10, 0, 0);
  const p = makePlayPacer({ dailyCap: 0, now: () => t });
  assert.equal(p.allow(t).reason, 'cap');
  p.reset();
  assert.equal(p.state().lastAt, null);
});

test('频控：非法时间不崩', () => {
  const p = makePlayPacer({ now: () => Number.NaN });
  assert.equal(typeof p.allow().ok, 'boolean');
});
