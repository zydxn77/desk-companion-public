import { readAppSource } from './_app-source.mjs';
// 2026-12-03 13:47：所有面板右上角的「置顶」按钮。
// 默认不置顶（用户不要「永远置顶」），每个面板可自己开；状态按 kind 存 appearance.json。
import { readFileSync } from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import test from 'node:test';

const read = (p) => readFileSync(path.resolve(p), 'utf8');
const main = read('shell/main.js');
const preload = read('shell/preload.cjs');
const app = readAppSource();
const html = read('shell/ui/index.html');
const css = read('shell/ui/style.css');
const brain = read('shell/ui/brain.html');

test('主进程：按窗口 kind 置顶、按 appearance.json 持久化、新窗恢复', () => {
  assert.match(main, /let panelTop = \{\}/, '缺置顶状态表');
  assert.match(main, /panelTop = \(await readAppearance\(\)\)\.panelTop/, '开机没读回置顶状态');
  assert.match(main, /function applyPanelTop\(w, kind\)/);
  assert.match(main, /w\.setAlwaysOnTop\(!!panelTop\[kind\]\)/, '没把状态应用到窗口');
  assert.match(main, /ipcMain\.handle\('panel:get-top'/, '缺查询 IPC');
  assert.match(main, /ipcMain\.handle\('panel:set-top'/, '缺切换 IPC');
  assert.match(main, /const kind = panelKindOf\(event\)/, '没按 sender 判面板种类');
  assert.match(main, /fromAnyUi\(event\)/, '没校验窗口来源');
  assert.match(main, /JSON\.stringify\(\{ \.\.\.ap, panelTop \}/, '没写进 appearance.json');
  assert.match(main, /alwaysOnTop: !!panelTop\[kind\]/, '新面板窗没恢复置顶状态');
});

test('preload：暴露 get/set 置顶 API', () => {
  assert.match(preload, /getPanelTop: \(\) => ipcRenderer\.invoke\('panel:get-top'\)/);
  assert.match(preload, /setPanelTop: \(on\) => ipcRenderer\.invoke\('panel:set-top', !!on\)/);
});

test('渲染层：所有面板右上角挂置顶按钮，读状态画按钮、点击切换', () => {
  assert.match(app, /function mountPanelTopBtn\(\)/, '没挂载函数');
  assert.match(app, /#chat \.chat-head, #memory header, #history header, #ledger header, #editor header/, '没覆盖全部子面板');
  assert.match(app, /document\.querySelectorAll\('\.panel-top-btn'\)/, '没统一画按钮状态');
  assert.match(app, /api\.getPanelTop\?\.\(\)/, '没读回置顶状态');
  assert.match(app, /api\.setPanelTop\?\.\(!panelTopOn\)/, '点击没切换置顶');
  assert.match(app, /mountPanelTopBtn\(\);/, 'initTheme 里没调用挂载');
});

test('信息卡置顶是单独图钉按钮（可点切换）、大脑只读页仍是可点按钮', () => {
  assert.match(html, /id="cardTopBtn" class="panel-top-btn pin-only"/, '信息卡置顶没改成纯图钉按钮');
  assert.match(html, /aria-pressed="false"/, '图钉按钮缺开关状态');
  assert.match(app, /getElementById\('cardTopBtn'\)/, '图钉没接回点击切换');
  assert.match(app, /classList\.contains\('pin-only'\)/, '纯图钉按钮没跳过文字刷新');
  assert.match(html, /id="cardHeadBtns"/, '信息卡头部按钮组没了');
  assert.match(brain, /id="brainTopBtn"/, '大脑只读页缺置顶按钮');
  assert.match(brain, /window\.desk\?\.getPanelTop\?\.\(\)/, '大脑页没读置顶状态');
  assert.match(brain, /window\.desk\?\.setPanelTop\?\.\(/, '大脑页没接置顶切换');
});

test('样式：置顶按钮同款胶囊、开启态高亮、不抢拖拽区', () => {
  const seg = css.slice(css.indexOf('.panel-top-btn {'), css.indexOf('.panel-top-btn {') + 500);
  assert.match(seg, /border: 1px solid/, '缺按钮边框');
  assert.match(seg, /-webkit-app-region: no-drag/, '没标 no-drag，点了会拖窗');
  assert.match(css, /\.panel-top-btn\.on \{/, '缺开启态高亮');
  assert.match(css, /#cardHeadBtns #cardTopBtn\.pin-only/, '信息卡纯图钉按钮没适配尺寸');
});
