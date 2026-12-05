import { readAppSource } from './_app-source.mjs';
// 2026-11-25：代说开关 —— 打字直接让灵溪念（不走大脑）。
// 覆盖：UI 接线（按钮/状态/发送路径）+ 中枢侧 tts.speak 动作白名单与非危险 + 流式长短句判定一致。
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { readFileSync } from 'node:fs';
import { createHub } from '../hub/index.js';
import ttsDef from '../hub/adapters/tts/index.js';

const results = [];
async function check(name, fn) {
  try { await fn(); results.push({ ok: true, name }); }
  catch (err) { results.push({ ok: false, name, error: String(err?.stack ?? err) }); }
}
const ok = (c, w) => { if (!c) throw new Error(w); };

const html = readFileSync(path.resolve('shell/ui/index.html'), 'utf8');
const app = readAppSource();
const css = readFileSync(path.resolve('shell/ui/style.css'), 'utf8');
const mainJs = readFileSync(path.resolve('shell/main.js'), 'utf8');
const preload = readFileSync(path.resolve('shell/preload.cjs'), 'utf8');
const quickHtml = readFileSync(path.resolve('shell/ui/quick-input.html'), 'utf8');
const quickPreload = readFileSync(path.resolve('shell/quick-input-preload.cjs'), 'utf8');

