import { readAppSource } from './_app-source.mjs';
// 2026-11-25：快捷输入栏的两种呼出方式收敛。
// 1) 移除「悬停圆标 1 秒自动弹输入栏」，只保留左键点圆标呼出；
// 2) 代说开着时输入栏一直置顶（不自动收），关掉才恢复 3 秒收起。
import { readFileSync } from 'node:fs';
import path from 'node:path';

const results = [];
const check = (name, fn) => {
  try { fn(); results.push({ ok: true, name }); }
  catch (err) { results.push({ ok: false, name, error: String(err?.message ?? err) }); }
};
const ok = (c, w) => { if (!c) throw new Error(w); };

const app = readAppSource();
const quickHtml = readFileSync(path.resolve('shell/ui/quick-input.html'), 'utf8');
const mainJs = readFileSync(path.resolve('shell/main.js'), 'utf8');

check('悬停计时器变量与 1 秒弹栏逻辑都移除', () => {
  ok(!/dotHoverAt|dotHoverCool|quickDone/.test(app), 'app.js 还留着悬停弹栏的状态变量');
  ok(!/now - dotHoverAt >= 1000/.test(app), '还留着「悬停 1 秒弹输入栏」判定');
  ok(!/api\.onQuickClosed\?\./.test(app), '还留着给悬停重开用的 quick:closed 回调');
});

check('左键点圆标 = 只切换「跟他说」子面板（2026-12-03 改）', () => {
  ok(!/api\.quickToggle\?\.\(\)/.test(app), '左键不该再呼出 quick-input 快捷栏');
  const dotBlock = app.slice(app.indexOf('// 2026-12-03：左键点圆标头像'), app.indexOf('// 2026-12-03：左键点圆标头像') + 900);
  ok(/api\.panelToggle\?\.\('chat'\)/.test(dotBlock), '左键没切换到跟他说面板');
  ok(!/pickIcon\(\);/.test(dotBlock), '左键还在换图标');
  ok(/左键点圆标头像 = 只切换「跟他说」独立子面板/.test(app), '缺行为说明注释');
  ok(/ipcMain\.on\("quick:toggle"/.test(mainJs) && /quickWin\.isVisible\(\)/.test(mainJs), '主进程 quick toggle 仍保留给其他入口');
});

check('绿泡点击开关星图：不弹徽标/提示，也不开信息卡', () => {
  const bubble = app.slice(app.indexOf('// 圆标右下小泡'), app.indexOf('// —— 径向盘 ——'));
  ok(!/badge\.hidden = !badge\.hidden/.test(bubble) && !/flash\(/.test(bubble), '绿泡点击还在弹徽标或提示');
  ok(/api\.panelToggle\?\.\('brain'\)/.test(bubble), '绿泡点击没有切换运行状态星图（再点一次要能关）');
  ok(!/api\.panelToggle\?\.\('card'\)/.test(bubble), '绿泡还在开信息卡（已改到径向盘/右键）');
  ok(/hub-offline/.test(app) && /hub-connecting/.test(app), '绿泡没随中枢状态变色');
  ok(/ipcMain\.on\('panel:toggle'/.test(mainJs) && /w\.isVisible\(\)/.test(mainJs), '主进程 panel:toggle 仍按可见性开关');
});

check('onCursorPoint 只判指针进出与窗口穿透，不弹输入栏', () => {
  const fn = app.slice(app.indexOf('api.onCursorPoint?.(('), app.indexOf('function beginDrag('));
  ok(!/quickInput/.test(fn), 'onCursorPoint 里不该再碰 quickInput');
  ok(/setInteractive\(inside\)/.test(fn), '鼠标穿透判定要保留');
});

check('代说/队友开启 = 输入栏一直置顶（不设 3 秒定时器）', () => {
  const arm = quickHtml.slice(quickHtml.indexOf('const arm = () => {'), quickHtml.indexOf('const applySpeak'));
  ok(/if \(speakMode \|\| teamMode\) return;/.test(arm), 'arm() 在代说或队友开着时没早退');
  ok(/setTimeout\(\(\) => api\.close\(\), 3000\)/.test(arm), '普通聊天态仍要 3 秒自动收');
  ok(/代说 \/ 队友开着 = 一直置顶/.test(arm), '缺行为说明注释');
});

check('代说状态切换后立刻重算置顶（点击 + 跨面板同步）', () => {
  ok(/api\.setSpeakMode\(speakMode\);\s*\/\/[^\n]*\n\s*q\.focus\(\); arm\(\);/.test(quickHtml), '点代说后没重算 arm()');
  ok(/api\.onSpeakMode\?\.\(\(on\) => \{ speakMode = !!on; applySpeak\(\); arm\(\); \}\)/.test(quickHtml), '跨面板同步后没重算 arm()');
  ok(/api\.onShow\(\(d\) => \{[\s\S]*?q\.focus\(\); arm\(\);/.test(quickHtml), '每次显示要按当前代说态重算 arm()');
});

check('输入栏窗口本身就是 topmost（screen-saver 级），不会被游戏盖住', () => {
  ok(/alwaysOnTop: true/.test(mainJs), '快捷栏窗口没开 alwaysOnTop');
  ok(/quickWin\.setAlwaysOnTop\(true, "screen-saver"\)/.test(mainJs), '没把快捷栏设到 screen-saver 级');
});

check('快捷栏跟随全应用主题（打开时补推 + 换肤即时推）', () => {
  ok(/getTheme: \(\) => ipcRenderer\.invoke\('appearance:get-theme'\)/.test(readFileSync(path.resolve('shell/quick-input-preload.cjs'), 'utf8')),
    'preload 没暴露 getTheme');
  ok(/quickWin\?\.webContents\.send\('quick:theme', theme\)/.test(mainJs), '换肤时没推给快捷栏');
  ok(/quickWin\.webContents\.send\('quick:theme', currentTheme\)/.test(mainJs), '打开快捷栏时没补推当前主题');
  ok(/body\[data-theme="cyber"\]|var\(--qi-accent\)/.test(quickHtml), '快捷栏 CSS 没走主题变量');
});

check('代说发送后不收栏，能连着喊下一句（页面 + 主进程都放行）', () => {
  ok(/if \(speakMode \|\| teamMode\) \{ q\.focus\(\); arm\(\); \}\s*\n\s*else api\.close\(\);/.test(quickHtml),
    '页面 submit() 在代说/队友态仍调 api.close()');
  const send = mainJs.slice(mainJs.indexOf('ipcMain.on("quick:send"'), mainJs.indexOf('// 2026-11-25：把「中枢发起'));
  ok(/if \(!isSpeak\) hideQuickInput\(\);/.test(send), '主进程 quick:send 无条件 hideQuickInput 了');
  ok(!/^[^\n]*\n[^\n]*\n\s*hideQuickInput\(\);\s*\n\s*if \(!t\) return;/m.test(send), '主进程还在发送前就收栏');
});

const passed = results.filter((r) => r.ok).length;
for (const r of results) console.log(`${r.ok ? 'ok  ' : 'FAIL'} ${r.name}${r.error ? '\n     ' + r.error : ''}`);
console.log(`quick-input-behavior: ${passed}/${results.length} 通过`);
if (passed !== results.length) process.exit(1);
