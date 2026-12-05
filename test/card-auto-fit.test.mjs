import { readAppSource } from './_app-source.mjs';
// 2026-12-03 20:30：用户嫌「拉高后窗口自动弹回」不优雅，改成内容自己撑满窗口。
// 22:00 起进一步要求「拖动窗口改大小时内容自适应」：分区可伸可缩，固定区块不参与伸缩，
// 窗口压矮时底部设置行/主按钮始终可见。窗口尺寸完全交给用户；行高滑块仍只管列表行。
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => readFileSync(path.join(ROOT, p), 'utf8');
const app = readAppSource();
const mainJs = read('shell/main.js');
const preload = read('shell/preload.cjs');
const style = read('shell/ui/style.css');

const results = [];
const check = (name, fn) => {
  try { fn(); results.push({ ok: true, name }); }
  catch (err) { results.push({ ok: false, name, error: String(err?.message ?? err) }); }
};
const ok = (c, w) => { if (!c) throw new Error(w); };

check('渲染层：不再量高度、不再改窗口，只保留非卡片视图的高度上报', () => {
  ok(!/measureCardContentHeight/.test(app), '还在测自然内容高度');
  ok(!/cardResizeIdleTimer/.test(app), '还在等 resize 停手后收回');
  ok(!/panelResizeFit/.test(app), '渲染层还在调自动收回通道');
  const report = app.slice(app.indexOf('function reportCardHeight'), app.indexOf('function settleChat'));
  ok(/if \(VIEW === 'card'\) return;/.test(report), '独立卡片窗没有早退，仍可能被别处改高');
  ok(/api\.reportCardHeight\?\.\(h\)/.test(report), '非卡片视图的高度自适应被误删');
});

check('样式：两个主分区可伸可缩，头部/设置/主按钮/底栏固定，不再用 auto 外边距沉底', () => {
  ok(!/#card\.auto-fit/.test(style), '测量态样式没删干净');
  ok(!/body\[data-view="card"\] #card \.chat-fab \{ margin-top: auto/.test(style),
    '主按钮还在用 margin-top:auto，空白仍会挤在它上面');
  ok(/body\[data-view="card"\] #card > \.chat-fab \{ margin-top: 12px; \}/.test(style),
    '主按钮没恢复常规间距');
  const fixed = style.slice(style.indexOf('body[data-view="card"] #card > #cardHead,'),
    style.indexOf('body[data-view="card"] #card > #telemetryPanel,'));
  for (const sel of ['#cardHead', '#cardSettings', '.chat-fab', '#cardFoot']) {
    ok(fixed.includes(sel), `固定区块 ${sel} 没列进不伸缩组`);
  }
  ok(/flex: 0 0 auto/.test(fixed), '固定区块没设 flex:0 0 auto，窗口压矮时会被挤变形');
  const growAt = style.indexOf('body[data-view="card"] #card > #telemetryPanel,');
  const grow = style.slice(growAt, style.indexOf('body[data-view="card"] #card > .chat-fab', growAt));
  ok(/flex: 1 1 auto; min-height: 0;/.test(grow), '遥测/交互分区不能伸缩，窗口压矮会把底部顶出去');
  ok(/justify-content: space-evenly;/.test(grow), '多余高度没有在分区内部均匀铺开');
  ok(/overflow-y: auto; scrollbar-width: none/.test(grow), '分区被压矮时内部不能滚，内容会被裁掉');
  ok(/#telemetryPanel::-webkit-scrollbar[\s\S]{0,120}#relayPanel::-webkit-scrollbar/.test(grow),
    '分区滚动条没隐藏');
  ok(/body\[data-view="card"\] #card \{ overflow-x: hidden; overflow-y: auto; \}/.test(style),
    '主题块之后没保住卡片自身滚动');
});

check('主进程：收回 IPC 已移除，手动拉尺寸照旧落盘', () => {
  ok(!/panel:resize-fit/.test(mainJs), '主进程还留着自动收回通道');
  ok(!/panelResizeDragging/.test(mainJs), '拖动手柄的收回专用标记没删干净');
  ok(/ipcMain\.on\('panel:resize-by'/.test(mainJs) && /ipcMain\.on\('panel:resize-end'/.test(mainJs),
    '手动拉尺寸的通道被误删');
  const end = mainJs.slice(mainJs.indexOf("ipcMain.on('panel:resize-end'"), mainJs.indexOf("ipcMain.on('panel:resize'"));
  ok(/savePanelPos\(kind\)/.test(end), '松手后没保存新尺寸');
});

check('preload：只删收回通道，旧高度通道不动', () => {
  ok(!/panelResizeFit/.test(preload), 'preload 还暴露 panelResizeFit');
  ok(/panelResize: \(h\) => ipcRenderer\.send\('panel:resize'/.test(preload), '旧通道不该被删');
});

for (const r of results) console.log(`${r.ok ? 'ok' : 'not ok'} - ${r.name}${r.ok ? '' : '\n  ' + r.error}`);
const failed = results.filter((r) => !r.ok).length;
console.log(`\n# tests ${results.length}\n# pass ${results.length - failed}\n# fail ${failed}`);
process.exitCode = failed ? 1 : 0;
