import { readAppSource } from './_app-source.mjs';
// 2026-12-03：子面板字号调节。
// 用户反馈：跟他说/记忆/历史/账本/摆菜单这些子面板字偏小、留白多；信息卡本体信息密集不动。
// 方案：预设档位保留在子选项，主入口是「其他」清单里内嵌的连续滑块 100%–150%（步进 5%），
//       滑块/标题栏小滑块/滚轮都走同一个 panelFont；渲染层写 --panel-font-scale 只放大文字，
//       窗口尺寸不随字号变化（2026-12-03 21:00 用户改口）。
// 2026-12-03 19:50：字号/行高两条入口从信息卡搬进「其他」一级清单。
// 2026-12-03 14:44：标题栏字号按钮改成可拖动小滑块，操作按钮收进 .head-actions 靠右成组。
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => readFileSync(path.join(ROOT, p), 'utf8');
const app = readAppSource();
const mainJs = read('shell/main.js');
const preload = read('shell/preload.cjs');
const css = read('shell/ui/style.css');
const html = read('shell/ui/index.html');
const brain = read('shell/ui/brain.html');

const results = [];
const check = (name, fn) => {
  try { fn(); results.push({ ok: true, name }); }
  catch (err) { results.push({ ok: false, name, error: String(err?.message ?? err) }); }
};
const ok = (c, w) => { if (!c) throw new Error(w); };

