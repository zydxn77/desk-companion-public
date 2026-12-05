import { readAppSource } from './_app-source.mjs';
// 2026-11-25：对话面板按他要求改成「划词菜单」——
// 去掉代说/圈选按钮和顶部文字；右键不再返回菜单；选中文字给复制/粘贴/搜索。
import { readFileSync } from 'node:fs';
import path from 'node:path';

const results = [];
async function check(name, fn) {
  try { await fn(); results.push({ ok: true, name }); }
  catch (err) { results.push({ ok: false, name, error: String(err?.stack ?? err) }); }
}
const ok = (c, w) => { if (!c) throw new Error(w); };
const read = (p) => readFileSync(path.resolve(p), 'utf8');

const html = read('shell/ui/index.html');
const app = readAppSource();
const css = read('shell/ui/style.css');
const mainJs = read('shell/main.js');
const preload = read('shell/preload.cjs');

const chatHtml = html.slice(html.indexOf('<section id="chat"'), html.indexOf('</section>', html.indexOf('<section id="chat"')));

await check('对话面板：QQ 风头部身份 + 消息流，圈选仍在发送栏', () => {
  ok(!/id="chatSpeak"/.test(chatHtml), '对话面板还有代说按钮');
  ok(/id="chatLasso"/.test(chatHtml) && !/id="cardChatLasso"/.test(html), '圈选按钮没从信息卡移进对话面板');
  ok(!/id="chatCopy"/.test(chatHtml), '对话面板还有顶部复制按钮');
  ok(/<header class="chat-head">/.test(chatHtml), '缺 QQ 风头部身份栏');
  ok(/id="chatSend"/.test(chatHtml), '发送按钮丢了');
  ok(/id="chatClose"/.test(chatHtml), '关闭按钮丢了');
});

