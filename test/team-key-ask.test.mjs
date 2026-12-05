import { readAppSource } from './_app-source.mjs';
// 2026-12-01：队友模式「关键命令」契约；2026-12-04 扩到代说模式。
// ？开头 → 问大脑 → 答完自动 TTS 念出来（走既有 chat→tts.speak 闭环，不重复发）。
// 队友与代说同为「打字直念」，两个模式都认问号前缀；区别只在念给谁听。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
require(path.resolve('shell/ui/team-mode.js'));
const TM = globalThis.TeamMode;
const read = (p) => readFileSync(path.resolve(p), 'utf8');

test('parseTeamAsk：队友模式下 ？/？ 前缀识别并剥掉问号', () => {
  assert.deepEqual(TM.parseTeamAsk('？几点集合', true), { ask: true, question: '几点集合' });
  assert.deepEqual(TM.parseTeamAsk('? 几点集合', true), { ask: true, question: '几点集合' });
  assert.deepEqual(TM.parseTeamAsk('  ？  几点集合  ', true), { ask: true, question: '几点集合' });
  assert.deepEqual(TM.parseTeamAsk('？', true), { ask: true, question: '' });
});

test('parseTeamAsk：没开队友模式 / 没有前缀 → 原样直念', () => {
  assert.deepEqual(TM.parseTeamAsk('？几点集合', false), { ask: false, question: '' });
  assert.deepEqual(TM.parseTeamAsk('几点集合', true), { ask: false, question: '' });
  assert.deepEqual(TM.parseTeamAsk('帮我念一句？', true), { ask: false, question: '' });
});

test('app.js 两个发送入口都在队友/代说模式下先判关键命令，再直念', () => {
  const app = readAppSource();
  const count = (app.match(/window\.TeamMode\?\.parseTeamAsk\?\.\(text, true\)/g) || []).length;
  assert.ok(count >= 2, `sendChat + sendCardChat 都要判前缀，实际 ${count} 处`);
  // 两处入口都要团伙「队友 或 代说」才解析问号，不能只认队友
  const gates = (app.match(/if \(teamModeOn \|\| speakMode\)/g) || []).length;
  assert.ok(gates >= 2, `sendChat + sendCardChat 都要在代说模式认可问号，实际 ${gates} 处`);
  assert.ok(/function sendTeamAsk\(question\)/.test(app), '缺 sendTeamAsk');
  assert.ok(/api\.sendAction\?.\('chat', \{ text: question \}, cid\)/.test(app), '问问题要发 chat action');
  assert.ok(/chatPending = chatLine\('pending', '……正在想，答完念出来'\)/.test(app), '要有「答完念出来」提示');
});

test('关键命令回复沿用既有 chat→tts.speak 闭环，不在两处重复播报', () => {
  const app = readAppSource();
  // 既有闭环：chat 回话时发 tts.speak，全文件只有这一处主动念回复
  const ttsReplies = (app.match(/api\.sendAction\?.\('tts\.speak'/g) || []).length;
  assert.ok(ttsReplies >= 1, '应有 chat 回复自动念的闭环');
  // sendTeamAsk 内部不得自己再发 tts.speak（否则双份）
  const fn = app.slice(app.indexOf('function sendTeamAsk('), app.indexOf('function sendChat()'));
  assert.ok(!/tts\.speak/.test(fn), 'sendTeamAsk 不应自己发 tts.speak，交给既有闭环');
});

test('main.js 快捷栏也识别关键命令，问号走 chat 而非 tts.speak', () => {
  const main = read('shell/main.js');
  assert.ok(/import '\.\/ui\/team-mode\.js'/.test(main), '主进程要引入队友模式纯逻辑');
  const q = main.slice(main.indexOf('ipcMain.on("quick:send"'), main.indexOf('ipcMain.on("quick:send"') + 1400);
  assert.ok(/\(teamMode \|\| speakMode\) \? TeamMode\?\.parseTeamAsk\?\.\(t, true\)/.test(q), '快捷栏要判关键命令（队友+代说）');
  assert.ok(/const isAsk/.test(q) && /const sendText = isAsk \? parsed\.question : t/.test(q), '问号要剥掉再发');
});

test('关键命令防护：一次一问不覆盖；TTS 未就绪也念给队友', () => {
  const app = readAppSource();
  // 一次一问：连发第二问时挡住，不让 chatCid 被覆盖导致第一问答案丢失
  assert.ok(/let teamAskCid = null;/.test(app), '缺 teamAskCid 标记');
  const fn = app.slice(app.indexOf('function sendTeamAsk('), app.indexOf('function sendChat()'));
  assert.ok(/if \(chatCid\)/.test(fn), '上一问还没回时要挡住连问');
  // TTS 未就绪（如「拉起中」）也要发 tts.speak，否则答案静默不念
  const reply = app.slice(app.indexOf('// 她回话了'), app.indexOf('} else if (e.type === \'action\')'));
  assert.ok(/isTeamAsk \|\| ttsState === 'online'/.test(reply), '关键命令要放宽 TTS 状态门槛');
  assert.ok(/teamAskCid = null;/.test(reply), '回复后清标记');
});

test('提示语告诉用户「？问题」让灵溪答完念出来（队友+代说）', () => {
  const app = readAppSource();
  const quick = read('shell/ui/quick-input.html');
  assert.ok(/？问题.*答完念出来|？问题.*让她答/.test(app + quick), '输入提示要讲清关键命令用法');
  // 代说开关开启的文案与输入框 placeholder 都要含「？问题」
  const toggle = app.slice(app.indexOf('function toggleSpeakMode('), app.indexOf('function turnSpeakModeOff('));
  assert.ok(/代说开了.*？问题/.test(toggle), '代说开启提示要告知「？问题」用法');
  const apply = app.slice(app.indexOf('function applySpeakMode('), app.indexOf('function toggleSpeakMode('));
  assert.ok(/speakMode[\s\S]*？问题.*答完念出来/.test(apply), '代说 placeholder 要告知「？问题」用法');
});
