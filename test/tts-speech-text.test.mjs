// TTS 朗读文本归一化测试（2026-12-06）
// 起因：数字/英文混排时，GSV-Lite 会把数字跳过、英文念成字母，
// 自动朗读的 speakable() 还会因中文比例不够整句丢掉。
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { normalizeForSpeech } from '../hub/core/tts/speech-text.js';
import { createGsvi } from '../hub/tts-gsvi.js';

assert.equal(normalizeForSpeech('阿锦，我在。'), '阿锦，我在。', '纯中文不该改');
assert.equal(normalizeForSpeech(''), '', '空文本照旧');
assert.equal(normalizeForSpeech('１２３'), '一百二十三', '全角数字要转');
assert.equal(normalizeForSpeech('250'), '二百五十', '普通整数按数值念');
assert.equal(normalizeForSpeech('HP 30%'), '血量 百分之三十', '术语和百分比都要转');
assert.equal(normalizeForSpeech('BOSS 放大招了'), '波斯 放大招了', '游戏词表命中');
assert.equal(normalizeForSpeech('MapleStory 冒险岛'), '冒险岛 冒险岛', '长词表命中');
assert.equal(normalizeForSpeech('第3关有2个BOSS'), '第3关有2个波斯'.replace('2', '两').replace('3', '三'), '数字按量词读');
assert.match(normalizeForSpeech('现在是 12:30'), /十二点三十/, '时间要能念');
assert.equal(normalizeForSpeech('2026-12-06'), '二零二六年十二月六日', '日期逐位念年');
assert.match(normalizeForSpeech('版本号 v2.0'), /维二点零/, '小数要能念');
assert.match(normalizeForSpeech('OK, let us go'), /欧克/, '常用英文词表');
assert.match(normalizeForSpeech('GG'), /吉吉/, '游戏缩写');
assert.match(normalizeForSpeech('无法识别 QQQQ'), /丘丘丘丘/, '未知字母按字母名读');

const tmp = await mkdtemp(path.join(tmpdir(), 'speech-text-test-'));
try {
  const gsvi = createGsvi({ config: {}, appRoot: tmp, log: null });
  const spoken = gsvi.speakable('HP 还有 30%，BOSS 要放大招了。');
  assert.ok(spoken.length > 0, '数字/英文句子不该被 speakable 整句丢掉');
  assert.match(spoken, /血量/, '英文术语应转成中文');
  assert.match(spoken, /百分之三十/, '百分比应转成中文');
  assert.match(spoken, /波斯/, 'BOSS 应转成可念中文');
  assert.equal(gsvi.speakable('```js\nconst a = 1;\n```'), '', '代码仍要被筛掉');
} finally {
  await rm(tmp, { recursive: true, force: true });
}

console.log('tts-speech-text: passed');