check('主进程：连续字号 100%–150% + 只改文字不改窗口 + 存 appearance.json', () => {
  ok(/const PANEL_FONT_LEVELS = \[1, 1\.15, 1\.3, 1\.5\]/.test(mainJs), '预设档位表丢了（「其他」清单还要用）');
  ok(/const PANEL_FONT_MIN = 1;/.test(mainJs), '缺字号下限');
  ok(/const PANEL_FONT_MAX = 1\.5;/.test(mainJs), '缺字号上限');
  ok(/const PANEL_FONT_STEP = 0\.05;/.test(mainJs), '缺字号步进');
  ok(/Math\.round\(\(clamped - PANEL_FONT_MIN\) \/ PANEL_FONT_STEP\)/.test(mainJs), '还是就近跳档，不是连续滑块');
  ok(!/PANEL_FONT_VIEWS/.test(mainJs), '主进程还留着 5 个子面板白名单，没放开到全体面板');
  ok(/function applyPanelFont\(w, kind\) \{/.test(mainJs) && !/PANEL_FONT_VIEWS\.has/.test(mainJs), 'applyPanelFont 还在按 kind 过滤');
  ok(/sendBoth\('appearance:panel-font', zoom\)/.test(mainJs), '字号改动没广播给全部面板');
  ok(/w\.webContents\.send\('appearance:panel-font', currentPanelFont\)/.test(mainJs), '没给新窗补推字号数值');
  ok(!/\.setZoomFactor\(/.test(mainJs), '还在用 setZoomFactor 整窗缩放（字号应该只改文字）');
  ok(/function panelBaseSize/.test(mainJs) && /function panelScaledSize/.test(mainJs), '缺尺寸换算别名');
  ok(/Math\.round\(b\.width\)/.test(mainJs) && /Math\.round\(b\.height\)/.test(mainJs), '保存面板尺寸时还除了字号，会和窗口脱钩');
  ok(!/Math\.round\(base\.w \* z\)/.test(mainJs), '显示尺寸还乘了字号，窗口会跟着变大');
  ok(/fontScaleMigrated/.test(mainJs), '旧存档的基准尺寸没迁移，升级后窗口会突然缩小');
  ok(/function clampPanelFont/.test(mainJs), '缺字号钳制');
  ok(/JSON\.stringify\(\{ \.\.\.ap, panelFont: zoom \}/.test(mainJs), '没把字号写进 appearance.json');
  ok(/readFileSync\(appearanceFile\(\)/.test(mainJs), '开机没同步读字号（会闪一下默认大小）');
  ok(/applyPanelFont\(w, kind\);/.test(mainJs), '新面板窗没补推字号');
});

check('主进程：IPC 通道 + 来源校验 + 跨窗广播', () => {
  ok(/ipcMain\.handle\('appearance:get-panel-font'/.test(mainJs), '缺读字号通道');
  ok(/ipcMain\.handle\('appearance:preview-panel-font', \(event, v\)/.test(mainJs), '缺拖动中的轻量预览通道');
  const preview = mainJs.slice(mainJs.indexOf("ipcMain.handle('appearance:preview-panel-font'"), mainJs.indexOf("ipcMain.handle('appearance:set-panel-font'"));
  ok(/sendBoth\('appearance:panel-font', zoom\)/.test(preview), '预览没把字号广播给各窗写 CSS 变量');
  ok(!/setZoomFactor|w\.setBounds|writeFile|appearanceFile\(\)/.test(preview), '预览里还在缩放/resize / 写盘，拖动会闪');
  ok(/ipcMain\.handle\('appearance:set-panel-font', async \(event, v\)/.test(mainJs), '缺写字号通道');
  ok(/panelFontWriteSeq/.test(mainJs) && /seq === panelFontWriteSeq/.test(mainJs), '并发提交没去重，旧值可能后写覆盖');
  const seg = mainJs.slice(mainJs.indexOf("ipcMain.handle('appearance:set-panel-font'"), mainJs.indexOf("ipcMain.handle('appearance:set-panel-font'") + 500);
  ok(/fromAnyUi\(event\)/.test(seg), '写字号没做来源校验');
  ok(/sendBoth\('appearance:panel-font', zoom\)/.test(mainJs), '改字号后没广播给其它面板窗');
});

check('preload：暴露读写与广播监听', () => {
  ok(/getPanelFont: \(\) => ipcRenderer\.invoke\('appearance:get-panel-font'\)/.test(preload), '缺 getPanelFont');
  ok(/previewPanelFont: \(v\) => ipcRenderer\.invoke\('appearance:preview-panel-font'/.test(preload), '缺 previewPanelFont');
  ok(/setPanelFont: \(v\) => ipcRenderer\.invoke\('appearance:set-panel-font'/.test(preload), '缺 setPanelFont');
  ok(/onPanelFont: \(cb\)/.test(preload) && /ipcRenderer\.on\('appearance:panel-font'/.test(preload), '缺 onPanelFont 广播');
});

check('「其他」清单：内嵌字号滑块，支持拖动 + 滚轮', () => {
  ok(!/id="panelFontRange"|id="panelFontBtn"/.test(html), '字号滑块还在信息卡里');
  ok(/key: 'panelFont', label: '面板字号', setting: 'panelFont'/.test(app), '「其他」清单缺字号行');
  ok(/mountOtherRange\(btn, v, entry\.key\)/.test(app), '「其他」清单没内嵌滑块');
  ok(/range\.min = isFont \? '100' : '24'/.test(app) && /range\.max = isFont \? '150' : '56'/.test(app)
    && /range\.step = isFont \? '5' : '2'/.test(app), '字号滑块范围/步进不对');
  ok(/function stepPanelFontByWheel/.test(app), '缺滚轮步进函数');
  ok(/range\.addEventListener\('wheel', onWheel/.test(app) && /btn\.addEventListener\('wheel', onWheel/.test(app),
    '滑块本体/整行没接滚轮');
  ok(/function previewPanelFont/.test(app) && /api\.previewPanelFont\?\.\(panelFontZoom\)/.test(app), '缺拖动中的轻量预览函数');
  ok(/range\.addEventListener\('input', \(e\) => \{[\s\S]{0,120}previewPanelFont/.test(app), '滑块 input 还在走落盘提交');
  ok(/range\.addEventListener\('change', \(e\) => \{[\s\S]{0,180}commitPanelFont/.test(app), '滑块松手没落盘');
  ok(/paintOtherRange\('panelFont', pct, `\$\{pct\}%`\)/.test(app), '「其他」清单没同步字号读数');
  ok(/range\.addEventListener\('input', \(e\) => previewPanelFont/.test(app), '标题栏滑块 input 还在走落盘提交');
  ok(/api\.getPanelFont\?\.\(\)\.then\(\(z\) => applyPanelFontValue\(z\)\)/.test(app), '开机没读回字号');
  ok(/api\.onPanelFont\?\.\(\(z\) => applyPanelFontValue\(z\)\)/.test(app), '没听跨窗广播');
});

check('渲染层：滑块/标题栏按钮/「其他」清单共用同一真源', () => {
  ok(/const PANEL_FONT_LEVELS = \[1, 1\.15, 1\.3, 1\.5\]/.test(app), '前端预设档位与主进程不一致');
  ok(/const PANEL_FONT_NAME = \{ 1: '标准', 1\.15: '大', 1\.3: '更大', 1\.5: '最大' \}/.test(app), '预设档位名不对');
  ok(/const PANEL_FONT_MIN = 1;/.test(app) && /const PANEL_FONT_MAX = 1\.5;/.test(app), '前端字号范围不对');
  ok(/function clampPanelFont/.test(app) && /function commitPanelFont/.test(app), '缺钳制/提交函数');
  ok(/function mountPanelFontSteps/.test(app) && /\.panel-font-step/.test(app), '标题栏快捷字号控件没挂');
  ok(/function headActions/.test(app) && /function addHeadAction/.test(app), '没把标题栏操作收成右侧一组');
  ok(/range\.className = 'panel-font-range'/.test(app) && /wrap\.className = 'panel-font-step'/.test(app), '标题栏字号没做成滑块');
  ok(/val\.className = 'panel-font-val'/.test(app) && /val\.textContent = `\$\{pct\}%`/.test(app), '标题栏滑块缺百分比读数');
  ok(/range\.addEventListener\('input'/.test(app) && /wrap\.addEventListener\('wheel'/.test(app), '标题栏滑块没接拖动/滚轮');
  ok(/const PANEL_FONT_STEP_VIEWS = \['chat', 'memory', 'history', 'ledger', 'editor'\]/.test(app), '快捷控件白名单丢了');
  ok(/PANEL_FONT_STEP_VIEWS\.includes\(VIEW\)/.test(app), '快捷控件没限制在留白多的面板');
  ok(!/PANEL_FONT_VIEWS/.test(app), '渲染层还留着旧的缩放白名单命名，容易误解');
  ok(/面板字号：\$\{Math\.round\(panelFontZoom \* 100\)\}%（全体面板）/.test(app), '松手提示没说明作用于全体面板');
  ok(/key: 'panelFont', label: '面板字号', setting: 'panelFont'/.test(app), '「其他」清单缺面板字号行');
  ok(/if \(setting === 'panelFont'\)/.test(app), 'optionsFor 缺字号预设');
  ok(/status:panelFont/.test(app), '字号行没排在主题旁边');
  ok(/if \(key === 'panelFont'\) return `\$\{panelFontLabel/.test(app), 'otherValue 没显示连续字号');
  ok(/function panelFontLabel/.test(app), '缺连续字号的名称映射');
});

check('样式：滑块/按钮 theme 化、不抢拖拽区', () => {
  ok(/#otherList \.range-input \{/.test(css), '缺字号/行高滑块样式');
  ok(/-webkit-app-region: no-drag/.test(css.slice(css.indexOf('#otherList .range-input {'), css.indexOf('#otherList .range-input {') + 400)), '滑块没标 no-drag，点了会拖窗');
  ok(/#otherList button\.range-row \.v::after \{ content: none; \}/.test(css), '滑块行不该带设置行的 › 箭头');
  ok(/\.head-actions \{/.test(css) && /\.head-actions \.panel-top-btn \{ margin-left: 0; \}/.test(css), '标题栏操作组样式没接上');
  ok(/\.panel-font-step \{/.test(css), '缺字号滑块容器样式');
  ok(/-webkit-app-region: no-drag/.test(css.slice(css.indexOf('.panel-font-step {'), css.indexOf('.panel-font-step {') + 500)), '字号滑块没标 no-drag，点了会拖窗');
  ok(/\.panel-font-range \{/.test(css) && /\.panel-font-range::-webkit-slider-thumb/.test(css), '缺小滑块本体/滑块头样式');
  ok(/\.panel-font-val \{/.test(css) && /font-size: calc\(10px \* var\(--panel-font-scale/.test(css.slice(css.indexOf('.panel-font-val {'), css.indexOf('.panel-font-val {') + 240)), '缺字号读数样式');
  ok(/--panel-font-scale: 1;/.test(css) && /font-size: calc\([0-9.]+px \* var\(--panel-font-scale, 1\)\)/.test(css), 'CSS 字号没走面板字号变量');
  ok(/applyPanelFontValue[\s\S]{0,220}setProperty\('--panel-font-scale'/.test(app), '渲染层没写面板字号变量');
  ok(/var\(--panel-font-scale/.test(brain), '大脑独立页没接面板字号变量');
  ok(/getPanelFont\?\.\(\)\.then\(applyFontScale\)/.test(brain) && /onPanelFont\?\.\(applyFontScale\)/.test(brain), '大脑页没读档/听广播');
});

for (const r of results) console.log(`${r.ok ? 'ok' : 'not ok'} - ${r.name}${r.ok ? '' : '\n  ' + r.error}`);
const failed = results.filter((r) => !r.ok).length;
console.log(`\n# tests ${results.length}\n# pass ${results.length - failed}\n# fail ${failed}`);
process.exitCode = failed ? 1 : 0;
