// 2026-12-03：19 个唐语歌场景音色的自动判断（文本规则 + 状态兜底）
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { pickSceneVoice } from '../hub/core/tts/scene-voice.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => readFileSync(path.join(ROOT, p), 'utf8');
const voices = JSON.parse(read('vendor/gsvlite-models/voices.json'));
const ids = Object.keys(voices).filter((k) => !k.startsWith('_'));
const MAIN = 'tangyuge-v2proplus';
const pick = (text, mood = '', currentVoice = MAIN, knownIds = ids) =>
  pickSceneVoice({ text, mood, currentVoice, knownIds });

// —— 文本强信号：具体词优先，标点兜底 ——
const rules = [
  ['对不起，是我太不小心了', 'tangyuge-apology'],
  ['抱歉，刚才失礼了', 'tangyuge-apology'],
  ['早上好呀，这么早就来了', 'tangyuge-morning'],
  ['亲爱的，别怕，有我在', 'tangyuge-intimate-reassure'],
  ['你小点声，别让老师听见', 'tangyuge-command-gentle'],
  ['你是不是又在骗我？', 'tangyuge-question-firm'],
  ['喏，给你带的早餐，趁热吃', 'tangyuge-food-daily'],
  ['您好，我想要一杯奶茶', 'tangyuge-cafeteria'],
  ['烟火大会的计划重新启动吧', 'tangyuge-bright-fireworks'],
  ['那太好了，能帮到你我很开心', 'tangyuge-high-brightness'],
  ['要不要一起出去走走？', 'tangyuge-casual-invite'],
  ['别急，慢慢来，不着急', 'tangyuge-soft-daily'],
  ['他是不是生病了，还好吗', 'tangyuge-question-clear'],
  ['哇，竟然是真的！', 'tangyuge-exclaim'],
  ['你还好吗？', 'tangyuge-question-clear'],          // 标点兜底：问号
  ['出发吧！', 'tangyuge-bright-fireworks'],          // 标点兜底：感叹号
];
for (const [text, expected] of rules) {
  assert.equal(pick(text), expected, `文本映射错了：${text}`);
}

// —— 状态兜底：没有文本强信号时才用 mood ——
assert.equal(pick('嗯，我知道了。', 'happy'), 'tangyuge-high-brightness', '被夸应走轻扬');
assert.equal(pick('嗯，我知道了。', 'sad'), 'tangyuge-low-energy', '被怼/深夜应走低能量');
assert.equal(pick('嗯，我知道了。', 'calm'), 'tangyuge-narration-calm', '平静应走旁白');
assert.equal(pick('嗯，我知道了。', 'unknown'), '', '未知 mood 不该乱切');
assert.equal(pick('', ''), '', '空文本空状态保持当前音色');

// —— 边界：不碰用户选的其他音色 ——
for (const other of ['phrolova-v2proplus', 'bufeiyan-v2pro', 'lingxi-e10', 'reference']) {
  assert.equal(pick('对不起，是我太不小心了', 'happy', other), '',
    `非唐语歌音色 ${other} 不能被自动切成唐语歌`);
}

// —— 边界：主音色/目标音色不在清单里就不切 ——
assert.equal(pick('对不起', '', 'tangyuge-不存在的音色'), '', '主音色已失效时不切');
assert.equal(pick('对不起', '', MAIN, [MAIN]), '', '目标音色不在清单里时不切');

// —— 判断结果一定是已知音色 ——
for (const [text] of rules) {
  const got = pick(text);
  assert.ok(ids.includes(got), `判断出了清单外的音色：${got}`);
}

// —— 接入点静态断言：确认判断真的接到合成请求上 ——
const gsvi = read('hub/tts-gsvi.js');
assert.match(gsvi, /import \{ pickSceneVoice \}/, '合成模块没导入判断函数');
assert.match(gsvi, /const sceneVoice = pickSceneVoice\(\{/, 'synth 没调用判断');
assert.match(gsvi, /const useVoice = sceneVoice \|\| voiceMode/, '没有「判断优先/主音色兜底」');
assert.match(gsvi, /pickRef\(opts\.mood, useVoice\)/, '参考音没跟着场景音色换');
assert.match(gsvi, /\{ voice: useVoice \}/, '请求体没传场景音色');
assert.ok(!/\{ voice: voiceMode \}/.test(gsvi), '请求体还在用旧的主音色变量');

console.log(`scene-voice ${rules.length + 14} 项通过`);
