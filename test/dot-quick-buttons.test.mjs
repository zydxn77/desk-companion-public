import { readAppSource } from './_app-source.mjs';
// 2026-12-02：信息卡按钮归位 + 圆标下方两个缩略开关。
// 1) 信息卡去掉「对话框」，圈选移进「跟他说」发送栏；
// 2) 蓝泡泡切划词工具条启用态，小对话栏切快捷对话栏显隐；
// 3) 信息卡退出按钮常驻红框。
import { readFileSync } from 'node:fs';
import path from 'node:path';

const results = [];
const check = (name, fn) => {
  try { fn(); results.push({ ok: true, name }); }
  catch (err) { results.push({ ok: false, name, error: String(err?.message ?? err) }); }
};
const ok = (c, w) => { if (!c) throw new Error(w); };

const html = readFileSync(path.resolve('shell/ui/index.html'), 'utf8');
const css = readFileSync(path.resolve('shell/ui/style.css'), 'utf8');
const app = readAppSource();
const mainJs = readFileSync(path.resolve('shell/main.js'), 'utf8');
const preload = readFileSync(path.resolve('shell/preload.cjs'), 'utf8');

const card = html.slice(html.indexOf('<section id="card"'), html.indexOf('<section id="chat"'));
const chat = html.slice(html.indexOf('<section id="chat"'), html.indexOf('</section>', html.indexOf('<section id="chat"')));
const dot = html.slice(html.indexOf('<div id="dot">'), html.indexOf('<div id="toast"'));

check('信息卡撤掉对话框入口，圈选移进跟他说面板', () => {
  ok(!/id="cardDialogueBtn"/.test(card), '信息卡还有对话框按钮');
  ok(!/id="cardChatLasso"/.test(card), '信息卡还有圈选按钮');
  ok(/id="chatLasso"/.test(chat), '跟他说面板缺圈选按钮');
  ok(/getElementById\('chatLasso'\)/.test(app) && /api\.startLasso\?\.\(\)/.test(app), '圈选没接主进程');
  ok(!/getElementById\('cardDialogueBtn'\)/.test(app), '信息卡对话框按钮的监听没清掉');
});

