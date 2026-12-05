import { readAppSource } from './_app-source.mjs';
// 2026-12-04：↑↓ 翻历史重播当时响过的语音。
// 覆盖纯逻辑（turnId 归并 / 200 条 / 24 小时 / 主动语音不挂历史）+ 三端接线 + 文件保留窗口。
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { makeVoiceHistory, SENT_HISTORY_MAX, VOICE_TTL_MS } from '../shell/voice-history.js';

const results = [];
async function check(name, fn) {
  try { await fn(); results.push({ ok: true, name }); }
  catch (err) { results.push({ ok: false, name, error: String(err?.stack ?? err) }); }
}
const ok = (c, w) => { if (!c) throw new Error(w); };
const eq = (a, b, w) => {
  if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${w}: 期望 ${JSON.stringify(b)}，实际 ${JSON.stringify(a)}`);
};

const read = (p) => readFileSync(path.resolve(p), 'utf8');

await check('同一话轮的流式块归到一个索引，翻到该历史条能拿到全部 wav', () => {
  let t = 1000;
  const h = makeVoiceHistory({ now: () => t });
  h.push('阿锦，我在。');
  h.attach('voice-dyn/a-c00.wav', { turnId: 't1', text: '阿锦，我在。', at: t });
  t += 50;
  h.attach('voice-dyn/a-c01.wav', { turnId: 't1', at: t });
  t += 50;
  h.attach('voice-dyn/a-c02.wav', { turnId: 't1', at: t });
  const list = h.atHistIdx(0);
  eq(list.length, 1, '同 turnId 应只有一条语音');
  eq(list[0].index, 1, '索引从 1 开始');
  eq(list[0].files, ['voice-dyn/a-c00.wav', 'voice-dyn/a-c01.wav', 'voice-dyn/a-c02.wav'], '三块都要留着按序播');
  eq(h.byIndex(1)?.index, 1, '按索引能查到');
});

await check('同一句历史有两次发声 → 两个索引，按先后排', () => {
  let t = 2000;
  const h = makeVoiceHistory({ now: () => t });
  h.push('几点集合');
  h.attach('voice-dyn/old.wav', { turnId: 't1', at: t });
  t += 60000;
  h.attach('voice-dyn/new.wav', { turnId: 't2', at: t });
  eq(h.atHistIdx(0).map((v) => v.index), [1, 2], '两次发声两个索引');
  eq(h.atHistIdx(0).map((v) => v.files[0]), ['voice-dyn/old.wav', 'voice-dyn/new.wav'], '文件各自归位');
});

await check('主动发声 / 非法路径 / 隔太久 → 不挂到输入历史', () => {
  let t = 3000;
  const h = makeVoiceHistory({ now: () => t });
  h.push('集合了');
  eq(h.attach('voice-dyn/proactive.wav', { turnId: 'p1', proactive: true, at: t }), null, '主动语音不挂');
  eq(h.attach('../etc/passwd.wav', { turnId: 'x', at: t }), null, '越界路径不挂');
  eq(h.attach('voice-dyn/x.wav', { turnId: 'x', at: t + 11 * 60 * 1000 }), null, '超过 10 分钟不挂');
  eq(h.atHistIdx(0).length, 0, '这条历史没声音');
});

await check('连续重复发同一句只占一行，但语音仍挂到最后一行', () => {
  let t = 4000;
  const h = makeVoiceHistory({ now: () => t });
  h.push('冲');
  t += 1000;
  h.push('冲');
  t += 1000;
  h.push('另一句');
  h.attach('voice-dyn/x.wav', { turnId: 't9', at: t });
  eq(h.history(), ['冲', '另一句'], '重复行不新增');
  eq(h.atHistIdx(0).length, 1, '语音挂在最近那句');
  eq(h.atHistIdx(1).length, 0, '更早那句没声音');
});

await check('超过 24 小时的语音在下次合成时自动清掉', () => {
  let t = 5000;
  const h = makeVoiceHistory({ now: () => t, ttlMs: VOICE_TTL_MS });
  h.push('老一句');
  h.attach('voice-dyn/old.wav', { turnId: 'old', at: t });
  t += VOICE_TTL_MS + 1;
  h.push('新一句');
  h.attach('voice-dyn/new.wav', { turnId: 'new', at: t });
  eq(h.atHistIdx(1).length, 0, '老的清掉了');
  eq(h.atHistIdx(0).map((v) => v.files[0]), ['voice-dyn/new.wav'], '新的还在');
});

await check('200 条上限：文字和语音都按先进先出淘汰', () => {
  let t = 6000;
  const h = makeVoiceHistory({ now: () => t });
  for (let i = 0; i < SENT_HISTORY_MAX + 5; i += 1) {
    h.push(`第${i}句`);
    h.attach(`voice-dyn/v${i}.wav`, { turnId: `t${i}`, at: t });
    t += 1000;
  }
  eq(h.history().length, SENT_HISTORY_MAX, '文字 200 条');
  eq(h.snapshot().voices.flat().length, SENT_HISTORY_MAX, '语音 200 条');
  eq(h.atHistIdx(SENT_HISTORY_MAX - 1).length, 1, '最老那条正好还在');
  eq(h.byIndex(1), null, '被挤掉的老索引查不到');
});

await check('快照并行：history[i] 与 voices[i] 下标对齐', () => {
  let t = 7000;
  const h = makeVoiceHistory({ now: () => t });
  h.push('甲');
  h.attach('voice-dyn/jia.wav', { turnId: 'a', at: t });
  h.push('乙');
  const snap = h.snapshot(2);
  eq(snap.history, ['甲', '乙'], '文字顺序');
  eq(snap.voices.map((v) => v.length), [1, 0], '语音与文字对齐');
});

await check('主进程接线：notice 自动挂语音、quick:shown 带快照、replay 只送主窗', () => {
  const main = read('shell/main.js');
  ok(/captureVoiceNotice\(msg\)/.test(main), '消息分发没挂语音采集');
  ok(/voiceHistory\.attach\(p\.playAudio/.test(main), '没按 playAudio 挂历史');
  ok(/quickWin\.webContents\.send\('quick:shown', \{ speakMode, teamMode, \.\.\.snap \}\)/.test(main), '快捷栏没收到 voices 快照');
  ok(/ipcMain\.on\('voice:replay'/.test(main), '缺回放 IPC');
  ok(/fromQuick[\s\S]{0,160}event\.sender === quickWin\.webContents[\s\S]{0,120}!fromAnyUi\(event\) && !fromQuick/.test(main), '快捷栏没被放行（独立窗口不在 fromAnyUi 白名单）');
  ok(/win\?\.webContents\.send\('voice:replay'/.test(main), '回放没送主窗');
  ok(/ipcMain\.handle\('sent:voices'/.test(main), '面板拿不到语音索引');
  ok(/pushQuickHistory\(\)/.test(main) && /'quick:history'/.test(main), '常开快捷栏没增量刷新历史');
});

await check('↑↓ 只选中不自动播：翻页回填文字、索引徽标只提示可复用', () => {
  const quick = read('shell/ui/quick-input.html');
  const app = readAppSource();
  ok(/id="voiceIdx"/.test(quick), '快捷栏缺索引徽标');
  ok(/showCached\(next\)/.test(quick), '翻页没标出可复用语音');
  ok(!/scheduleReplay|replayTimer|api\.replayVoice\?\.\(replayIdx\)/.test(quick), '快捷栏还在翻到就播');
  ok(/const recall = \(dir\)/.test(app) && !/scheduleReplay/.test(app), '面板还在翻到就播');
  ok(/api\.onVoiceReplay\?\.\(\(\{ files \}/.test(app), '面板仍保留显式回放口');
  ok(/playVoice\(rel, 0\.85, true\)/.test(app), '回放仍绕过手势租约');
});

await check('发送时复用：问句强制新生成，非问句只按文字找最近一次发声', () => {
  let t = 8000;
  const h = makeVoiceHistory({ now: () => t });
  h.push('阿锦，我在。');
  h.attach('voice-dyn/a.wav', { turnId: 't1', at: t });
  t += 1000;
  h.attach('voice-dyn/a2.wav', { turnId: 't2', at: t });
  eq(h.findByText('阿锦，我在。')?.files, ['voice-dyn/a2.wav'], '同句多次发声：只取最近那次');
  eq(h.findByText('  阿锦，我在。  ')?.index, 2, '首尾空格不影响命中，仍取最近那次');
  eq(h.findByText('？阿锦，我在。'), null, '问句一律不复用（强制新生成）');
  eq(h.findByText('?几点集合'), null, '半角问号也不复用');
  eq(h.findByText('没说过的话'), null, '没合成过返回 null');
  // 只有文字历史、没有语音 → 不复用
  h.push('只打过没念');
  eq(h.findByText('只打过没念'), null, '没真实发声不复用');
});

await check('主进程接线：quick:send 与 hub:action 都在发送前判复用，问句不判', () => {
  const main = read('shell/main.js');
  ok(/function reuseIfCached\(text\)/.test(main), '缺复用判定函数');
  ok(/if \(!t \|\| isQuestionText\(t\)\) return false/.test(main), '问句没被挡在复用之外');
  ok(/existsSync\(path\.join\(soundsDir, f\)\)/.test(main), '文件被清了没退回重新合成（会静默哑掉）');
  const quick = main.slice(main.indexOf('ipcMain.on("quick:send"'), main.indexOf('ipcMain.on("quick:send"') + 2200);
  ok(/!isSpeak && !isAsk && reuseIfCached\(sendText\)/.test(quick), '快捷栏普通聊天没判复用');
  ok(/cached: true/.test(quick), '复用没给对话流标记');
  const act = main.slice(main.indexOf("ipcMain.handle('hub:action'"), main.indexOf("ipcMain.handle('hub:action'") + 1800);
  ok(/reuseIfCached\(payload\?\.text\)/.test(act), '面板 chat 没判复用');
  ok(/return \{ ok: true, cached: true \}/.test(act), '面重复用没回执');
});

await check('UI 收尾：复用回执不挂「正在想」，快捷栏不调回放口', () => {
  const app = readAppSource();
  const quickPre = read('shell/quick-input-preload.cjs');
  const pre = read('shell/preload.cjs');
  ok(/r\?\.cached/.test(app), 'sendAction 回执没处理 cached');
  ok(/if \(!d\.speak && !d\.cached\) chatPending/.test(app), 'chat:me 复用消息还在挂「正在想」');
  ok(/replayVoice: \(histIdx\)/.test(quickPre), '快捷栏 preload 回放口可保留');
  ok(/getSentVoices: \(\)/.test(pre) && /onVoiceReplay: \(cb\)/.test(pre), '主窗 preload 接口还在');
});

await check('文件保留窗口对齐 200 条 / 24 小时', () => {
  const gsvi = read('hub/tts-gsvi.js');
  const genie = read('hub/tts-genie.js');
  ok(/const KEEP_MAX = 2400;/.test(gsvi) && /KEEP_AGE_MS = 24 \* 60 \* 60 \* 1000/.test(gsvi), 'GSVI 保留窗口没对齐');
  ok(/const KEEP = 400;/.test(genie) && /KEEP_AGE_MS = 24 \* 60 \* 60 \* 1000/.test(genie), 'Genie 保留窗口没对齐');
});

await check('主窗历史实时刷新：新发的代说句能翻到', () => {
  const main = read('shell/main.js');
  const app = readAppSource();
  const pre = read('shell/preload.cjs');
  ok(/sendBoth\('sent:changed'\)/.test(main), '记新句后没广播历史变更');
  ok(/api\.onSentChanged\?\.\(refresh\)/.test(app), '输入栏没监听历史变更');
  ok(/const refresh = \(\) => \{[\s\S]*?getSentHistory/.test(app), '刷新没重新拉最新历史');
  ok(/if \(loading\) \{ pendingDir = dir; return; \}/.test(app), '连按方向键没防重入');
  ok(/onSentChanged: \(cb\)/.test(pre) && /'sent:changed'/.test(pre), 'preload 缺历史变更口');
});

await check('历史不被她的回答污染：回复自动 TTS 压进历史被挡', () => {
  const main = read('shell/main.js');
  const app = readAppSource();
  const act = main.slice(main.indexOf("ipcMain.handle('hub:action'"), main.indexOf("ipcMain.handle('hub:action'") + 2200);
  ok(/fromReply: true/.test(app), '回复自动 TTS 没打来源标记');
  ok(/id === 'tts\.speak' && !payload\?\.fromReply/.test(act), '回复 TTS 仍被当成用户输入压进历史');
});

await check('快捷栏历史上限对齐 200 条', () => {
  const main = read('shell/main.js');
  ok(!/snapshot\(30\)/.test(main), '快捷栏仍只拿 30 条');
  ok(/snapshot\(SENT_HISTORY_MAX\)/.test(main), '快捷栏没对齐 200 条上限');
});

await check('回复 TTS 只由主窗发一次，避免多窗口撞号/双播', () => {
  const app = readAppSource();
  ok(/if \(VIEW === 'main'\) \{[\s\S]{0,400}fromReply: true/.test(app), '回复 TTS 没限定主窗，面板窗会重复发');
  ok(/fromReply: true/.test(app), '回复 TTS 没打来源标记');
});

await check('代说合成 busy 时排队，不静默丢语音', () => {
  const tts = read('hub/adapters/tts/index.js');
  const waits = tts.match(/wait: true, waitMs: 30000/g) ?? [];
  ok(waits.length >= 2, `合成排队参数只出现 ${waits.length} 次（流式/整句两处都要等）`);
});

const failed = results.filter((r) => !r.ok);
for (const r of results) console.log(`${r.ok ? '✓' : '✗'} ${r.name}${r.ok ? '' : `\n  ${r.error}`}`);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
if (failed.length) process.exitCode = 1;
