// 弗洛洛 v2ProPlus 音色：权重/参考音就位、逐字稿正确、默认音色指向有效 id。
import { readFileSync, existsSync, statSync } from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';

const APP = path.resolve('.');
const MODELS = path.join(APP, 'vendor', 'gsvlite-models');
const voices = JSON.parse(readFileSync(path.join(MODELS, 'voices.json'), 'utf8'));
const settings = JSON.parse(readFileSync(path.join(APP, 'data', 'settings.json'), 'utf8'));

const p = voices['phrolova-v2proplus'];
assert.ok(p, '缺 phrolova-v2proplus 音色');
assert.match(p.group, /v2ProPlus/i);
for (const key of ['gpt', 'sovits']) {
  const f = path.join(MODELS, p[key]);
  assert.ok(existsSync(f) && statSync(f).size > 1000000, `${key} 权重缺失或过小`);
}
const wav = path.join(MODELS, p.reference.wav);
assert.ok(existsSync(wav) && statSync(wav).size > 10000, '参考音缺失或过小');
assert.match(p.reference.promptText, /这场角逐才刚刚开场.*修会疯狂的信仰/);
assert.equal(p.reference.promptLanguage, 'zh');

// 2026-12-04：默认音色 = 上次选的那个（settings.voiceModel 由 hub/switchVoice 落盘、启动读回）。
// 不再写死成某个音色 id —— 用户换音色后写死断言必然误报；只守「当前音色有效」这条真契约。
const currentVoice = String(settings.voiceModel ?? '').trim();
assert.ok(currentVoice === '' || voices[currentVoice], `当前音色 id「${currentVoice}」在清单里不存在（空串=参考音克隆）`);

console.log('PASS 弗洛洛音色：权重/参考音就位、逐字稿正确、当前音色 id 有效');