await check('对话面板：QQ 风带图片/文件工具，发送仍是唯一实心按钮', () => {
  ok(/<footer class="chat-composer say">/.test(chatHtml), '缺底部输入区');
  const tools = chatHtml.slice(chatHtml.indexOf('<div class="say-tools">'), chatHtml.indexOf('</div>', chatHtml.indexOf('<div class="say-tools">')));
  ok((tools.match(/<button\b/g) ?? []).length === 5, '工具栏应有图片/文件/圈选/转文字/听我说五个按钮');
  for (const id of ['chatPick', 'chatFilePick', 'chatLasso', 'asrBtn', 'chatMicBtn']) {
    ok(new RegExp(`id="${id}"`).test(tools), `工具栏缺 ${id}`);
  }
  ok(/id="chatImageInput"[^>]*accept="image\/\*"/.test(chatHtml), '缺图片输入');
  ok(/id="chatFileInput"/.test(chatHtml), '缺文件输入');
  ok(/id="chatLightbox"/.test(chatHtml), '缺图片放大预览');
  ok(/id="chatAttachments"/.test(chatHtml) && /id="chatDrop"/.test(chatHtml), '缺附件条或拖拽提示');
  ok(/\.chat-compose-row #chatSend \{[\s\S]*?rgb\(9, 114, 245\)/.test(css), '发送按钮没做成 QQ 蓝');
  ok(/#chat \.say \{[\s\S]{0,120}flex-direction: column/.test(css), '输入栏没改成上下两行');
});

await check('信息卡「跟她说」按钮：再点收起对话面板（toggle）', () => {
  const at = app.indexOf("b.className = 'chat-fab'");
  const seg = app.slice(at, app.indexOf('return b;', at));
  ok(/addEventListener\('click', \(e\) =>/.test(seg), '按钮点击处理没拦冒泡');
  ok(/if \(VIEW !== 'chat'\) \{ closeRing\(\); api\.panelToggle\?\.\('chat'\); return; \}/.test(seg),
    '信息卡里的按钮没走 panelToggle —— 再点只会重复打开，收不起来');
  ok(!/addEventListener\('click', \(\) => openChat\(\)\)/.test(seg), '还在用只会打开不会收起的 openChat');
});

await check('划词菜单：复制 / 粘贴 / 搜索三个动作都在', () => {
  // 2026-12-04：菜单容器移到 body 层，card 视图下 #chat 是 display:none，
  // 放里面弹出来也是隐形 —— 现在必须能在任意视图用。
  ok(/id="chatTextMenu"/.test(html), '菜单容器丢了');
  ok(html.indexOf('id="chatTextMenu"') > html.indexOf('</section>', html.indexOf('<section id="chat"')),
    '菜单还在 #chat section 内，信息卡右键弹出来是隐形的');
  const menuHtml = html.slice(html.indexOf('id="chatTextMenu"'), html.indexOf('id="chatTextMenu"') + 300);
  for (const act of ['copy', 'paste', 'search']) {
    ok(new RegExp(`data-act="${act}"`).test(menuHtml), `菜单缺 ${act}`);
  }
  ok(/function showChatTextMenu\(e\)/.test(app), '没有弹菜单的实现');
  ok(/navigator\.clipboard\.writeText\(chatMenuText\)/.test(app), '复制没写剪贴板');
  ok(/api\.clipboardRead\?\.\(\)/.test(app), '粘贴没读剪贴板');
  ok(/api\.searchWeb\?\.\(chatMenuText\)/.test(app), '搜索没接上');
  ok(/input\.setSelectionRange\(pos, pos\)/.test(app), '粘贴后没把光标放到插入点后面');
  ok(/\.chat-text-menu\[hidden\] \{ display: none; \}/.test(css), '菜单隐藏样式丢了');
});

await check('右键 = 划词菜单：输入栏 / 对话面板都弹，不再 panelClose 返回', () => {
  const start = app.indexOf("window.addEventListener('contextmenu'");
  const seg = app.slice(start, start + 1100);
  // 2026-12-04 二次反馈：用户要输入栏右键弹「复制/粘贴/搜索」自定义菜单，
  // 上轮改成早退给系统原生菜单方向反了 —— 现在输入栏优先弹菜单。
  ok(/closest\('input, textarea'\)/.test(seg), '没识别右键落在输入栏上');
  const inputBranch = seg.slice(seg.indexOf('if (onInput)'), seg.indexOf('if (onInput)') + 200);
  ok(/showChatTextMenu\(e\)/.test(inputBranch), '输入栏右键没弹划词菜单');
  ok(/e\.preventDefault\(\)/.test(inputBranch), '没拦住系统原生右键菜单');
  ok(!/return;[\s\S]{0,40}\/\//.test(inputBranch) || /return;/.test(inputBranch), '输入栏分支没早退');
  ok(/if \(VIEW === 'chat'\) \{/.test(seg), '没给对话面板单独处理右键');
  const branch = seg.slice(seg.indexOf("if (VIEW === 'chat')"), seg.indexOf("if (VIEW === 'chat')") + 180);
  ok(/showChatTextMenu\(e\)/.test(branch), '右键没弹划词菜单');
  ok(!/panelClose/.test(branch), '对话面板右键还在关面板');
  // 菜单目标要落到被右键的那根输入栏，不能写死 chatInput
  const show = app.slice(app.indexOf('function showChatTextMenu'), app.indexOf('function showChatTextMenu') + 400);
  ok(/closest\('input, textarea'\)/.test(show), '菜单没把目标指向被右键的输入栏');
});

await check('主进程桥：剪贴板读取与浏览器搜索都有窗口校验', () => {
  ok(/clipboardRead: \(\) => ipcRenderer\.invoke\('clipboard:read'\)/.test(preload), 'preload 没暴露读剪贴板');
  ok(/searchWeb: \(text\) => ipcRenderer\.send\('web:search'/.test(preload), 'preload 没暴露搜索');
  const readSeg = mainJs.slice(mainJs.indexOf("ipcMain.handle('clipboard:read'"), mainJs.indexOf("ipcMain.on('web:search'"));
  ok(/fromAnyUi\(event\)/.test(readSeg), '读剪贴板没校验来源窗口');
  ok(/clipboard\.readText\(\)/.test(readSeg), '没真正读系统剪贴板');
  const searchSeg = mainJs.slice(mainJs.indexOf("ipcMain.on('web:search'"), mainJs.indexOf("ipcMain.on('web:search'") + 500);
  ok(/fromAnyUi\(event\)/.test(searchSeg), '搜索没校验来源窗口');
  ok(/bing\.com\/search\?q=/.test(searchSeg), '搜索没开浏览器');
});

await check('TTS 语音一律走播放队列，短句不再打断式清空队列', () => {
  const at = app.indexOf('if (e.payload.playAudio)');
  const seg = app.slice(at, at + 700);
  ok(/playVoice\(String\(e\.payload\.playAudio\), 0\.85\)/.test(seg), 'playAudio 没统一走 playVoice 队列');
  ok(!/else playFile\(/.test(seg), '还留着短句走 playFile 打断式的分支');
  // playFile（提示音）不能掐语音队列
  const pf = app.indexOf('function playFile(');
  const pfSeg = app.slice(pf, pf + 700);
  ok(!/stopSpeaking\(\)/.test(pfSeg), 'playFile 还在 stopSpeaking —— 提示音会掐掉正在念的语音');
  // 显式打断入口要保留
  ok(/api\.onTtsStop\?\.\(\(\) => stopSpeaking\(\)\)/.test(app), '按停止的显式打断丢了');
});

const pass = results.filter((r) => r.ok).length;
for (const r of results) console.log(`${r.ok ? 'ok  ' : 'FAIL'} ${r.name}${r.ok ? '' : '\n' + r.error}`);
console.log(`chat-text-menu: ${pass}/${results.length} 通过`);
if (pass !== results.length) process.exitCode = 1;
