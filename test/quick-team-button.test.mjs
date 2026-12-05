import { readAppSource } from './_app-source.mjs';
// 2026-11-29：快捷输入栏的「队友」按钮。
// 队友模式真源在信息卡(app.js)，主进程只存镜像；快捷栏点按钮转发请求、收状态广播。
// 开着队友时快捷栏一直置顶、打字直接念给队友（同代说，走 tts.speak，不走大脑）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const html = readFileSync('shell/ui/quick-input.html', 'utf8');
const quickPreload = readFileSync('shell/quick-input-preload.cjs', 'utf8');
const preload = readFileSync('shell/preload.cjs', 'utf8');
const main = readFileSync('shell/main.js', 'utf8');
const app = readAppSource();

test('快捷栏有队友按钮，亮/灭文案与代说同款', () => {
  assert.match(html, /<button id="team" type="button"[^>]*>队友<\/button>/, '缺队友按钮');
  assert.match(html, /#speak,#team\{/, '队友按钮没套用代说的按钮样式');
  assert.match(html, /#speak\.on,#team\.on\{/, '队友按钮没有高亮样式');
  assert.match(html, /teamBtn\.textContent = teamMode \? '队友·开' : '队友';/, '队友按钮文案没跟随状态');
  assert.match(html, /teamBtn\.setAttribute\('aria-pressed', String\(teamMode\)\);/, '缺 aria-pressed');
});

test('点队友只转发请求，快捷栏不自己改状态（避免双真源）', () => {
  const seg = html.slice(html.indexOf("teamBtn.addEventListener('click'"), html.indexOf("q.addEventListener('keydown'"));
  assert.match(seg, /api\.toggleTeam\(\);/, '没把切换请求转给主进程');
  assert.doesNotMatch(seg, /teamMode = !teamMode/, '快捷栏不该自己翻转队友状态');
  assert.match(seg, /q\.focus\(\); arm\(\);/, '点完要重算置顶计时');
});

test('队友态由主进程广播回来，按钮/占位/置顶一起重算', () => {
  assert.match(html, /api\.onTeamMode\?\.\(\(on\) => \{ teamMode = !!on; applyTeam\(\); applySpeak\(\); arm\(\); \}\)/,
    '收到队友状态后没重算按钮、占位和 arm()');
  assert.match(html, /if \(typeof d\.teamMode === 'boolean'\) teamMode = d\.teamMode;/, 'onShow 没带队友状态');
  assert.match(html, /applySpeak\(\); applyTeam\(\);/, '显示时没刷新队友按钮');
  assert.match(html, /teamMode\s*\n\s*\? '打字直接说给队友；「？问题」让她答完念给队友/, '占位文字没讲清队友模式的关键命令');
});

test('队友态发送走直念，声音进 VM 且栏不自动收', () => {
  assert.match(html, /api\.send\(text, speakMode \|\| teamMode\);/, '队友态没按直念模式发送');
  // 队友态仍走直念（tts.speak）；只有「？问题」才改走 chat（关键命令）。
  assert.match(main, /const isSpeak = !isAsk && \(mode === true \|\| \(mode == null && \(speakMode \|\| teamMode\)\)\);/,
    '主进程没把队友态当直念（问号命令除外）');
  assert.match(main, /if \(!isSpeak\) hideQuickInput\(\);/, '直念态仍会发完就收栏');
});

test('主进程只存镜像：状态来自 UI，切换请求只转给主窗', () => {
  assert.match(main, /ipcMain\.on\('team:state'/, '缺 team:state 上报口');
  const stateSeg = main.slice(main.indexOf("ipcMain.on('team:state'"), main.indexOf("ipcMain.on('team:toggle'"));
  assert.match(stateSeg, /if \(!fromAnyUi\(event\)\) return;/, '没校验来源');
  assert.match(stateSeg, /w\.webContents\.send\('team:mode', teamMode\)/, '没把状态广播给各窗');
  assert.match(main, /ipcMain\.on\('team:toggle'/, '缺 team:toggle 转发口');
  const toggleSeg = main.slice(main.indexOf("ipcMain.on('team:toggle'"), main.indexOf('ipcMain.on("quick:send"'));
  assert.match(toggleSeg, /win\.webContents\.send\('team:toggle-request'\)/, '没转给主窗');
  assert.doesNotMatch(toggleSeg, /panelWins/, '不能广播给面板窗——每个面板也跑 app.js，会各切一次');
  assert.match(main, /quickWin\.webContents\.send\('quick:shown', \{ speakMode, teamMode, history/, '打开快捷栏没补推队友状态');
});

test('两端桥都接好：快捷栏发请求收状态，主窗报状态收请求', () => {
  assert.match(quickPreload, /toggleTeam: \(\) => ipcRenderer\.send\('team:toggle'\)/, '快捷栏桥缺 toggleTeam');
  assert.match(quickPreload, /ipcRenderer\.on\('team:mode', fn\)/, '快捷栏桥没监听 team:mode');
  assert.match(preload, /teamState: \(on\) => ipcRenderer\.send\('team:state', !!on\)/, '主窗桥缺 teamState');
  assert.match(preload, /ipcRenderer\.on\('team:toggle-request', fn\)/, '主窗桥没监听 team:toggle-request');
  // 2026-12-04：上轮只加了上报没加订阅 —— app.js 的 onTeamMode 在面板窗里是 undefined，
  // 面板窗永远收不到主进程广播的 team:mode，队友按钮跟快捷栏对不上。这里锁住订阅桥。
  assert.match(preload, /ipcRenderer\.on\('team:mode', fn\)/, '主窗/面板桥没监听 team:mode —— 面板窗收不到队友状态');
});

test('信息卡仍是真源：切换后主动上报，主窗只执行转来的切换请求', () => {
  // 2026-12-04：信息卡是独立面板窗。以前只有 VIEW='main' 上报，
  // 结果在信息卡里点队友，主进程镜像不变、快捷栏还是灭的。
  assert.doesNotMatch(app, /if \(VIEW === 'main'\) api\.teamState\?\.\(teamModeOn\);/, '还把上报限制在主窗');
  assert.match(app, /function reportTeamState\(\) \{ api\.teamState\?\.\(teamModeOn\); \}/, '缺统一上报口');
  assert.match(app, /localStorage\.setItem\('teamMode', 'on'\);\s*reportTeamState\(\);/, '开队友没上报给快捷栏');
  assert.match(app, /localStorage\.setItem\('teamMode', 'off'\);\s*reportTeamState\(\);/, '关队友没上报给快捷栏');
  assert.match(app, /api\.onTeamToggle\?\.\(\(\) => \{ if \(VIEW === 'main'\) toggleTeamMode\(\); \}\);/,
    '收到切换请求没交给主窗真源');
  assert.match(app, /api\.onTeamMode\?\.\(\(on\) => \{/, '没接状态广播');
});

test('快捷栏加宽容纳队友按钮', () => {
  assert.match(main, /width: 466, height: 42/, 'BrowserWindow 宽度没加宽');
  assert.match(main, /const w = 466, h = 42;/, 'quickInputBounds 宽度没加宽');
  assert.match(html, /gap:6px/, '按钮间距丢了');
});