await check('UI：发送栏有代说按钮，且有三处接线（点击/状态/样式）', () => {
  ok(/id="cardChatSpeak"/.test(html), 'HTML 缺按钮');
  ok(/getElementById\('cardChatSpeak'\)/.test(app), 'JS 没接按钮');
  ok(/#cardChatRow #cardChatSpeak\.on/.test(css), 'CSS 缺开启态高亮');
});

await check('UI：开关状态存 localStorage，重启不丢', () => {
  ok(/localStorage\.getItem\('speakMode'\)/.test(app), '没读状态');
  ok(/localStorage\.setItem\('speakMode'/.test(app), '没存状态');
});

await check('UI：代说走 tts.speak、绕过大脑，且两个发送栏都认开关', () => {
  ok(/api\.sendAction\?\.\('tts\.speak', \{ text, stream:/.test(app), '代说没发 tts.speak');
  // sendSpeak 里不能有 chat 动作；sendChat/sendCardChat 各有一处 speakMode 早退
  const sendSpeak = app.slice(app.indexOf('function sendSpeak('), app.indexOf('async function sendCardChat()'));
  ok(!/sendAction\?\.\('chat'/.test(sendSpeak), '代说不该发 chat 让大脑思考');
  // 2026-11-29 队友模式上线后，早退条件变成「代说 或 队友」——两者都是打字直接念，都绕大脑。
  const earlyPat = 'if \\(speakMode \\|\\| teamModeOn\\) \\{ sendSpeak\\(text\\); return; \\}';
  ok(new RegExp(earlyPat).test(app), '发送栏没接代说/队友早退');
  const speakModeBranches = (app.match(new RegExp(earlyPat, 'g')) ?? []).length;
  ok(speakModeBranches >= 2, `两个发送栏都该认开关（实际 ${speakModeBranches} 处）`);
});

await check('UI：代说按钮开启后改文案与占位符', () => {
  ok(/speakMode \? '代说·开' : '代说'/.test(app), '按钮文案没随状态变');
  // 2026-12-04：占位符多了「？问题」用法，不再写死旧文案；验证两态仍随 speakMode 切换
  ok(/speakMode[\s\S]{0,160}打字，灵溪直接帮你说[^']*？问题[^']*'[\s\S]{0,40}: '跟她说一句/.test(app), '占位符没随状态变或丢了「？问题」提示');
});

// 2026-11-25 补：信息卡和图标下快捷栏保留代说；2026-12-02 圈选移进对话面板
await check('UI：代说留在信息卡 + 快捷栏，圈选在对话面板', () => {
  ok(/id="cardChatSpeak"/.test(html), '信息卡缺按钮');
  ok(/id="speak"/.test(quickHtml), '快捷栏缺按钮');
  ok(!/id="chatSpeak"/.test(html), '对话面板不该再有代说按钮');
  ok(/id="chatLasso"/.test(html) && !/id="cardChatLasso"/.test(html), '圈选按钮没从信息卡移进对话面板');
  ok(!/#chat \.say #chatSpeak\.on/.test(css), '对话面板代说样式没删干净');
});

await check('同步：任一面板切换，主进程广播给另外两处，且接收方不回传', () => {
  ok(/for \(const w of \[win, quickWin, \.\.\.panelWins\.values\(\)\]\)[\s\S]*?webContents\.send\('speak:mode'/.test(mainJs), '主进程没广播给全部窗口（含面板）');
  ok(/onSpeakMode:/.test(preload) && /onSpeakMode:/.test(quickPreload), '两座桥没暴露 onSpeakMode');
  ok(/api\.onSpeakMode\?\.\(\(on\) =>/.test(app), '主界面没听广播');
  ok(/api\.onSpeakMode\?\.\(\(on\) =>/.test(quickHtml), '快捷栏没听广播');
  ok(/applySpeakMode\(\{ broadcast: false \}\)/.test(app), '收到广播还在回传，会无限回环');
});

// 2026-11-25 实测 bug #2：信息卡/对话面板是独立 panelWins（加载 index.html?view=kind），
// 不是 win。广播目标漏了它们 → 图标下快捷栏关了代说，信息面板不跟着变。
// 这项锁住「广播目标必须包含所有面板窗口」。
await check('广播目标：必须覆盖面板窗口 panelWins，不只是 win + quickWin', () => {
  const handler = mainJs.slice(mainJs.indexOf('ipcMain.on("speak:mode"'), mainJs.indexOf('ipcMain.on("quick:send"'));
  ok(/\.\.\.panelWins\.values\(\)/.test(handler), '广播漏了 panelWins —— 信息面板收不到代说状态');
});

// 2026-11-25 实测 bug：图标下快捷栏关了代说，信息面板没跟着变。
// 根因是 speak:mode 的来源校验只认主窗口/面板窗口（fromAnyUi），把 quickWin 挡了 →
// 主进程没更新 speakMode、也没广播。这项锁住「快捷栏来源被放行」。
await check('来源校验：快捷栏（quickWin）发的 speak:mode 必须被放行', () => {
  const handler = mainJs.slice(mainJs.indexOf('ipcMain.on("speak:mode"'), mainJs.indexOf('ipcMain.on("quick:send"'));
  ok(/fromQuick/.test(handler), '没识别来自快捷栏的消息');
  ok(/event\.sender === quickWin\.webContents/.test(handler), '没按 quickWin 的 webContents 判定来源');
  ok(/if \(!fromAnyUi\(event\) && !fromQuick\) return/.test(handler), '快捷栏仍被 fromAnyUi 挡在门外');
});

// —— 中枢侧：确认 UI 发的 tts.speak 真能走通（白名单 + 非危险）——
const root = await mkdtemp(path.join(tmpdir(), 'speakfor-hub-'));
let hub = null;
try {
  hub = await createHub({
    dataDir: path.join(root, 'data'), adaptersDir: path.resolve('hub/adapters'),
    port: 0, token: 't', skipLock: true, exitOnShutdown: false,
    config: {
      adapters: {
        brain: { enabled: true, config: { driver: 'mock' } },
        tts: { enabled: true, config: { baseUrl: 'http://127.0.0.1:1', playback: 'shell', probeMs: 2000 } },
      },
    },
  });

  await check('中枢：tts.speak 已被适配器声明（白名单内）、非危险、不需确认', () => {
    const found = hub.registry.findAction('tts.speak');
    ok(found, '找不到 tts.speak 动作');
    ok(found.danger === false, '代说不该是危险动作（否则每次要点确认）');
    ok(found.target === 'tts', 'target 应是 tts');
  });

  await check('中枢：tts.speak 载荷契约接受 text + stream，拒绝夹带', () => {
    const decl = ttsDef.actions.find((a) => a.id === 'tts.speak');
    ok(decl, '适配器没声明 tts.speak');
    const schema = decl.payloadSchema;
    ok(schema, '拿不到 payloadSchema');
    ok(schema.properties?.text && schema.properties?.stream, 'text/stream 应在契约内');
    ok(schema.additionalProperties === false, '不该放行额外字段');
  });
} finally {
  await hub?.shutdown?.();
  await rm(root, { recursive: true, force: true });
}

const passed = results.filter((r) => r.ok).length;
for (const r of results) console.log(`${r.ok ? 'ok  ' : 'FAIL'} ${r.name}${r.error ? '\n     ' + r.error : ''}`);
console.log(`tts-speakfor: ${passed}/${results.length} 通过`);
if (passed !== results.length) process.exit(1);
