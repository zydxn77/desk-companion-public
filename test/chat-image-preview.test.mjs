import { readAppSource } from './_app-source.mjs';
// 2026-12-02：圆标换图标联动 + 对话记录里发送的图片显示缩略图
import { readFileSync } from 'node:fs';
import path from 'node:path';

const results = [];
const check = (name, fn) => {
  try { fn(); results.push({ ok: true, name }); }
  catch (err) { results.push({ ok: false, name, error: String(err?.message ?? err) }); }
};
const ok = (c, w) => { if (!c) throw new Error(w); };

const app = readAppSource();
const main = readFileSync(path.resolve('shell/main.js'), 'utf8');
const preload = readFileSync(path.resolve('shell/preload.cjs'), 'utf8');
const css = readFileSync(path.resolve('shell/ui/style.css'), 'utf8');

check('信息卡头像点一下换图标，与其他→桌面共用 pickIcon', () => {
  const click = app.slice(app.indexOf("getElementById('cardAvatar')?.addEventListener('click'"), app.indexOf("getElementById('cardAvatar')?.addEventListener('keydown'"));
  ok(/pickIcon\(\);/.test(click), '头像点击没接换图标');
  ok(/function pickIcon\(\)/.test(app) && /api\.pickIcon\?\.\(\)/.test(app), '换图标没抽成共用函数');
  ok(/local\.pickIcon'\) \{ pickIcon\(\)/.test(app), '菜单项没共用 pickIcon');
  ok(!/#cardBubble \{ display: none !important/.test(css), '桌面绿泡被误藏');
});

check('主进程放行 readChatImage，但只认 data/images 下的图片', () => {
  ok(/ipcMain\.handle\('chat:read-image'/.test(main), '缺 chat:read-image handler');
  ok(/fromAnyUi\(event\)/.test(main.slice(main.indexOf("ipcMain.handle('chat:read-image'"), main.indexOf("ipcMain.handle('chat:pick-image'"))),
    'read-image 没做来源校验');
  ok(/chatImagesDir\(\)/.test(main) && /startsWith\(base\)/.test(main), '没做目录白名单，能读任意文件');
  ok(/\^\[A-Za-z0-9\._-]+\\?\.\(png\|jpe\?g\|webp\|gif\|bmp\)/.test(main) ||
    /\(png\|jpe\?g\|webp\|gif\|bmp\)/.test(main), '没限制图片扩展名');
  ok(/readChatImage:/.test(preload) && /chat:read-image/.test(preload), 'preload 没暴露 readChatImage');
});

check('对话记录把（图片：路径）渲染成真缩略图', () => {
  ok(/function renderChatText/.test(app), '缺对话文本渲染函数');
  const fn = app.slice(app.indexOf('function renderChatText'), app.indexOf('function chatLine'));
  ok(/图片\|文件/.test(fn) && /\[\^）\]\+/.test(fn), '没识别（图片/文件：…）标记');
  ok(/createElement\('img'\)/.test(fn) && /\.src = src/.test(fn), '没创建 img 并填 data URL');
  ok(/api\.readChatImage\?\.\(m\[2\]\)/.test(fn), '没走 IPC 读图片');
  ok(/chatFileCard\(path, name, size\)/.test(fn), '文件标记没渲染成卡片');
  ok(/fallback/.test(fn), '读不到图片时没保留原文字');
  ok(/renderChatText\(node, text\)/.test(app), 'settleChat 还在用 textContent 抹掉图片');
  ok(/#chatLog \.chat-img \{[\s\S]{0,300}max-width/.test(css), '缩略图没样式');
});

check('文件附件：选择 / 落盘 / 打开都有来源与目录白名单，图片可放大', () => {
  for (const ch of ['chat:save-file', 'chat:pick-file', 'chat:open-file']) {
    ok(new RegExp(`ipcMain\\.handle\\('${ch.replace(':', '\\:')}'`).test(main), `缺 ${ch} handler`);
  }
  const openSeg = main.slice(main.indexOf("ipcMain.handle('chat:open-file'"));
  ok(/fromAnyUi\(event\)/.test(openSeg) && /startsWith\(base\)/.test(openSeg), '打开文件没校验来源/目录');
  ok(/saveChatFile:/.test(preload) && /pickChatFile:/.test(preload) && /openChatFile:/.test(preload), 'preload 没暴露文件附件 API');
  ok(/function openChatLightbox/.test(app) && /async function appendFileToChat/.test(app), '渲染层没接附件与放大预览');
  ok(/#chat \.chat-lightbox \{/.test(css), '缺图片放大遮罩样式');
});

const failed = results.filter((r) => !r.ok);
for (const r of results) console.log(`${r.ok ? 'ok  ' : 'FAIL'} ${r.name}${r.error ? `\n  ${r.error}` : ''}`);
console.log(`chat-image-preview: ${results.length - failed.length}/${results.length} 通过`);
if (failed.length) process.exitCode = 1;