check('蓝泡泡在绿泡与对话栏缩略中点 + 缩略在圆标下方，且都缩小了', () => {
  ok(/id="dotQuick"/.test(dot), '圆标下方缺快捷开关容器');
  ok(/id="selToolBubble"/.test(dot) && /id="quickBarMini"/.test(dot), '蓝泡泡/对话栏缩略缺一个');
  const blue = css.match(/#selToolBubble \{[\s\S]*?\n\}/)?.[0] ?? '';
  const mini = css.match(/#quickBarMini \{[\s\S]*?\n\}/)?.[0] ?? '';
  ok(/width:\s*12px/.test(blue) && /width:\s*26px/.test(mini), '两个缩略没缩小（蓝 12px / 栏 26px）');
  ok(/left:\s*calc\(50% \+ 9px\)/.test(blue) && /top:\s*calc\(100% - 1px\)/.test(blue),
    '蓝泡泡没放在绿泡与对话栏缩略的中点');
  ok(!/right:\s*10px/.test(blue), '蓝泡泡还贴在旧位置（绿泡左边）');
  ok(!/^[\s\S]*id="dotQuick"[\s\S]*id="selToolBubble"/.test(dot), '蓝泡泡还在 dotQuick 里，没贴到绿泡');
  ok(/#dotQuick \{[\s\S]{0,400}top: calc\(100% \+ 6px\)/.test(css), '缩略没挂在圆标下方');
  ok(/#selToolBubble\.off/.test(css) && /#quickBarMini\.on/.test(css), '缩略开关缺启用/关闭态样式');
  ok(/body\.mode-ring #selToolBubble, body\.dock-pill #selToolBubble \{ display: none; \}/.test(css),
    '径向盘/胶囊态没藏起蓝泡泡');
});

check('缩略按钮能点到、不会误拖圆标', () => {
  ok(/function onDotQuickAt/.test(app) && /if \(onDotQuickAt\(x, y\)\) return true;/.test(app),
    '穿透命中没放行缩略按钮');
  ok(/closest\?\.\('#dotQuick, #selToolBubble'\)/.test(app), '按下缩略按钮会误起拖窗');
  ok(/for \(const id of \['dotQuick', 'selToolBubble'\]\)/.test(app), '蓝泡泡移出 dotQuick 后没进穿透判定');
  ok(/handle\.addEventListener\('pointerdown'[\s\S]{0,160}e\.stopPropagation\(\)/.test(app),
    '缩略按钮没拦冒泡，会误触圆标');
});

check('蓝泡泡切的是划词工具条启用态（真源在主进程）', () => {
  ok(/let selToolEnabled = true/.test(mainJs), '主进程缺划词工具条启用态');
  ok(/seltool-state\.json/.test(mainJs) && /saved\?\.enabled/.test(mainJs), '启用态没持久化');
  ok(/function showSelTool\(sel\) \{\s*if \(!selToolEnabled\) return;/.test(mainJs), '关闭后仍会弹工具条');
  ok(/ipcMain\.on\('seltool:toggle'/.test(mainJs) && /ipcMain\.handle\('seltool:get-state'/.test(mainJs),
    '主进程缺 toggle / 状态读取');
  ok(/sendBoth\('seltool:state', selToolEnabled\)/.test(mainJs), '状态没广播给所有 UI');
  ok(/selToolToggle:/.test(preload) && /selToolState:/.test(preload) && /onSelToolState:/.test(preload),
    'preload 没暴露蓝泡泡接口');
  ok(/api\.selToolToggle\?\.\(\)/.test(app) && /api\.onSelToolState\?\./.test(app), '渲染层没接蓝泡泡');
});

check('对话栏缩略切快捷对话栏显隐', () => {
  ok(/function quickBarVisible\(\)/.test(mainJs) && /function broadcastQuickState\(\)/.test(mainJs),
    '主进程缺快捷栏可见性真源');
  ok(/broadcastQuickState\(\);/.test(mainJs), '显隐后没广播状态');
  ok(/ipcMain\.handle\("quick:get-state"/.test(mainJs), '主进程没暴露状态读取');
  ok(/quickBarToggle:/.test(preload) && /quickBarState:/.test(preload) && /onQuickBarState:/.test(preload),
    'preload 没暴露对话栏缩略接口');
  ok(/api\.quickBarToggle\?\.\(\)/.test(app) && /api\.onQuickBarState\?\./.test(app), '渲染层没接对话栏缩略');
});

check('气泡窗不重复、隐藏时收藏：避免透明窗挡住桌面图标点击', () => {
  ok(/const dialogueWins = new Set\(\)/.test(mainJs) && /let dialogueCreating = null/.test(mainJs),
    '气泡窗没有登记表和并发保护');
  ok(/if \(dialogueCreating\) return dialogueCreating;/.test(mainJs), '并发创建仍会造出多个气泡窗');
  ok(/for \(const old of \[\.\.\.dialogueWins\]\)/.test(mainJs) && /old\.close\(\)/.test(mainJs),
    '旧气泡窗没被清理');
  ok(/function hideAllDialogueWindows\(\)/.test(mainJs) && /if \(!dialogueEnabled\) hideAllDialogueWindows\(\)/.test(mainJs),
    '关气泡时没把所有实例收掉');
  ok(/for \(const w of dialogueWins\)[\s\S]{0,200}webContents\.send\(channel, value\)/.test(mainJs),
    '广播没覆盖所有气泡窗，旧实例收不到 auto-hide');
  ok(/const w = \[\.\.\.dialogueWins\]\.find\(\(x\) => !x\.isDestroyed\(\) && x\.webContents === event\.sender\)/.test(mainJs),
    'auto-hide 只认当前窗，旧实例会一直可见地吃点击');
});

check('退出按钮常驻红框', () => {
  const base = css.match(/#cardExit \{[\s\S]*?\n\}/)?.[0] ?? '';
  ok(/border:\s*1px solid rgba\(var\(--bad-rgb\)/.test(base), '退出按钮没有红框');
  const cyber = css.match(/body\[data-theme="cyber"\] #cardExit \{[\s\S]*?\n\}/)?.[0] ?? '';
  ok(/border:\s*1px solid rgba\(var\(--bad-rgb\)/.test(cyber), 'cyber 主题没跟上红框');
});

for (const r of results) console.log(`${r.ok ? 'ok  ' : 'FAIL'} ${r.name}${r.ok ? '' : '\n  ' + r.error}`);
console.log(`dot-quick-buttons: ${results.filter((r) => r.ok).length}/${results.length} 通过`);
if (results.some((r) => !r.ok)) process.exitCode = 1;
