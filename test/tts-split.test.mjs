// 逐句切分单测：流式 TTS 播报的基础。
// 重点：短句不拆、长句在气口拆、超长硬切不丢字、空串安全。
import assert from 'node:assert/strict';
import { splitSentences, estimateMs, shouldStreamSpeech, AUTO_STREAM_CHARS } from '../hub/core/tts/split.js';

let passed = 0;
function check(name, fn) { try { fn(); console.log('✅', name); passed++; } catch (e) { console.error('❌', name, e.message); process.exitCode = 1; } }

check('空输入安全返回 []', () => {
  assert.deepEqual(splitSentences(''), []);
  assert.deepEqual(splitSentences('   \n  '), []);
  assert.deepEqual(splitSentences(null), []);
});

check('短句原样保留', () => {
  assert.deepEqual(splitSentences('所有人散开！'), ['所有人散开！']);
  assert.deepEqual(splitSentences('集合。'), ['集合。']);
});

check('按句末标点切，标点跟前一句，不留空段', () => {
  const parts = splitSentences('所有人散开！法师准备打断。治疗注意血量？');
  assert.deepEqual(parts, ['所有人散开！', '法师准备打断。', '治疗注意血量？']);
});

check('长句在逗号气口切，不生硬截断', () => {
  const src = '所有人分散到三个角，法师准备冰法，治疗注意群疗，坦克拉住boss';
  const parts = splitSentences(src, { maxLen: 20 });
  assert.ok(parts.length >= 2, `应切成多段，实际 ${parts.length}`);
  assert.ok(parts.every((p) => p.length <= 20), '每段都不超上限');
  assert.ok(parts.every((p) => p.length > 0));
  assert.ok(parts.slice(0, -1).every((p) => '，,、'.includes(p[p.length - 1])), '断句落在逗号气口上');
  assert.equal(parts.join(''), src, '切完拼回来不丢字');
});

check('没有气口的长串硬切，仍不丢字', () => {
  const s = '阿'.repeat(50);
  const parts = splitSentences(s, { maxLen: 12 });
  assert.ok(parts.length >= 4);
  assert.ok(parts.every((p) => p.length <= 12));
  assert.equal(parts.join(''), s);
});

check('换行与多余空白被规整，不产生空句', () => {
  const parts = splitSentences('  第一句。\n\n  第二句！  ', { maxLen: 40 });
  assert.deepEqual(parts, ['第一句。', '第二句！']);
});

check('maxLen 有下限，传 0/负数不炸', () => {
  const parts = splitSentences('一句话比较长需要切开', { maxLen: 0 });
  assert.ok(parts.length >= 1);
  assert.ok(parts.every((p) => p.length > 0));
});

check('estimateMs：按字数估时长，空段给兜底', () => {
  assert.ok(estimateMs(['短']) >= 900);
  assert.ok(estimateMs(['这句话有十几个字呀']) > estimateMs(['短']));
  assert.ok(estimateMs([]) >= 3000);
});

check('shouldStreamSpeech：短句整段、长句流式，阈值 60 字', () => {
  assert.equal(shouldStreamSpeech('短句。'), false);
  assert.equal(shouldStreamSpeech('阿'.repeat(AUTO_STREAM_CHARS)), false, '恰好 60 字不切');
  assert.equal(shouldStreamSpeech('阿'.repeat(AUTO_STREAM_CHARS + 1)), true, '超过 60 字切句');
  assert.equal(shouldStreamSpeech(`  ${'阿'.repeat(AUTO_STREAM_CHARS + 1)}  `), true, '先 trim 再数');
});

check('shouldStreamSpeech：显式传 stream 优先于字数判断', () => {
  assert.equal(shouldStreamSpeech('短句。', true), true, '团本指挥短口令也强制流式');
  assert.equal(shouldStreamSpeech('阿'.repeat(200), false), false, '想强制整段就传 false');
});

check('shouldStreamSpeech：空输入安全', () => {
  assert.equal(shouldStreamSpeech(''), false);
  assert.equal(shouldStreamSpeech(null), false);
  assert.equal(shouldStreamSpeech(undefined), false);
});

console.log(`tts-split: ${passed}/11 通过`);
