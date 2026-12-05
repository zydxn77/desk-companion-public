import { readAppSource } from './_app-source.mjs';
// 2026-12-02：「跟他说」头像联动 + 麦克风直接对灵溪说。
// 静态契约守住：三处头像同源、麦克风识别后真走发送链路、两条语音链路互斥且关面板都停。
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => readFileSync(path.join(ROOT, p), 'utf8');
const html = read('shell/ui/index.html');
const app = readAppSource();
const css = read('shell/ui/style.css');

const results = [];
function check(name, fn) {
  try { fn(); results.push({ ok: true, name }); }
  catch (err) { results.push({ ok: false, name, error: String(err?.stack ?? err) }); }
}
const ok = (c, w) => { if (!c) throw new Error(w); };

const chatHtml = html.slice(html.indexOf('<section id="chat"'), html.indexOf('</section>', html.indexOf('<section id="chat"')));

check('对话面板头像：与信息卡/桌面图标同源，点击走换图标', () => {
  ok(/id="chatPeerAvatar"/.test(chatHtml), '缺跟他说头部头像');
  ok(/id="chatPeerAvatarImg"/.test(chatHtml), '头像里缺缩略图节点');
  ok(/class="chat-peer-glyph"/.test(chatHtml), '没图标时应保留「灵」字兜底');
  ok(/document\.getElementById\('chatPeerAvatar'\)\?\.addEventListener\('click'[\s\S]{0,120}pickIcon\(\)/.test(app),
    '点头像没走信息卡同一个换图标入口');
  ok(/api\.onDotImage\?\.\(\(url\) => applyDotImage\(url\)\)/.test(app), '没订阅 dot-image 广播');
  ok(/for \(const id of \['dotImg', 'cardAvatarImg', 'chatPeerAvatarImg'\]\)/.test(app),
    '换图标没有同时更新桌面圆标、信息卡和对话面板');
  ok(/#chatLog \.line-row\.her \.avatar-img\[data-peer-avatar\]/.test(app), '新消息行没同步头像');
  ok(/body\.has-dotimg #chatPeerAvatarImg \{ display: block; \}/.test(css), '有图标时头部头像没显示');
  ok(/body\.has-dotimg #chatLog \.line-row\.her \.line-avatar \.avatar-img \{ display: block; \}/.test(css),
    '消息行头像没跟随主题图标');
});

check('麦克风入口：明确开麦、状态可见、与转文字互斥', () => {
  const tools = chatHtml.slice(chatHtml.indexOf('<div class="say-tools">'), chatHtml.indexOf('</div>', chatHtml.indexOf('<div class="say-tools">')));
  ok(/id="chatMicBtn"/.test(tools), '工具栏缺麦克风按钮');
  ok(/class="mic-label">听我说/.test(tools), '麦克风按钮没有明确文案');
  ok(/<svg[\s\S]{0,400}rect x="9" y="3"/.test(tools), '麦克风按钮缺话筒图标');
  ok(/title="对灵溪说：点一次开麦，再点一次识别并直接发给她"/.test(tools), '麦克风按钮没说明会直接发送');
  ok(/#chat \.say-tools #chatMicBtn\.recording/.test(css), '录音态没有可见状态');
  ok(/if \(asrBusy \|\| micBusy \|\| micRecording \|\| !asrBtn\) return;/.test(app), '转文字没挡住麦克风占用');
  ok(/if \(micBusy \|\| asrBusy \|\| asrRecording \|\| !micBtn\) return;/.test(app), '麦克风没挡住转文字占用');
  ok(/asrBtn\.disabled = asrBusy \|\| micBusy \|\| micRecording/.test(app), '麦克风录音时转文字仍可点');
  ok(/micBtn\.disabled = asrBusy \|\| asrRecording \|\| micBusy/.test(app), '转文字录音时麦克风仍可点');
  ok(/micBtn\?\.addEventListener\('click', \(e\) => \{ e\.stopPropagation\(\); toggleSpeakToLingxi\(\); \}\)/.test(app),
    '麦克风按钮没接点击');
});

check('听得懂：识别后直接交给灵溪，不要求再按发送', () => {
  ok(/async function toggleSpeakToLingxi\(\)/.test(app), '缺麦克风录音处理');
  ok(/const r = await api\.transcribeAudio\?\.\(audio, 'wav'\)/.test(app), '没复用本机 ASR');
  ok(/if \(sendVoiceText\(r\.text\)\) flash\('灵溪听到了，正在想…'/.test(app), '识别后没直接发送');
  ok(/function sendVoiceText\(text\)/.test(app), '缺语音发送入口');
  const sendVoice = app.slice(app.indexOf('function sendVoiceText('), app.indexOf('// 2026-11-25：按他要求删掉卡片输入栏下方'));
  ok(/sendChat\(\)/.test(sendVoice), '没有复用 sendChat 的队友/代说/大脑校验');
  ok(/const saved = chatInput\.value;/.test(sendVoice) && /chatInput\.value = saved;/.test(sendVoice),
    '会把用户原本打好的草稿吞掉');
  ok(/chatInput\.value = t;/.test(sendVoice), '没有把识别结果交给发送链路');
});

check('关面板两条语音链路都收尾，不留半截录音', () => {
  ok(/let stopMicOnPanelClose = \(\) => \{\};/.test(app), '模块顶层没有麦克风停录钩子');
  ok(/stopMicOnPanelClose = \(\) => \{ if \(micRecording && !micBusy\) cancelMicRecording\(\); \}/.test(app),
    'initTheme 没注入麦克风停录实现');
  const closeChat = app.slice(app.indexOf('function closeChat()'), app.indexOf('function closeChat()') + 440);
  ok(/stopMicOnPanelClose\(\);/.test(closeChat) && /stopAsrOnPanelClose\(\);/.test(closeChat),
    '关面板没有同时停两条语音链路');
  ok(!/micRecording|micBusy|asrRecording|asrBusy/.test(closeChat), 'closeChat 直接碰了 initTheme 局部状态，会抛 ReferenceError');
});

const failed = results.filter((r) => !r.ok);
for (const r of results) console.log(`${r.ok ? '✓' : '✗'} ${r.name}${r.error ? `\n    ${r.error.split('\n')[0]}` : ''}`);
console.log(`\nchat-avatar-mic: ${results.length - failed.length}/${results.length} 通过`);
process.exit(failed.length ? 1 : 0);
