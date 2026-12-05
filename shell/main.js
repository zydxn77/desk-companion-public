// 壳 · 主进程 —— 窗口 / 穿透 / 中枢连接
//
// 三件事：
//   1. 透明置顶窗（三形态：collapsed / card / ring，圆标屏幕位置不变）
//   2. **WS 建在主进程**（浏览器 API 发不了 ping 帧、测不到渲染进程 JS 卡死，§2.5.7/§2.8）
//   3. 断线重连 + 世代检测（startedAt 变了就清 seqMap 重拉快照，§2.5.1）
//     （独立气泡窗已退役；「她正在说」在信息卡里，媒体在独立媒体窗。）
//
// ⚠️ 启动前必看：如果环境里有 `ELECTRON_RUN_AS_NODE=1`，electron.exe 会静默地当 Node 跑，
//    症状是 `import { app } from 'electron'` 报「does not provide an export named 'BrowserWindow'」。
//    从 DSH 这类 Electron 应用派生的终端会继承它 —— 用 `npm run start:clean` 起。

import { app, BrowserWindow, ipcMain, screen, globalShortcut, powerMonitor, dialog, clipboard, shell as electronShell, nativeImage } from 'electron';
import path from 'node:path';
import net from 'node:net';
import fs from 'node:fs/promises';
import { existsSync, rmSync, writeFileSync, readFileSync, appendFileSync } from 'node:fs';
import { spawn, spawnSync } from 'node:child_process';
import { GAME_SCRIPTS, SCAN_COMMAND, parseProcessRows, buildStatus, statusValue, launchSpec, buildStopCommand, metricId } from './game-scripts.js';
import './ui/geometry.js';   // 8 向手柄和选区共用同一套矩形算法（挂 globalThis.LingxiGeometry）
const geometry = globalThis.LingxiGeometry;
import './ui/team-mode.js';  // 队友模式纯逻辑（关键命令前缀解析），Node 下挂 globalThis.TeamMode
const TeamMode = globalThis.TeamMode;
import { makeSelectionReader } from './selection-reader.js';
import { makeF3Reader } from './f3-reader.js';
import { makeAsr } from '../hub/asr/index.js';   // 语音转文字：复用中枢那台本机 faster-whisper
import { makeAsrDaemon } from './asr-daemon.js'; // 字幕专用：模型常驻，一句一转不再重载
import { makeAsrStreamDaemon } from './asr-stream-daemon.js'; // 字幕专用：真流式，边说边出字
import { makeLoopbackCapture } from './loopback-capture.js'; // 字幕专用：系统声音 Loopback（冒险岛走默认扬声器时唯一采得到的路）
import { makeVoiceHistory, SENT_HISTORY_MAX, isQuestionText } from './voice-history.js'; // 历史语音复用：翻历史选中→发送→决定播旧的还是新生成
import { concatWavBuffers } from './replay-wav.js'; // 回放把流式块拼成整句，一次播完
import { nearestEdge, resolveDockSideOnDragEnd, HALF_INSET, dockCenter, windowBoundsForCenter, clampCenterForLayout, isOnDot, isOnPill, shouldExpand, shouldCollapse, leaveSince, dragStep, LIVE_SNAP_THRESHOLD, dockSnapThreshold, liveSnapThreshold, DOCK_SIDES } from './edge-dock.js';
import { randomBytes } from 'node:crypto';

// §13.7：控制消息的 rid → ack 等待表
import { makeAckWaiter } from './ctl-ack.js';
import { makeResendQueue } from './ctl-resend.js';
import { makeCrashFuse } from './crash-fuse.js';
const acks = makeAckWaiter({ timeoutMs: 5000 });
const acksBye = makeAckWaiter({ timeoutMs: 3000 });   // 退出握手：3s 等 ack
// 没收到 ack 的控制消息（重连时按原 rid 补发，§2.2-2）
const pendingCtl = makeResendQueue({ maxAgeMs: 30000 });
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');
// HUB_DATA_DIR：和 hub/index.js 同一个开关。自检（tools/ledger-walkthrough.mjs）拿它跑临时数据目录，
// 走查就不会碰到他真正的记忆/目标/授权。平时不设，就是 data/。
const dataDir = process.env.HUB_DATA_DIR ? path.resolve(process.env.HUB_DATA_DIR) : path.join(repoRoot, 'data');
const runtimeFile = path.join(dataDir, 'runtime.json');

// 单实例锁（V1 小账 #4）：两个壳会抢 8790、各起一个中枢、重复回话。
// 拿不到锁就立刻退出 —— 别让后面的初始化跑起来（那正是重复回话的来源）。
// 第二个实例的「拉起已开的那一个」由 second-instance 处理：把主窗叫到前面。
const singleLock = app.requestSingleInstanceLock();
// 2026-11-26：只有持锁的那一个壳能写共享状态文件（shell-state.json / pos.json /
// panel-pos.json）。之前残留壳（退不干净的老进程）在退出时把新壳的形态覆盖成
// collapsed，表现就是「重启没保存关闭时的状态」。残留壳拿不到锁 → 这里直接禁写。
const ownsState = singleLock;
if (!singleLock) {
  // 2026-11-26 修：原来只 app.exit(0)，但顶层的 whenReady().then(...) 已经排进队列，
  // exit 不一定立即拦住它——实测能堆出 4 个壳，8 个 reader 抢资源、抢中枢端口。
  // SIGKILL 自退（Electron 的 process.exit = app.exit 优雅退出，会卡住并堆壳）。
  // second-instance 会把已有壳叫到前面。
  console.log('[single] 已有实例在跑，第二个壳立即退出');
  forceQuitNow('第二实例');
} else {
  app.on('second-instance', () => {
    try {
      if (win && !win.isDestroyed()) {
        if (win.isMinimized()) win.restore();
        win.show();
        win.moveTop();
        win.focus();
        // 主窗平时是穿透的：只 focus 的话第二次双击看起来「没反应」，
        // 这里顺手放行命中，再把已有信息卡叫到前面（不新开壳）。
        win.setIgnoreMouseEvents(false);
        win.webContents.send('debug', 'force-interactive');
      }
      const card = panelWins.get('card');
      if (card && !card.isDestroyed() && card.isVisible()) {
        card.show(); card.moveTop(); card.focus();
      } else {
        showPanel('card');
      }
    } catch { /* 窗口还没建好就算了，反正第一个实例在 */ }
  });
}

const MARGIN = 24;

// 三种形态，**圆标的屏幕中心永远不变**（窗口以它为中心长大/缩小）
// ⚠️ 改这里要同时改 ui/style.css 的 .mode-* 位置
const LAYOUTS = {
  collapsed: { w: 180, h: 180, dot: [90, 90] },
  card: { w: 380, h: 460, dot: [190, 396] },
  chat: { w: 480, h: 460, dot: [432, 230] },   // 聊天侧栏 + 圆标（圆标垂直居中在右）
  ring: { w: 700, h: 700, dot: [350, 350] },
};
let layoutMode = 'collapsed';
let cardContentH = 300;   // 卡片内容高度（渲染进程量完报上来）

let win = null;

// 2026-12-04：shell.openExternal 返回 Promise，失败若没人接会走
// process.on('unhandledRejection') → fatalExit → SIGKILL 整只灵溪退出。
// 实测点「架构诊断」打开 70M 中文路径报告失败（0x2）就触发过一次全退。
// 所有外部打开统一经过这里吞掉 rejection；需要结果的用 async/await 自己接。
function safeOpenExternal(url, tag = 'openExternal') {
  try {
    Promise.resolve(electronShell.openExternal(url)).catch((e) => {
      console.log(`[${tag}] 打开失败`, String(e?.message ?? e));
    });
  } catch (e) {
    console.log(`[${tag}] 打开异常`, String(e?.message ?? e));
  }
}

// 2026-11-21：notice 里带的「让壳去做」的指令（开网页 / 写剪贴板）
// 单独成函数：与气泡窗是否就绪无关，也方便自测。
function applyShellDirective(msg) {
  if (!msg || msg.type !== 'notice' || !msg.payload) return false;
  const p = msg.payload;
  if (p.openUrl) {
    const u = String(p.openUrl?.url ?? '');
    if (!/^https?:\/\//i.test(u)) { console.log('[open_url] 非 http，忽略：', u); return true; }
    console.log('[open_url]', u);
    safeOpenExternal(u, 'open_url');
    return true;
  }
  // 2026-11-24 Live2D 口型：她说话时张嘴，念完（durationMs）合上；tts.stop 也会提前收。
  if (p.voice === true) {
    const duration = Math.max(300, Math.min(30000, Number(p.durationMs) || 2500));
    live2dBroadcast('live2d:speak', true);
    captionsBroadcast(true);   // 字幕窗屏蔽：别把她自己的话转成字幕
    // 2026-12-01：对话框窗显示她说的话。流式时完整文本只在首块带一次，
    // 后续块 text 为空但 turnId 相同；渲染层按 turnId+文本去重。
    if (p.text) {
      const payload = {
        text: String(p.text),
        turnId: p.turnId ? String(p.turnId) : '',
        durationMs: Number(p.durationMs) || 0,
      };
      withDialogueVisible(() => dialogueBroadcast('dialogue:tts-text', payload));
    }
    clearTimeout(applyShellDirective._mouthTimer);
    applyShellDirective._mouthTimer = setTimeout(() => {
      live2dBroadcast('live2d:speak', false);
      captionsBroadcast(false);
    }, duration + 150);
    // 情绪：tts 适配器按 affect 选的档，随语音一起带过来（没有就不动）
    if (p.mood) { hub.lastMood = String(p.mood); live2dBroadcast('live2d:mood', hub.lastMood); }
    return false;   // 别拦着，下面的 notice 广播照走
  }
  if (p.webAsk) {
    const wa = p.webAsk;
    safeOpenExternal(String(wa.url ?? 'https://chat.deepseek.com'), 'webAsk');
    try { clipboard.writeText(String(wa.question ?? '')); } catch { /* 同样的 */ }
    return true;
  }
  return false;
}

// 2026-11-21：自测开关 —— DESK_SELFTEST=openurl 启动时走一遍开网页（验链路用）
function maybeRunSelftest() {
  if (process.env.DESK_SELFTEST !== 'openurl') return;
  setTimeout(() => {
    console.log('[selftest] openurl');
    applyShellDirective({ type: 'notice', payload: { openUrl: { url: 'https://example.com/selftest' } } });
  }, 1500);
}

function sendBoth(channel, ...args) {
  for (const w of [win, ...panelWins.values()]) {
    if (w && !w.isDestroyed()) {
      try { w.webContents.send(channel, ...args); } catch { /* 窗口正在销毁 */ }
    }
  }
}

// 2026-12-04：选词/圈选点「发送给灵溪」，必须把「跟他说」面板开出来并把文本送进去。
// 以前只 sendBoth，面板还没创建时文本落进隐藏主窗的输入栏，面板开出来是空的。
function deliverSelectionToChat(text) {
  const t = String(text ?? '').trim();
  if (!t) return;
  const w = showPanel('chat');
  const send = () => { try { w.webContents.send('selection:done', { text: t }); } catch { /* 窗口没了 */ } };
  if (w.webContents.isLoading()) w.webContents.once('did-finish-load', send);
  else send();
}

// 2026-11-21：说的是同一件事，只在「我没在那儿发声」的窗口里补一行
function sendOthers(except, channel, ...args) {
  for (const w of [win, ...panelWins.values()]) {
    if (!w || w.isDestroyed() || w === except) continue;
    try { w.webContents.send(channel, ...args); } catch { /* 窗口正在销毁 */ }
  }
}
let quitting = false;   // 退出握手只走一次
let passthroughToggles = 0;

// —— 中枢连接状态（壳本地，不进总线）——
const hub = {
  state: 'connecting',
  detail: '',
  seqMap: {},
  startedAt: 0,
  ws: null,
  child: null,
  retry: 0,
  lastRuntime: null,
  retryTimer: null,
  stopping: false,
};

// 要判警示色的异常状态（连接/握手/崩溃类）。现在只做分级配色，不再过滤消息。
const HUB_BUBBLE_RE = /断开|无响应|拉不起|拒了|拒绝|token 不对|出错|崩溃|未送达|没确认|HTTP \d/;
// 气泡是否启用（「对话框」开关）。关掉后她说话也不弹气泡，窗口保持隐藏。
let dialogueEnabled = true;
// 12-05：中枢状态提示是否进气泡（「对话框 → 系统提示」开关）。
// 跟面板 toast 的「操作提示」开关独立；关掉后状态栏和日志照常记录，只是不弹气泡。
let sysBubbleEnabled = true;
// 有消息要显示时才把气泡窗亮出来；首次创建是异步的，等 did-finish-load 之后再推内容。
function withDialogueVisible(fn) {
  // 2026-12-02：点退出后中枢还会推「断开/bye」等状态提示，走这里会重新弹气泡窗。
  // 退出一旦开始就彻底不再亮气泡（destroyAllShellWindows 也会把已开的实例一起收掉）。
  if (quitting) return;
  if (!dialogueEnabled || typeof fn !== 'function') return;
  try {
    if (!dialogueWin || dialogueWin.isDestroyed()) {
      Promise.resolve(createDialogueWindow()).then(() => {
        if (quitting) return;   // 建窗是异步的：等待读盘期间用户点了退出，别再 show
        if (dialogueWin && !dialogueWin.isDestroyed() && !dialogueWin.isVisible()) dialogueWin.showInactive();
        setTimeout(fn, 120);
      }).catch(() => {});
    } else {
      if (!dialogueWin.isVisible()) dialogueWin.showInactive();
      fn();
    }
  } catch { /* 气泡窗拉不起来也不影响主流程 */ }
}
// 系统提示进气泡：pushStatus 与 UI toast 共用的统一出口。
// 复用 tts-text 通道 + system 标记，渲染层据此用系统样式、不走语音口型。
// level 决定配色（bad/warn/ok/info），durationMs 决定停留时长。
function bubbleSystem(text, level = 'info', durationMs = 2600) {
  const str = String(text ?? '').trim();
  if (!str) return;
  const payload = { text: str, turnId: `sys:${Date.now()}:${Math.random().toString(36).slice(2, 6)}`, durationMs, system: true, level };
  withDialogueVisible(() => dialogueBroadcast('dialogue:tts-text', payload));
}
function pushStatus(detail = '') {
  hub.detail = detail;
  sendBoth('hub:status', { state: hub.state, detail });
  console.log(`[hub] ${hub.state}${detail ? ' · ' + detail : ''}`);
  // 全量转发（异常类用警示色 + 更久停留），但「系统提示」开关关掉后只留状态栏/日志。
  if (detail && sysBubbleEnabled) bubbleSystem(detail, HUB_BUBBLE_RE.test(detail) ? 'bad' : 'info', HUB_BUBBLE_RE.test(detail) ? 5200 : 2600);
}

// —— 显示器 ——
// 圆标在哪块屏上，就用那块屏的 workArea（副屏也不会放错）
function currentDisplay() {
  try {
    if (win && !win.isDestroyed()) {
      const c = dotCenterScreen();
      return screen.getDisplayNearestPoint({ x: Math.round(c.x), y: Math.round(c.y) });
    }
  } catch { /* 退回主屏 */ }
  return screen.getPrimaryDisplay();
}

// —— 聊天图片（粘贴/选图 → 存 data/images）——
const chatImagesDir = () => path.join(__dirname, '..', 'data', 'images');

// 2026-11-27：Web Audio 无缝播放 —— 渲染端 file:// 下 fetch 本地 wav 会被 CORS 拦，
// 但 AudioContext.decodeAudioData 需要 ArrayBuffer。这里只开一个只读口子：
// 仅认 voice-dyn/ 下的 .wav、拒绝路径穿越，返回字节。块间采样级排程全在渲染端做。
ipcMain.handle('voice:read-wav', async (event, rel) => {
  if (!fromAnyUi(event)) return null;
  try {
    const name = String(rel ?? '');
    // 只接受 voice-dyn/xxx.wav 这种单层相对路径，挡住 ../ 与绝对路径
    if (!/^voice-dyn\/[A-Za-z0-9._-]+\.wav$/i.test(name)) return null;
    const file = path.join(__dirname, 'assets', 'sounds', name);
    const base = path.join(__dirname, 'assets', 'sounds', 'voice-dyn') + path.sep;
    if (!path.resolve(file).startsWith(base)) return null;
    const buf = await fs.readFile(file);
    // 结构化克隆可直接传 ArrayBuffer；渲染端 atob 路径不再需要
    return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
  } catch { return null; }
});

ipcMain.handle('chat:save-image', async (event, { bytes, ext = 'png' } = {}) => {
  if (!fromAnyUi(event)) return { ok: false, reason: '不是本窗口' };

  try {
    const dir = chatImagesDir();
    await fs.mkdir(dir, { recursive: true });
    const safe = String(ext).replace(/[^a-z0-9]/gi, '').slice(0, 5) || 'png';
    const file = path.join(dir, `chat-${Date.now()}-${randomBytes(3).toString('hex')}.${safe}`);
    await fs.writeFile(file, Buffer.from(bytes));
    return { ok: true, path: file };
  } catch (err) {
    return { ok: false, reason: String(err?.message ?? err) };
  }
});

// X17：圈选 —— 全屏透明层画框，松手确认后按物理像素裁一张图
let lassoWin = null;
function closeLasso() {
  if (lassoWin && !lassoWin.isDestroyed()) lassoWin.close();
  lassoWin = null;
}
function openLassoWindow() {
  if (lassoWin && !lassoWin.isDestroyed()) { lassoWin.focus(); return; }
  const d = screen.getPrimaryDisplay();
  lassoWin = new BrowserWindow({
    x: d.bounds.x, y: d.bounds.y, width: d.bounds.width, height: d.bounds.height,
    frame: false, transparent: true, resizable: false, movable: false, hasShadow: false,
    skipTaskbar: true, alwaysOnTop: true, fullscreenable: false, show: false,
    webPreferences: { preload: path.join(__dirname, 'lasso-preload.cjs'), contextIsolation: true, sandbox: false },
  });
  lassoWin.setAlwaysOnTop(true, 'screen-saver');
  lassoWin.loadFile(path.join(__dirname, 'ui', 'lasso.html'), { query: { theme: currentTheme } });
  lassoWin.once('ready-to-show', () => lassoWin.show());
  lassoWin.on('closed', () => { lassoWin = null; });
}

ipcMain.handle('lasso:start', async (event) => {
  if (!fromAnyUi(event)) return { ok: false, reason: '不是本窗口' };
  openLassoWindow();
  return { ok: true };
});

ipcMain.on('lasso:cancel', (event) => {
  if (event.sender !== lassoWin?.webContents) return;
  closeLasso();
});
ipcMain.on('lasso:send', async (event, rect, mode = 'image') => {
  if (event.sender !== lassoWin?.webContents) return;   // 只认圈选窗自己
  try {
    const d = screen.getPrimaryDisplay();
    const s = d.scaleFactor || 1;
    const clampN = (v, lo, hi) => Math.min(hi, Math.max(lo, Math.round(Number(v) || 0)));
    const rx = clampN(rect?.x, 0, d.bounds.width);
    const ry = clampN(rect?.y, 0, d.bounds.height);
    const rw = clampN(rect?.w, 8, d.bounds.width - rx);
    const rh = clampN(rect?.h, 8, d.bounds.height - ry);
    const x = Math.round(d.bounds.x + rx * s);
    const y = Math.round(d.bounds.y + ry * s);
    const w = Math.round(rw * s);
    const h = Math.round(rh * s);
    const dir = chatImagesDir();
    await fs.mkdir(dir, { recursive: true });
    const file = path.join(dir, `lasso-${Date.now()}-${randomBytes(3).toString('hex')}.png`);
    // 先把覆盖层藏掉再截，否则 2px 蓝框/按钮条会被一起拍进去（复核抓到）
    if (lassoWin && !lassoWin.isDestroyed()) lassoWin.hide();
    await new Promise((r) => setTimeout(r, 90));
    const ps = `[Console]::OutputEncoding = [Text.Encoding]::UTF8
Add-Type -AssemblyName System.Drawing
$bmp = New-Object System.Drawing.Bitmap ${w}, ${h}
$g = [System.Drawing.Graphics]::FromImage($bmp)
$g.CopyFromScreen(${x}, ${y}, 0, 0, $bmp.Size)
$bmp.Save('${String(file).replace(/'/g, "''")}', [System.Drawing.Imaging.ImageFormat]::Png)
$g.Dispose(); $bmp.Dispose()
Write-Output 'OK'`;
    const r = await new Promise((resolve) => {
      const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], { windowsHide: true });
      let out = '';
      const timer = setTimeout(() => { try { child.kill(); } catch { /* 已退 */ } resolve({ code: -1, out: '' }); }, 20000);
      child.stdout.on('data', (c) => { out += String(c); });
      child.on('close', (code) => { clearTimeout(timer); resolve({ code, out }); });
      child.on('error', () => { clearTimeout(timer); resolve({ code: -1, out: '' }); });
    });
    closeLasso();
    if (r.code !== 0 || !String(r.out).includes('OK')) {
      sendBoth('lasso:done', { ok: false, reason: '截图没成功' });
      return;
    }
    if (mode === 'translate') {
      try {
        const out = await translateText('把图片里的文字翻译成中文（如果原文是中文就译成英文），只输出译文。', file);
        showSelTrans('框选翻译', out, { x: Math.round(rect?.x ?? 0), y: Math.round((rect?.y ?? 0) + (rect?.h ?? 0)) });
      } catch (err) {
        showSelTrans('框选翻译', '翻译没成：' + String(err?.message ?? err), { x: Math.round(rect?.x ?? 0), y: Math.round((rect?.y ?? 0) + (rect?.h ?? 0)) });
      }
    } else {
      sendBoth('lasso:done', { ok: true, path: file });
    }
  } catch (err) {
    closeLasso();
    sendBoth('lasso:done', { ok: false, reason: String(err?.message ?? err) });
  }
});

// X17：划词（快捷键触发）—— 常驻 STA PowerShell + UI Automation 读当前选中文字。
// 说明：orb 是低级鼠标钩子「松手就弹」；这里是 Ctrl+Alt+S 触发，先保证可靠。
// X20：翻译结果显示在被选文字下方（不经过对话、不进历史）
let selTransWin = null;
function hideSelTrans() {
  if (selTransWin && !selTransWin.isDestroyed()) selTransWin.hide();
}
// 2026-12-03：翻译打通。旧版只读 config/hub.json 顶层（火山方舟），
// 但运行时预设写在 data/settings.json（现在是 deepseek），主模型又 429 没备援 —— 翻译必失败。
// 现在跟中枢同款：优先运行时预设，主模型挂了逐个走配置里的 fallbacks。
async function translateText(text, imagePath = '') {
  const cfg = JSON.parse(readFileSync(path.join(repoRoot, 'config', 'hub.json'), 'utf8'));
  const b = cfg.adapters?.brain?.config ?? {};
  let presetName = '';
  try { presetName = String(JSON.parse(readFileSync(path.join(dataDir, 'settings.json'), 'utf8')).brainPreset ?? ''); }
  catch { /* 没设置文件就用配置默认 */ }
  const preset = (presetName && b.presets?.[presetName]) ? b.presets[presetName] : b;
  // 候选 = [当前预设主模型 + 它自己的备援] + [其它有密钥的预设主模型]。
  // 备援必须跟预设走（方舟的 fallback 是方舟模型名，拿去请求 deepseek 会 400）。
  const candidates = [];
  const addPreset = (p, fallbackOnly = false) => {
    if (!p?.model) return;
    const base = String(p.baseUrl ?? b.baseUrl ?? 'https://api.deepseek.com').replace(/\/+$/, '');
    if (!fallbackOnly) candidates.push({ base, model: String(p.model), keyFile: p.apiKeyFile });
    for (const f of (Array.isArray(p.fallbacks) ? p.fallbacks : [])) {
      if (f?.model) candidates.push({ base, model: String(f.model), keyFile: p.apiKeyFile });
    }
  };
  addPreset(preset);
  for (const [name, p] of Object.entries(b.presets ?? {})) {
    if (name === presetName || p?.noKey === true) continue;
    addPreset(p);
  }
  const target = /[\u4e00-\u9fa5]/.test(text) ? '英文' : '中文';
  let imageData = '';
  if (imagePath) imageData = 'data:image/png;base64,' + (await fs.readFile(imagePath)).toString('base64');
  const messages = [
    { role: 'system', content: imagePath
      ? '你是翻译。按要求翻译图片里的文字，只输出译文，不要解释。'
      : '你是翻译。把用户给的文本翻译成' + target + '，只输出译文，不要解释，不要引号。' },
    imagePath
      ? { role: 'user', content: [{ type: 'text', text }, { type: 'image_url', image_url: { url: imageData } }] }
      : { role: 'user', content: text },
  ];
  let lastErr = null;
  for (const c of candidates) {
    try {
      const kf = c.keyFile ? path.resolve(repoRoot, c.keyFile) : path.join(repoRoot, 'private', 'deepseek-key.txt');
      const key = String(readFileSync(kf, 'utf8')).trim();
      const res = await fetch(c.base + '/chat/completions', {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer ' + key },
        body: JSON.stringify({ model: c.model, messages, temperature: 0.2, max_tokens: 1200 }),
      });
      if (!res.ok) { lastErr = new Error(`${c.model} HTTP ${res.status}`); continue; }
      const j = await res.json();
      const out = String(j?.choices?.[0]?.message?.content ?? '').trim();
      if (!out) { lastErr = new Error(`${c.model} 空译文`); continue; }
      return out;
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr ?? new Error('没有可用模型');
}
function showSelTrans(src, out, anchor) {
  const w = 420, h = 220;
  const cur = { x: Math.round(Number(anchor?.x ?? 0)), y: Math.round(Number(anchor?.y ?? 0)) };
  const d = screen.getDisplayNearestPoint(cur);
  let x = cur.x + 12;
  let y = cur.y + 20;
  if (y + h > d.bounds.y + d.bounds.height - 6) y = cur.y - h - 12;
  x = Math.round(Math.max(d.bounds.x + 6, Math.min(d.bounds.x + d.bounds.width - w - 6, x)));
  y = Math.round(Math.max(d.bounds.y + 6, Math.min(d.bounds.y + d.bounds.height - h - 6, y)));
  try {
    if (!selTransWin || selTransWin.isDestroyed()) {
      selTransWin = new BrowserWindow({
        x, y, width: w, height: h, frame: false, transparent: true, resizable: false, movable: false,
        hasShadow: false, skipTaskbar: true, alwaysOnTop: true, focusable: false, show: false,
        webPreferences: { preload: path.join(__dirname, 'seltrans-preload.cjs'), contextIsolation: true, sandbox: false },
      });
      selTransWin.setAlwaysOnTop(true, 'screen-saver');
      selTransWin.on('closed', () => { selTransWin = null; });
    }
    selTransWin.setBounds({ x, y, width: w, height: h });
    selTransWin.loadFile(path.join(__dirname, 'ui', 'seltrans.html'), { query: { src: String(src).slice(0, 120), out, theme: currentTheme } });
    selTransWin.showInactive();
    setTimeout(() => hideSelTrans(), 25000);
  } catch (err) {
    selLog('trans error: ' + String(err?.message ?? err));
  }
}
ipcMain.on('seltrans:close', (event) => {
  if (event.sender === selTransWin?.webContents) hideSelTrans();
});

// X19：划词悬浮工具条（搜索 / 翻译 / 发给灵溪）
let selToolWin = null;
let selToolText = '';
let selToolAnchor = { x: 0, y: 0 };
// 2026-12-02：图标下蓝泡泡切的「划词工具条启用态」。真源在主进程，落盘避免重启后丢失。
let selToolEnabled = true;
function selToolStateFile() { return path.join(app.getPath('userData'), 'seltool-state.json'); }
try {
  const raw = readFileSync(selToolStateFile(), 'utf8').replace(/^\uFEFF/, '');
  const saved = JSON.parse(raw);
  if (typeof saved?.enabled === 'boolean') selToolEnabled = saved.enabled;
} catch { /* 没存档就默认开 */ }
function broadcastSelToolState() { sendBoth('seltool:state', selToolEnabled); }
function hideSelTool() {
  if (selToolWin && !selToolWin.isDestroyed()) selToolWin.hide();
}
function selLog(msg) {
  try { appendFileSync(path.join(__dirname, '..', 'data', 'logs', 'seltool.log'), `${new Date().toISOString()} ${msg}\n`); } catch { /* 写不了就算了 */ }
}
// 2026-11-27：退出流程单独落盘。壳由 start 启动、没有终端接管，console.log 会丢，
// 之前拿陈旧的 shell-out.log 误判过一次。退出每一步写这里，残留时能看到卡在哪。
const quitLogFile = process.env.DESK_QUIT_LOG
  ? path.resolve(process.env.DESK_QUIT_LOG)
  : path.join(__dirname, '..', 'data', 'logs', 'quit.log');
function quitLog(msg) {
  try { appendFileSync(quitLogFile, `${new Date().toISOString()} pid=${process.pid} ${msg}\n`); } catch { /* 忽略 */ }
}
// 2026-11-28 22:50 复盘（Electron 45.2.3 实测）：
//   process.exit.toString() → e=>{...Q.exit(...)}，内部就是 app.exit —— 优雅退出，
//   native 句柄一多就卡 8~9s；quit.log 46 次退出里 37 次 watchdog 探到壳仍活着。
//   进程内定时器在 native 卡死时不跑，所以「6s 硬兜底」结构性无效（0 次触发）。
//   真强退只有一条：process.kill(process.pid,'SIGKILL')（Windows = TerminateProcess），
//   实测执行后下一行都不执行；process.reallyExit 只作理论兜底。
function forceQuitNow(tag) {
  quitLog(`${tag}，SIGKILL 自退`);
  try { process.kill(process.pid, 'SIGKILL'); } catch { /* 已退 */ }
  try { process.reallyExit(0); } catch { /* 已退 */ }
}

// 崩溃 / 注销不派 before-quit：这两条路径也要先派外部 watchdog，再真强退。
// 注册点尽量靠前；落盘函数都是后面声明的（会提升），调用包在 try 里防 TDZ/异常。
function fatalExit(kind, err) {
  quitLog(`${kind}：${String(err?.stack ?? err).slice(0, 600)}`);
  try { saveAllPanelPosNow(); } catch { /* 忽略 */ }
  try { saveShellStateNow(); } catch { /* 忽略 */ }
  try { saveDotPos(); } catch { /* 忽略 */ }
  try { armExternalQuitWatchdog(); } catch { /* 忽略 */ }
  forceQuitNow(kind);
}
process.on('uncaughtException', (err) => fatalExit('uncaughtException', err));
process.on('unhandledRejection', (err) => fatalExit('unhandledRejection', err));
// Windows 关机/注销不会发 before-quit（Electron 文档），只有 session-end。
app.on('session-end', () => fatalExit('session-end', null));

let watchdogArmed = false;
function armExternalQuitWatchdog() {
  if (watchdogArmed) { quitLog('外部 watchdog 已派发过，跳过'); return; }
  watchdogArmed = true;
  const pid = process.pid;
  const logFile = quitLogFile;
  // 2026-11-27 20:30：退出时闪控制台，根因是 watchdog 内 spawnSync('taskkill') 启动
  // 控制台程序（即使外层 node 设了 windowsHide，内部 taskkill 没设）会闪一下黑框。
  // 改用 process.kill(pid,'SIGKILL')——Windows 上底层是 TerminateProcess，不启任何外部程序，
  // 零控制台窗口。隔离实验精确复刻「watchdog 为壳子进程、杀自己父进程」验证通过：
  // 父壳被杀、GPU 子进程随父退、watchdog 自己活着写完日志。
  // taskkill 仅作 fallback（process.kill 失败时），并带 windowsHide 防闪。
  // 早前 /T 自杀 bug（0x800700e8）已修：绝不带 /T（watchdog 自己是壳的子进程，/T 会连自己杀）。
  // 2026-11-28：3s 到期 + tasklist 校验进程镜像，避免 PID 复用误杀无关进程。
  const js = [
    'const pid=' + pid + ';',
    'const exe=' + JSON.stringify(path.basename(process.execPath)) + ';',
    'const logFile=' + JSON.stringify(logFile) + ';',
    'const fs=require("node:fs");',
    'function w(m){try{fs.appendFileSync(logFile,new Date().toISOString()+" [watchdog pid="+process.pid+"] "+m+"\\n")}catch(e){}}',
    'w("启动，守护壳="+pid);',
    'setTimeout(function(){',
    '  var alive=false;',
    '  try{process.kill(pid,0);alive=true}catch(e){}',
    '  if(!alive){w("到期探活：壳已不在，无需强杀");return;}',
    '  var who="";',
    '  try{var r=require("node:child_process").spawnSync("tasklist",["/FI","PID eq "+pid,"/FO","CSV","/NH"],{encoding:"utf8",windowsHide:true});who=String(r.stdout||"");}catch(e){}',
    '  if(who && who.indexOf(exe)<0){w("PID 身份不符，放弃强杀："+who.slice(0,200));return;}',
    '  w("到期探活：壳仍活着，process.kill(SIGKILL) 强杀（无控制台窗口）");',
    '  try{process.kill(pid,"SIGKILL")}catch(e){w("process.kill 异常："+String(e&&e.message||e));}',
    '  var after=false;try{process.kill(pid,0);after=true}catch(e){}',
    '  if(after){',
    '    w("process.kill 后仍活着，fallback taskkill /F（windowsHide）");',
    '    try{',
    '      var r=require("node:child_process").spawnSync("taskkill",["/PID",String(pid),"/F"],{encoding:"utf8",windowsHide:true});',
    '      w("taskkill status="+r.status+" out="+String(r.stdout||"").replace(/\\r?\\n/g," ").slice(0,300)+" err="+String(r.stderr||"").replace(/\\r?\\n/g," ").slice(0,300));',
    '    }catch(e){w("taskkill 异常："+String(e&&e.message||e));}',
    '    after=false;try{process.kill(pid,0);after=true}catch(e){}',
    '  }',
    '  w("强杀后复查 alive="+after);',
    '},3000);',
  ].join('\n');
  try {
    const wd = spawn('node', ['-e', js], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '' },
    });
    wd.on('error', (err) => quitLog('外部 watchdog 进程错误 ' + String(err?.message ?? err)));
    wd.unref();
    quitLog('外部 watchdog 已派发 wd=' + (wd.pid ?? 'undefined') + ' 守护壳=' + pid);
  } catch (e) {
    quitLog('外部 watchdog 派发失败 ' + String(e?.message ?? e));
  }
}
// 2026-12-03：PowerShell 的 GetBoundingRectangles 有时把坐标包成对象/数组，
// 直接 Number() 得到 NaN，浮窗就会跑到屏外像「翻译不通」。统一拍平成数字。
function selCoord(v, fallback = 0) {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (Array.isArray(v)) return selCoord(v[0], fallback);
  if (v && typeof v === 'object') {
    for (const k of ['X', 'x', 'Left', 'left', 'value']) {
      if (v[k] !== undefined) return selCoord(v[k], fallback);
    }
  }
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}
function showSelTool(sel) {
  if (!selToolEnabled) return;   // 蓝泡泡关掉后不再弹划词工具条
  const text = String(sel?.text ?? '').slice(0, 400);
  const cx = selCoord(sel?.x), cy = selCoord(sel?.y);
  selLog(`show: ${text.slice(0, 20)} @ ${cx},${cy}`);
  if (!text) return;
  selToolText = text;
  selToolAnchor = { x: cx, y: cy };
  // 他要求：贴在**鼠标下方**（不是选区左上角）
  const w = 470, h = 46;
  const cur = { x: Math.round(cx), y: Math.round(cy) };
  const d = screen.getDisplayNearestPoint(cur);
  let x = cur.x + 12;
  let y = cur.y + 20;
  // 下方放不下就翻到鼠标上方，左右夹在屏内
  if (y + h > d.bounds.y + d.bounds.height - 6) y = cur.y - h - 12;
  x = Math.round(Math.max(d.bounds.x + 6, Math.min(d.bounds.x + d.bounds.width - w - 6, x)));
  y = Math.round(Math.max(d.bounds.y + 6, Math.min(d.bounds.y + d.bounds.height - h - 6, y)));
  try {
    if (!selToolWin || selToolWin.isDestroyed()) {
      selToolWin = new BrowserWindow({
        x, y, width: w, height: h, frame: false, transparent: true, resizable: false, movable: false,
        hasShadow: false, skipTaskbar: true, alwaysOnTop: true, focusable: false, show: false,
        webPreferences: { preload: path.join(__dirname, 'seltool-preload.cjs'), contextIsolation: true, sandbox: false },
      });
      selToolWin.setAlwaysOnTop(true, 'screen-saver');
      selToolWin.on('closed', () => { selToolWin = null; });
    }
    selToolWin.setBounds({ x, y, width: w, height: h });
    selToolWin.loadFile(path.join(__dirname, 'ui', 'seltool.html'), { query: { text, theme: currentTheme } });
    selToolWin.showInactive();
    setTimeout(() => hideSelTool(), 12000);   // 12 秒没人理就自己收
  } catch (err) {
    selLog(`error: ${String(err?.message ?? err)}`);
  }
}
ipcMain.on('seltool:close', (event) => {
  if (event.sender === selToolWin?.webContents) hideSelTool();
});
ipcMain.on('seltool:act', (event, { kind } = {}) => {
  if (event.sender !== selToolWin?.webContents) return;
  const text = selToolText;
  if (!text) return;
  if (kind === 'search') {
    safeOpenExternal('https://www.bing.com/search?q=' + encodeURIComponent(text), 'seltool:search');
    hideSelTool();
  } else if (kind === 'send') {
    deliverSelectionToChat(text);
    hideSelTool();
  } else if (kind === 'translate') {
    const anchor = { x: Number(selToolAnchor?.x ?? 0), y: Number(selToolAnchor?.y ?? 0) };
    hideSelTool();
    translateText(text)
      .then((out) => showSelTrans(text, out, anchor))
      .catch((err) => showSelTrans(text, '翻译没成：' + String(err?.message ?? err), anchor));
  }
});

// 2026-12-02：蓝泡泡切的是这个开关，不是窗口可见性。关时立刻收掉已弹的工具条。
ipcMain.handle('seltool:get-state', () => selToolEnabled);
ipcMain.on('seltool:toggle', (event) => {
  if (!fromAnyUi(event)) return;
  selToolEnabled = !selToolEnabled;
  if (!selToolEnabled) hideSelTool();
  try { writeFileSync(selToolStateFile(), JSON.stringify({ enabled: selToolEnabled }), 'utf8'); } catch { /* 忽略 */ }
  broadcastSelToolState();
});

let selReader = null;
function startSelectionReader() {
  if (selReader && selReader.isAlive?.()) return;
  selReader = makeSelectionReader({
    spawn,
    log: (m) => console.error('[selection]', m),
    onSelection: (sel) => {
      if (Number(sel?.pid) === process.pid) return;   // 别把「在自己窗口里选字」也当成划词
      showSelTool(sel);
    },
    onDismiss: () => hideSelTool(),
  });
}

function wireSelectionShortcut() {
  startSelectionReader();
  try {
    globalShortcut.register('CommandOrControl+Alt+S', async () => {
      const r = await selReader?.read?.();
      if (r?.ok && r.text) deliverSelectionToChat(r.text);
    });
  } catch { /* 注册失败不致命 */ }
}

// F3 按住直接停播：轮询 reader 出 down（globalShortcut 拿不到 keyup，见 f3-reader.js）。
// up 事件不再发 UI——按住就停，松开不做任何事。
let f3Reader = null;
function startF3Reader() {
  if (f3Reader && f3Reader.isAlive?.()) return;
  f3Reader = makeF3Reader({
    spawn,
    log: (m) => console.error('[f3]', m),
    onDown: () => { try { sendBoth('hub:voice-start'); } catch { /* 窗口没就绪 */ } },
  });
}
function stopF3Reader() {
  try { f3Reader?.close?.(); } catch { /* 已退 */ }
  f3Reader = null;
}

// 2026-11-25：对话面板划词右键菜单 —— 粘贴读系统剪贴板，搜索开默认浏览器。
ipcMain.handle('clipboard:read', (event) => {
  if (!fromAnyUi(event)) return '';
  try { return clipboard.readText(); } catch { return ''; }
});
ipcMain.on('web:search', (event, text) => {
  if (!fromAnyUi(event)) return;
  const q = String(text ?? '').trim().slice(0, 500);
  if (!q) return;
  safeOpenExternal('https://www.bing.com/search?q=' + encodeURIComponent(q), 'web:search');
});

// 2026-12-04：星图「架构图」页的「架构诊断」按钮 —— 70M 报告用系统浏览器另开。
// 安全：不接受渲染层传来的路径/URL，只在这里拼死项目内那一个文件名。
function archDiagnosisPath() {
  return path.join(repoRoot, 'docs', '架构诊断-桌面灵溪-2026-12-04.html');
}
// 报告是开发期生成的可选文档，仓库里未必带（70M 未跟踪）。渲染层据此置灰按钮，
// 别让用户点了没反应；检查与打开共用同一路径常量，避免两处写死不同步。
ipcMain.handle('arch:check-diagnosis', (event) => {
  if (!fromAnyUi(event)) return { exists: false };
  return { exists: existsSync(archDiagnosisPath()) };
});
ipcMain.handle('arch:open-diagnosis', async (event) => {
  if (!fromAnyUi(event)) return { ok: false };
  const target = archDiagnosisPath();
  try {
    if (!existsSync(target)) return { ok: false, reason: '诊断报告不存在' };
    // 实测：Windows 下 file:// + 中文路径会让 ShellExecute 报 0x2（系统找不到指定的文件），
    // openExternal 的 rejection 没人接 → unhandledRejection → fatalExit 整只灵溪 SIGKILL。
    // openPath 收原生路径、不 reject（失败以返回的错误字符串体现），这里 await 并自己接住。
    const err = await electronShell.openPath(target);
    if (err) {
      console.log('[arch:open-diagnosis] 打开失败', err);
      // 兜底：把文件所在目录亮出来，用户能自己双击打开，不至于毫无反馈。
      try { electronShell.showItemInFolder(target); } catch { /* 忽略 */ }
      return { ok: false, reason: err };
    }
    return { ok: true };
  } catch (e) {
    console.log('[arch:open-diagnosis] 失败', String(e?.message ?? e));
    return { ok: false };
  }
});

// 2026-12-02：对话记录里把「（图片：绝对路径）」渲染成真缩略图。
// 渲染层是 file:// + contextIsolation，直接 <img src="file:///I:/..."> 会被 CORS/中文路径
// 拦掉；走 IPC 读字节转 data URL。只放行我们自己在 data/images 下存的那两类文件名，
// 杜绝借聊天记录读任意本地文件。
ipcMain.handle('chat:read-image', async (event, p) => {
  if (!fromAnyUi(event)) return null;
  try {
    const file = String(p ?? '');
    const base = path.resolve(chatImagesDir()) + path.sep;
    if (!path.resolve(file).startsWith(base)) return null;
    if (!/^(chat|lasso)-[A-Za-z0-9._-]+\.(png|jpe?g|webp|gif|bmp)$/i.test(path.basename(file))) return null;
    const buf = await fs.readFile(file);
    const ext = path.extname(file).toLowerCase();
    const mime = ext === '.jpg' || ext === '.jpeg' ? 'image/jpeg'
      : ext === '.webp' ? 'image/webp' : ext === '.gif' ? 'image/gif'
        : ext === '.bmp' ? 'image/bmp' : 'image/png';
    return `data:${mime};base64,${buf.toString('base64')}`;
  } catch { return null; }
});

ipcMain.handle('chat:pick-image', async (event) => {
  if (!fromAnyUi(event)) return { ok: false, reason: '不是本窗口' };
  const r = await dialog.showOpenDialog(win, {
    title: '选一张图给她看',
    properties: ['openFile'],
    filters: [{ name: '图片', extensions: ['png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp'] }],
  });
  if (r.canceled || !r.filePaths[0]) return { ok: false, canceled: true };
  // 复制进 data/images：记录里只引用我们自己白名单目录的文件，缩略图才读得到。
  try {
    const src = r.filePaths[0];
    const buf = await fs.readFile(src);
    const safe = String(path.extname(src).replace('.', '')).replace(/[^a-z0-9]/gi, '').slice(0, 5) || 'png';
    const dir = chatImagesDir();
    await fs.mkdir(dir, { recursive: true });
    const file = path.join(dir, `chat-${Date.now()}-${randomBytes(3).toString('hex')}.${safe}`);
    await fs.writeFile(file, buf);
    return { ok: true, path: file, name: path.basename(src), size: buf.length };
  } catch (err) {
    return { ok: false, reason: String(err?.message ?? err) };
  }
});

// —— 聊天文件附件（拖入/选择 → 存 data/files）——
const chatFilesDir = () => path.join(__dirname, '..', 'data', 'files');
function safeChatFileName(name) {
  return String(name ?? 'file').replace(/[\\/:*?"<>|]/g, '_').replace(/\.\./g, '_').slice(-120) || 'file';
}
ipcMain.handle('chat:save-file', async (event, { bytes, name } = {}) => {
  if (!fromAnyUi(event)) return { ok: false, reason: '不是本窗口' };
  try {
    const buf = Buffer.from(bytes);
    const dir = chatFilesDir();
    await fs.mkdir(dir, { recursive: true });
    const file = path.join(dir, `${Date.now()}-${randomBytes(3).toString('hex')}-${safeChatFileName(name)}`);
    await fs.writeFile(file, buf);
    return { ok: true, path: file, name: safeChatFileName(name), size: buf.length };
  } catch (err) {
    return { ok: false, reason: String(err?.message ?? err) };
  }
});
ipcMain.handle('chat:pick-file', async (event) => {
  if (!fromAnyUi(event)) return { ok: false, reason: '不是本窗口' };
  const r = await dialog.showOpenDialog(win, { title: '选个文件发给灵溪', properties: ['openFile'] });
  if (r.canceled || !r.filePaths[0]) return { ok: false, canceled: true };
  try {
    const src = r.filePaths[0];
    const buf = await fs.readFile(src);
    const dir = chatFilesDir();
    await fs.mkdir(dir, { recursive: true });
    const file = path.join(dir, `${Date.now()}-${randomBytes(3).toString('hex')}-${safeChatFileName(path.basename(src))}`);
    await fs.writeFile(file, buf);
    return { ok: true, path: file, name: safeChatFileName(path.basename(src)), size: buf.length };
  } catch (err) {
    return { ok: false, reason: String(err?.message ?? err) };
  }
});
ipcMain.handle('chat:open-file', async (event, p) => {
  if (!fromAnyUi(event)) return false;
  try {
    const file = path.resolve(String(p ?? ''));
    const base = path.resolve(chatFilesDir()) + path.sep;
    if (!file.startsWith(base) || !existsSync(file)) return false;
    const err = await electronShell.openPath(file);
    return !err;
  } catch { return false; }
});

// —— 外观（自定义圆标图片，参考 whale-desk 用图片资源）——
const appearanceFile = () => path.join(app.getPath('userData'), 'appearance.json');

async function readAppearance() {
  try {
    const raw = await fs.readFile(appearanceFile(), 'utf8');
    return JSON.parse(raw.replace(/^\uFEFF/, ''));
  } catch { return {}; }
}

async function sendDotImage() {
  const ap = await readAppearance();
  // 自定义图标同时给桌面圆标和信息卡头像用，所以要广播到所有 UI 窗口；
  // 只发 win 会让独立卡片窗一直停在「灵」字。
  if (!ap.dotImage) { sendBoth('dot-image', null); return; }
  try {
    const buf = await fs.readFile(ap.dotImage);
    const ext = path.extname(ap.dotImage).toLowerCase();
    const mime = ext === '.svg' ? 'image/svg+xml' : ext === '.webp' ? 'image/webp' : ext === '.gif' ? 'image/gif' : ext === '.jpg' || ext === '.jpeg' ? 'image/jpeg' : 'image/png';
    sendBoth('dot-image', `data:${mime};base64,${buf.toString('base64')}`);
  } catch {
    sendBoth('dot-image', null);
  }
}

ipcMain.handle('appearance:pick', async (event) => {
  // 2026-12-02：圆标本体 + 「其他 → 桌面 → 换图标」两处入口，后者在独立面板窗里，
  // 用 fromAnyUi 放行（面板窗也在 UI 家族内），别再用只认主窗的 fromOurWindow。
  if (!fromAnyUi(event)) return { ok: false, reason: '不是本窗口' };
  if (!win || win.isDestroyed()) return { ok: false, reason: '窗口不在' };
  const r = await dialog.showOpenDialog(win, {
    title: '选一张图标',
    properties: ['openFile'],
    filters: [{ name: '图片', extensions: ['png', 'jpg', 'jpeg', 'webp', 'gif', 'svg'] }],
  });
  if (r.canceled || !r.filePaths[0]) return { ok: false, canceled: true };
  const file = r.filePaths[0];
  // 先过裁剪窗（照 dsh-whale-desk：固定取景框 + 自由变换 + 圆/方导出）
  if (process.env.DESK_ICON_CROP !== '0') {
    cropSource = file;
    openCropWindow();
    return { ok: true, path: file, crop: true };
  }
  try {
    await fs.mkdir(path.dirname(appearanceFile()), { recursive: true });
    // 合并写：别把 theme 之类的其它外观字段冲掉
    const ap = await readAppearance();
    await fs.writeFile(appearanceFile(), JSON.stringify({ ...ap, dotImage: file }, null, 2), 'utf8');
    await sendDotImage();
    return { ok: true, path: file };
  } catch (err) {
    return { ok: false, reason: String(err?.message ?? err) };
  }
});

// —— 图标裁剪窗（独立窗口，一张图自己摆：平移/缩放/旋转/翻转/圆或方）——
let cropWin = null;
let cropSource = null;

function openCropWindow() {
  if (cropWin && !cropWin.isDestroyed()) { cropWin.focus(); return cropWin; }
  cropWin = new BrowserWindow({
    width: 360,
    height: 540,
    resizable: false,
    frame: false,
    alwaysOnTop: true,
    show: false,
    backgroundColor: '#0e151b',
    webPreferences: {
      preload: path.join(__dirname, 'preload-crop.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  cropWin.loadFile(path.join(__dirname, 'ui', 'crop.html'));
  cropWin.webContents.on('console-message', (...args) => {
    const a = args[1];
    const msg = a && typeof a === 'object' && 'message' in a ? a.message : args[2];
    console.log('[crop]', msg);
  });
  cropWin.once('ready-to-show', () => { try { cropWin.show(); } catch { /* 已关 */ } });
  cropWin.on('closed', () => { cropWin = null; cropSource = null; });
  return cropWin;
}

ipcMain.handle('appearance:crop-image', async (event) => {
  if (!cropWin || event.sender !== cropWin.webContents || !cropSource) return { ok: false };
  try {
    const buf = await fs.readFile(cropSource);
    const ext = path.extname(cropSource).toLowerCase();
    const mime = ext === '.svg' ? 'image/svg+xml' : ext === '.webp' ? 'image/webp' : ext === '.gif' ? 'image/gif' : ext === '.jpg' || ext === '.jpeg' ? 'image/jpeg' : 'image/png';
    return { ok: true, dataUrl: `data:${mime};base64,${buf.toString('base64')}`, name: path.basename(cropSource) };
  } catch (err) {
    return { ok: false, reason: String(err?.message ?? err) };
  }
});

ipcMain.handle('appearance:crop-save', async (event, payload) => {
  if (!cropWin || event.sender !== cropWin.webContents) return { ok: false, reason: '不是裁剪窗' };
  try {
    const m = /^data:image\/png;base64,(.+)$/.exec(String(payload?.dataUrl ?? ''));
    if (!m) return { ok: false, reason: '不是 PNG 数据' };
    const dir = path.join(app.getPath('userData'), 'icon');
    await fs.mkdir(dir, { recursive: true });
    const file = path.join(dir, `dot-${Date.now()}.png`);
    await fs.writeFile(file, Buffer.from(m[1], 'base64'));
    const ap = await readAppearance();
    await fs.writeFile(appearanceFile(), JSON.stringify({ ...ap, dotImage: file }, null, 2), 'utf8');
    await sendDotImage();
    try { cropWin.close(); } catch { /* 已关 */ }
    return { ok: true, path: file };
  } catch (err) {
    return { ok: false, reason: String(err?.message ?? err) };
  }
});

ipcMain.on('appearance:crop-cancel', (event) => {
  if (!cropWin || event.sender !== cropWin.webContents) return;
  try { cropWin.close(); } catch { /* 已关 */ }
});

// —— 皮肤：存 appearance.json，所有窗一起换 ——
const THEMES = ['cyber', 'mist', 'mint', 'slate', 'blush'];
const DEFAULT_THEME = 'cyber';
// 主进程记住当前主题：快捷栏等复用窗口打开时要用它补推（它们可能在换肤时没开着）
let currentTheme = DEFAULT_THEME;

// —— 面板字号（2026-12-03）——
// 2026-12-03 21:00 用户改口：面板字号只放大「文字」，像音效标识那样，
// 不再 setZoomFactor 把整个面板（按钮/间距/窗口）等比放大。
// 实现：主进程只存值 + 广播，渲染层写 --panel-font-scale，所有 font-size 乘这个倍率。
// 窗口尺寸与字号彻底脱钩：panel-pos.json 存实际尺寸，不再除/乘字号。
// 主桌面圆标与划词/圈选/裁剪等覆盖层不参与（它们靠屏幕坐标工作）。
// 存 appearance.json 的 panelFont 字段，和主题同一份文件、同一套读写。
const PANEL_FONT_LEVELS = [1, 1.15, 1.3, 1.5];  // 设置清单里的常用预设；滑块可以落在任意步进值
const PANEL_FONT_MIN = 1;
const PANEL_FONT_MAX = 1.5;
const PANEL_FONT_STEP = 0.05;                    // 100%–150%，每格 5%
const DEFAULT_PANEL_FONT = 1;
let currentPanelFont = DEFAULT_PANEL_FONT;
// 旧版把窗口尺寸按字号缩放，存进 panel-pos.json 的是「基准尺寸」。
// 新机制字号不再改窗口，首次启动要把基准×旧字号换算成实际尺寸，避免窗口突然缩一圈。
let fontScaleMigrated = false;

function clampPanelFont(v) {
  const n = Number(v);
  if (!Number.isFinite(n)) return DEFAULT_PANEL_FONT;
  const clamped = Math.max(PANEL_FONT_MIN, Math.min(PANEL_FONT_MAX, n));
  const snapped = Math.round((clamped - PANEL_FONT_MIN) / PANEL_FONT_STEP) * PANEL_FONT_STEP + PANEL_FONT_MIN;
  return Number(snapped.toFixed(2));
}
// 新窗补推字号：只推数值，渲染层自己写 CSS 变量，不碰窗口尺寸。
function applyPanelFont(w, kind) {
  if (!w || w.isDestroyed()) return;
  try { w.webContents.send('appearance:panel-font', currentPanelFont); } catch { /* 窗口还没就绪 */ }
}
// 开机同步读一次：异步 IPC 会让面板先按 100% 画一帧再跳档（用户看到「又变小了」）。
try {
  const ap0 = JSON.parse(readFileSync(appearanceFile(), 'utf8').replace(/^\uFEFF/, ''));
  currentPanelFont = clampPanelFont(ap0.panelFont ?? DEFAULT_PANEL_FONT);
  fontScaleMigrated = ap0.fontScaleMigrated === true;
} catch { /* 没存档就用默认 */ }

ipcMain.handle('appearance:get-panel-font', async () => {
  const ap = await readAppearance();
  currentPanelFont = clampPanelFont(ap.panelFont ?? DEFAULT_PANEL_FONT);
  return currentPanelFont;
});

// 拖动滑块过程中的实时预览：只广播字号值让各窗写 CSS 变量，不写盘、不改窗口尺寸。
// 整窗缩放已废弃，拖动时不再有任何 setBounds/resize，自然不会闪。
ipcMain.handle('appearance:preview-panel-font', (event, v) => {
  if (!fromAnyUi(event)) return { ok: false, reason: '不是本窗口' };
  const zoom = clampPanelFont(v);
  if (zoom === currentPanelFont) return { ok: true, zoom };
  currentPanelFont = zoom;
  sendBoth('appearance:panel-font', zoom);
  return { ok: true, zoom };
});

let panelFontWriteSeq = 0;
ipcMain.handle('appearance:set-panel-font', async (event, v) => {
  if (!fromAnyUi(event)) return { ok: false, reason: '不是本窗口' };
  const zoom = clampPanelFont(v);
  const seq = ++panelFontWriteSeq;
  currentPanelFont = zoom;
  try {
    const ap = await readAppearance();
    // 拖动时可能已有多个提交在途：只让最后一次落盘，避免旧值后写覆盖新值。
    if (seq === panelFontWriteSeq) {
      await fs.mkdir(path.dirname(appearanceFile()), { recursive: true });
      await fs.writeFile(appearanceFile(), JSON.stringify({ ...ap, panelFont: zoom }, null, 2), 'utf8');
    }
  } catch { /* 落盘失败也按新档位显示，下次启动退回默认 */ }
  sendBoth('appearance:panel-font', zoom);
  if (process.env.PANEL_DEBUG === '1') console.log('[panel-font] set', zoom, '→ all panels');
  return { ok: true, zoom };
});

// —— 列表行高（2026-12-03 18:20）——
// 选项浮层 / 语音输出 / 备忘列表：一行多高由用户自己定，不再按面板高度自动均分。
// 存 appearance.json 的 rowHeight 字段，和 panelFont 同一套读写/广播，跨窗口同步。
const ROW_HEIGHT_MIN = 24;
const ROW_HEIGHT_MAX = 56;
const ROW_HEIGHT_STEP = 2;
const DEFAULT_ROW_HEIGHT = 32;
let currentRowHeight = DEFAULT_ROW_HEIGHT;
function clampRowHeight(v) {
  const n = Number(v);
  if (!Number.isFinite(n)) return DEFAULT_ROW_HEIGHT;
  const c = Math.max(ROW_HEIGHT_MIN, Math.min(ROW_HEIGHT_MAX, n));
  return Math.round((c - ROW_HEIGHT_MIN) / ROW_HEIGHT_STEP) * ROW_HEIGHT_STEP + ROW_HEIGHT_MIN;
}
try {
  const apRow = JSON.parse(readFileSync(appearanceFile(), 'utf8').replace(/^\uFEFF/, ''));
  currentRowHeight = clampRowHeight(apRow.rowHeight ?? DEFAULT_ROW_HEIGHT);
} catch { /* 没存档就用默认 */ }

ipcMain.handle('appearance:get-row-height', async () => {
  const ap = await readAppearance();
  currentRowHeight = clampRowHeight(ap.rowHeight ?? DEFAULT_ROW_HEIGHT);
  return currentRowHeight;
});
// 拖动中只广播改 CSS 变量，不写盘（和字号 preview 同理，避免每步都落盘）。
ipcMain.handle('appearance:preview-row-height', (event, v) => {
  if (!fromAnyUi(event)) return { ok: false, reason: '不是本窗口' };
  const h = clampRowHeight(v);
  if (h === currentRowHeight) return { ok: true, height: h };
  currentRowHeight = h;
  sendBoth('appearance:row-height', h);
  return { ok: true, height: h };
});
ipcMain.handle('appearance:set-row-height', async (event, v) => {
  if (!fromAnyUi(event)) return { ok: false, reason: '不是本窗口' };
  const h = clampRowHeight(v);
  currentRowHeight = h;
  try {
    const ap = await readAppearance();
    await fs.mkdir(path.dirname(appearanceFile()), { recursive: true });
    await fs.writeFile(appearanceFile(), JSON.stringify({ ...ap, rowHeight: h }, null, 2), 'utf8');
  } catch { /* 落盘失败也按新值显示，下次启动退回默认 */ }
  sendBoth('appearance:row-height', h);
  return { ok: true, height: h };
});

// —— 面板置顶开关（2026-12-03 13:47）——
// 默认全体面板都不常驻置顶（用户不要「永远置顶」）。但每个面板右上角给一个按钮，
// 想让它压在别的窗口上就自己点开。状态按 kind 存 appearance.json 的 panelTop，重启记得。
let panelTop = {};
try { panelTop = (await readAppearance()).panelTop ?? {}; } catch { panelTop = {}; }
function applyPanelTop(w, kind) {
  if (!w || w.isDestroyed()) return;
  try { w.setAlwaysOnTop(!!panelTop[kind]); } catch { /* 窗口还没就绪 */ }
}
ipcMain.handle('panel:get-top', async (event) => {
  const kind = panelKindOf(event);
  return { ok: !!kind, kind, on: !!panelTop[kind] };
});
ipcMain.handle('panel:set-top', async (event, on) => {
  if (!fromAnyUi(event)) return { ok: false, reason: '不是本窗口' };
  const kind = panelKindOf(event);
  if (!kind) return { ok: false, reason: '未知面板' };
  panelTop[kind] = !!on;
  applyPanelTop(panelWins.get(kind), kind);
  try {
    const ap = await readAppearance();
    await fs.mkdir(path.dirname(appearanceFile()), { recursive: true });
    await fs.writeFile(appearanceFile(), JSON.stringify({ ...ap, panelTop }, null, 2), 'utf8');
  } catch { /* 落盘失败也按新状态显示，下次启动退回默认 */ }
  return { ok: true, on: !!on };
});

ipcMain.handle('appearance:get-theme', async () => {
  // DESK_THEME 只给自检截图用（不落盘）
  if (process.env.DESK_THEME && THEMES.includes(process.env.DESK_THEME)) {
    currentTheme = process.env.DESK_THEME;
    return currentTheme;
  }
  const ap = await readAppearance();
  // 一次性迁移：老存档没主动选过主题（或主题已下架）→ 赛博；明确选过仍在列表里的就保留。
  if (!ap.cyberMigrated) {
    const theme = ap.theme && THEMES.includes(ap.theme) ? ap.theme : DEFAULT_THEME;
    try {
      await fs.mkdir(path.dirname(appearanceFile()), { recursive: true });
      await fs.writeFile(appearanceFile(), JSON.stringify({ ...ap, theme, cyberMigrated: true }, null, 2), 'utf8');
    } catch { /* 落盘失败也按新默认显示 */ }
    currentTheme = theme;
    return theme;
  }
  currentTheme = THEMES.includes(ap.theme) ? ap.theme : DEFAULT_THEME;
  return currentTheme;
});

// 2026-12-04：appearance:pick-color handler 无发送方（preload 同名方法已清），删除。

ipcMain.handle('appearance:set-theme', async (event, t) => {
  if (!fromAnyUi(event)) return { ok: false, reason: '不是本窗口' };
  const theme = THEMES.includes(String(t)) ? String(t) : DEFAULT_THEME;
  currentTheme = theme;
  try {
    const ap = await readAppearance();
    await fs.mkdir(path.dirname(appearanceFile()), { recursive: true });
    await fs.writeFile(appearanceFile(), JSON.stringify({ ...ap, theme }, null, 2), 'utf8');
    sendBoth('appearance:theme', theme);
    // 灵溪气泡窗也是独立窗口：换主题时把颜色跟过来（不重开窗、不打断正在说的话）。
    dialogueBroadcast('dialogue:theme', theme);
    try { mediaWin?.webContents.send('media:theme', theme); } catch { /* 媒体窗没开 */ }
    // 2026-11-25：快捷输入栏也是子窗口，主题要跟过来（窗口复用，换肤即时生效）
    try { quickWin?.webContents.send('quick:theme', theme); } catch { /* 快捷栏没开 */ }
    // 2026-12-05：游戏语音字幕窗同上，不重开、不打断正在听的队友声音。
    try { if (captionsWin && !captionsWin.isDestroyed()) captionsWin.webContents.send('caption:theme', theme); } catch { /* 字幕窗没开 */ }
    // 2026-12-02：划词条 / 翻译结果 / 圈选条同样是独立浮窗，开着的也要立刻换肤。
    for (const w of [selToolWin, selTransWin, lassoWin]) {
      try { w?.webContents?.send('float:theme', theme); } catch { /* 浮窗没开 */ }
    }
    return { ok: true, theme };
  } catch (err) {
    return { ok: false, reason: String(err?.message ?? err) };
  }
});

// —— 主窗口 ——
// 卡片是竖长条，浮在圆标左边或右边（哪边有地方放哪边）
const CARD_W = 340;
const DOT_COL = 96;
let cardSide = 'left';   // 'left' = 卡片在圆标左边（圆标贴屏幕右侧时）

let lastDotScale = 1;   // 渲染端最近一次图标缩放（折叠态窗口按它长大）

function collapsedSize() {
  // 折叠态窗口 = 盘的尺寸（700），别再按图标缩放算。
  // 两件事：① 缩放纯 CSS、窗口不动才不闪；② 开盘时**不需要改窗口尺寸**——
  // Windows 上透明窗口 resize 会硬闪一帧（2026-11-13 抓帧确认：是 resize，不是 CSS）。
  return LAYOUTS.ring.w;   // 700
}

function layoutDims(mode = layoutMode) {
  if (mode === 'collapsed') {
    const s = collapsedSize();
    return { w: s, h: s, dot: [s / 2, s / 2] };
  }
  if (mode === 'card') {
    const dotX = cardSide === 'left' ? CARD_W + 24 + DOT_COL / 2 : DOT_COL / 2;
    return {
      w: CARD_W + 24 + DOT_COL,
      h: cardContentH + 32,
      dot: [dotX, 16 + cardContentH / 2],
    };
  }
  return LAYOUTS[mode];
}

function posFile() { return path.join(app.getPath('userData'), 'pos.json'); }
let posTimer = null;

// 2026-11-26：形态（collapsed/card/chat/ring）持久化。原来 layoutMode 启动强制 collapsed，
// 重启必丢。这里同步读写 shell-state.json，退出前由 saveShellStateNow 兜底落盘。
function shellStateFile() { return path.join(app.getPath('userData'), 'shell-state.json'); }
function loadShellState() {
  try {
    const raw = readFileSync(shellStateFile(), 'utf8');
    const o = JSON.parse(raw.replace(/^\uFEFF/, ''));
    if (o && LAYOUTS[o.layoutMode]) return o;
  } catch { /* 没存过 */ }
  return null;
}
function saveShellStateNow() {
  if (!ownsState) return;   // 残留壳别覆盖持锁壳的形态
  try {
    // 2026-12-01：吸附态也要持久化。只存位置不存 side，重启后圆标明明贴在边上，
    // 却没有小胶囊/悬停滑出 —— 看起来就是「不吸附、位置也没回去」。
    writeFileSync(shellStateFile(), JSON.stringify({
      layoutMode,
      dockSide: dockState?.side ?? null,
      pid: process.pid,
      ts: Date.now(),
    }), 'utf8');
  } catch { /* 忽略 */ }
}
// 启动时恢复上次形态：圆标位置已就位，围绕它把窗口放大到对应尺寸并通知渲染层。
function restoreLayout() {
  try {
    const st = loadShellState();
    if (!st || !LAYOUTS[st.layoutMode] || st.layoutMode === 'collapsed' || !win || win.isDestroyed()) return;
    layoutMode = st.layoutMode;
    const L = layoutDims(layoutMode);
    const c = dotCenterScreen();
    win.setBounds({
      x: Math.round(c.x - L.dot[0]),
      y: Math.round(c.y - L.dot[1]),
      width: L.w,
      height: L.h,
    });
    win.webContents.send('layout', layoutMode);
    win.webContents.send('layout-side', cardSide);
    console.log('[layout] 恢复上次形态 =', layoutMode);
  } catch { /* 恢复失败就保持 collapsed */ }
}

function saveDotPos() {
  if (!ownsState) return;   // 残留壳别覆盖持锁壳的位置
  try {
    const c = dotCenterScreen();
    // 2026-11-26 修：异步 writeFile 在退出时会被打断，位置丢失。改同步写。
    writeFileSync(posFile(), JSON.stringify({ x: Math.round(c.x), y: Math.round(c.y) }), 'utf8');
  } catch { /* 忽略 */ }
}

// 启动时回到上次的屏幕位置（找不到那块屏就回右下角）
async function restoreDotPos() {
  try {
    const raw = await fs.readFile(posFile(), 'utf8');
    const c = JSON.parse(raw.replace(/^\uFEFF/, ''));
    if (!Number.isFinite(c.x) || !Number.isFinite(c.y)) return false;
    const d = screen.getDisplayNearestPoint({ x: c.x, y: c.y });
    if (!d) return false;
    // 2026-11-21：圆标离屏幕边太近时，展开成径向盘会被切掉一半（实测 x=-112）。
    // 但上次是折叠态时不该按盘半径夹，否则贴右下角的圆标每次重启都被顶到屏中间，
    // 看着就是「位置没保存」。按上次形态取余量：只有 ring 留大盘半径。
    const wa = d.workArea;
    const st = loadShellState();
    const savedMode = st?.layoutMode ?? 'collapsed';
    const R = savedMode === 'ring' ? Math.round(LAYOUTS.ring.w / 2) + 8 : 40;
    let cx = Math.min(Math.max(c.x, wa.x + R), wa.x + wa.width - R);
    let cy = Math.min(Math.max(c.y, wa.y + R), wa.y + wa.height - R);
    // 2026-12-01：上次是吸附态就回到精确贴边位置（不要再被 40px 余量顶进去），
    // 并把胶囊状态恢复给渲染层，否则「位置回来了但没吸附」。
    const savedSide = DOCK_SIDES.includes(st?.dockSide) && savedMode === 'collapsed' ? st.dockSide : null;
    if (savedSide) {
      const q = dockCenter(savedSide, wa, { x: c.x, y: c.y }, 'half', lastDotScale);
      cx = q.x; cy = q.y;
    }
    const L = layoutDims();
    win.setBounds({
      x: Math.round(cx - L.dot[0]),
      y: Math.round(cy - L.dot[1]),
      width: L.w,
      height: L.h,
    });
    if (savedSide) {
      dockState = { side: savedSide, phase: 'half' };
      // 页面还没 loadFile，等 did-finish-load 再把胶囊外观同步过去
      win.webContents.once('did-finish-load', () => {
        try { win.webContents.send('dock:state', dockState); } catch { /* 窗口已关 */ }
      });
    }
    if (cx !== c.x || cy !== c.y) setTimeout(saveDotPos, 300);
    return true;
  } catch { return false; }
}

function placeBottomRight(w) {
  const { workArea } = currentDisplay();
  const L = layoutDims();
  const x = Math.round(workArea.x + workArea.width - L.w - MARGIN);
  const y = Math.round(workArea.y + workArea.height - L.h - MARGIN);
  w.setBounds({ x, y, width: L.w, height: L.h });
}

function dotCenterScreen() {
  const [x, y] = win.getPosition();
  // 折叠态圆标是居中的（CSS 50%），窗口会随图标缩放变大 —— 所以按窗口中心算，
  // 不能再拿 LAYOUTS.collapsed.dot（那是 180×180 时的常数）。
  if (layoutMode === 'collapsed') {
    const [w, h] = win.getSize();
    return { x: x + w / 2, y: y + h / 2 };
  }
  const d = layoutDims().dot;
  return { x: x + d[0], y: y + d[1] };
}

// 换形态：以圆标中心为锚，窗口围着它长大/缩小 —— 圆标不会跳
function setLayout(next) {
  if (!LAYOUTS[next] || next === layoutMode || !win || win.isDestroyed()) return;
  // 吸附态圆标贴边，直接开 700 的径向盘会被切一半 —— 先脱离吸附，把中心夹回安全区。
  // 卡片态同理（卡片菜单比圆标大），一起处理；收回折叠态时才允许继续贴边。
  let c = dotCenterScreen();
  if (dockState && next !== 'collapsed') {
    undock();
    const wa = workAreaOf(win);
    const R = next === 'ring' ? Math.round(LAYOUTS.ring.w / 2) + 8 : 40;
    c = clampCenterForLayout(c, wa, R);
  }
  if (next === 'card') {
    const wa = currentDisplay().workArea;
    // 左边放得下就放左边，否则放右边（圆标贴着屏幕右边时默认就是左边）
    cardSide = (c.x - wa.x) > (CARD_W + 24 + DOT_COL) ? 'left' : 'right';
  }
  layoutMode = next;
  saveShellStateNow();          // 形态即时落盘，重启后能恢复（2026-11-26）
  const L = layoutDims(next);   // 卡片高度是动态的，不能再用静态 LAYOUTS
  win.webContents.send('layout', next);
  win.webContents.send('layout-side', cardSide);
  if (process.env.DESK_DEBUG_LAYOUT === '1') console.log('[layout]', next, JSON.stringify(win.getBounds()));
  win.setBounds({
    x: Math.round(c.x - L.dot[0]),
    y: Math.round(c.y - L.dot[1]),
    width: L.w,
    height: L.h,
  });
  // 自检：开盘瞬间连拍，看第一帧到底是「盘」还是别的什么东西
  if (next === 'ring' && process.env.DESK_TEST_RINGFRAMES === '1') {
    const dir = path.join(app.getPath('temp'), 'ring-frames');
    fs.mkdir(dir, { recursive: true }).then(async () => {
      for (let i = 0; i < 14; i++) {
        try {
          const img = await win.webContents.capturePage();
          await fs.writeFile(path.join(dir, `f${String(i).padStart(2, '0')}.png`), img.toPNG());
        } catch { /* 忽略 */ }
        await new Promise((r) => setTimeout(r, 16));
      }
      console.log('[ringframes] done', dir);
    }).catch(() => { /* 忽略 */ });
  }
  if (process.env.DESK_DEBUG_LAYOUT === '1') {
    const b = win.getBounds();
    console.log('[bounds]', next, JSON.stringify(b), 'dot=', b.x + L.dot[0], b.y + L.dot[1]);
  }
}

function createWindow() {
  win = new BrowserWindow({
    width: LAYOUTS.collapsed.w,
    height: LAYOUTS.collapsed.h,
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    hasShadow: false,
    resizable: false,
    maximizable: false,
    minimizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  win.webContents.on('will-navigate', (e) => e.preventDefault());
  win.webContents.on('console-message', (_e, level, message) => console.log('[ui]', message));
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.setAlwaysOnTop(true);
  win.setIgnoreMouseEvents(true, { forward: true });
  startHitPoll();   // 光标轮询：光标停着不动也能把穿透关掉（见 startHitPoll 注释）
  restoreDotPos().then((ok) => {
    if (!ok) placeBottomRight(win);
    restoreLayout();   // 2026-11-26：按上次形态设窗口尺寸（圆标位置恢复后再做，避免尺寸错位）
  }).catch(() => { placeBottomRight(win); });
  // X28：媒体气泡窗复活（音乐/视频面板，数据来自 audio 适配器）
  createMediaWindow();
  maybeRunSelftest();

  // 拖动 / 换屏后记住位置（防抖 500ms）
  win.on('moved', () => {
    clearTimeout(posTimer);
    posTimer = setTimeout(saveDotPos, 500);
    // 吸附判定不在这里做：拖动走的是 setPosition，Windows 上 moved 基本不触发。
    // 真正的判定点 drag:end（渲染端松手时发）与 drag-move 实时预览，见下。
  });

  win.loadFile(path.join(__dirname, 'ui', 'index.html'));
  win.once('ready-to-show', () => win.show());
  win.on('closed', () => { win = null; stopHitPoll(); });

  // 页面加载完再要一次快照：适配器（比如工作台）可能在我们拿到第一份快照之后
  // 才把数据推过来，那时渲染进程还没订阅，事件就丢了（2026-11-10 实测：信息卡全空）。
  win.webContents.on('did-finish-load', () => {
    sendDotImage().catch(() => {});
    setTimeout(() => { sendDotImage().catch(() => {}); }, 1500);
    if (hub.ws && hub.ws.readyState === 1) {
      hub.ws.send(JSON.stringify({ t: 'hello', want: 'snapshot', seqMap: hub.seqMap }));
    }
  });

  // 把渲染进程的 console 转到终端 —— 排错时不用开 DevTools
  win.webContents.on('console-message', (...args) => {
    const a = args[1];
    const msg = a && typeof a === 'object' && 'message' in a ? a.message : args[2];
    console.log('[renderer]', msg);
  });

  return win;
}

function fromAnyUi(event) {
  return fromOurWindow(event) || panelKindOf(event) !== null;
}

function fromOurWindow(event) {
  return !!win && !win.isDestroyed() && event.sender === win.webContents;
}


const PANEL_SIZES = { card: { w: 360, h: 560 }, chat: { w: 500, h: 480 }, memory: { w: 430, h: 540 }, history: { w: 430, h: 560 }, ledger: { w: 440, h: 620 }, editor: { w: 560, h: 680 }, brain: { w: 720, h: 760 } };
const actionOwner = new Map();   // correlationId -> webContents.id（谁发起的动作，谁才能确认）         // 面板窗加载完后补发一份
// 2026-11-25：中枢自己发起的待确认动作（origin=hub，比如预测提议落地）没有「发起窗口」。
// 它由 hub:event 广播过来，确认条只在卡片窗里 —— 单独记一份 cid，只许主窗/卡片窗点。
const hubOriginCids = new Set();
let pendingHubConfirm = null;   // { cid, label }：还没确认的那条，卡片窗后开时补推
const panelWins = new Map();     // kind -> BrowserWindow
const panelPos = new Map();      // kind -> { x, y, w, h }，w/h 存实际窗口尺寸（与字号无关）
const panelMoveTimers = new Map();

// 2026-12-03 21:00：字号只改字体，不再改窗口。panel-pos.json 直接存实际尺寸。
// panelScaledSize 保留名字给老调用点，但不再乘字号；panelBaseSize 是它的别名。
function panelBaseSize(kind) {
  const p = panelPos.get(kind);
  const def = PANEL_SIZES[kind] ?? PANEL_SIZES.card;
  return { w: Math.max(260, Number(p?.w) || def.w), h: Math.max(220, Number(p?.h) || def.h) };
}
function panelScaledSize(kind) { return panelBaseSize(kind); }

// —— Live2D 独立悬浮窗（2026-11-24，借鉴 EchoBot 的 Pixi+Cubism 方案）——
// 透明无边框、可拖动、置顶。跟径向盘完全解耦：不开就不占地方。
let live2dWin = null;
const LIVE2D_SIZE = { w: 420, h: 560 };
function live2dPosFile() { return path.join(app.getPath('userData'), 'live2d-pos.json'); }
async function createLive2DWindow() {
  if (live2dWin && !live2dWin.isDestroyed()) { live2dWin.show(); return live2dWin; }
  let saved = null;
  try {
    const raw = await fs.readFile(live2dPosFile(), 'utf8');
    const o = JSON.parse(raw.replace(/^\uFEFF/, ''));
    if (o && Number.isFinite(o.x) && Number.isFinite(o.y)) saved = o;
  } catch { /* 没存过 */ }
  if (!saved) {
    const wa = screen.getPrimaryDisplay().workArea;
    saved = { x: wa.x + 24, y: wa.y + Math.max(0, wa.height - LIVE2D_SIZE.h - 24) };
  }
  const w = new BrowserWindow({
    x: saved.x, y: saved.y, width: LIVE2D_SIZE.w, height: LIVE2D_SIZE.h,
    frame: false, transparent: true, backgroundColor: '#00000000',
    hasShadow: false, resizable: true, maximizable: false, minimizable: false,
    skipTaskbar: true, alwaysOnTop: true, show: false,
    webPreferences: {
      preload: path.join(__dirname, 'live2d-preload.cjs'),
      contextIsolation: true, nodeIntegration: false, sandbox: true,
    },
  });
  w.webContents.on('will-navigate', (e) => e.preventDefault());
  w.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  w.webContents.on('console-message', (_e, level, msg) => {
    if (process.env.LIVE2D_DEBUG === '1') console.log('[live2d]', msg);
  });
  w.on('moved', () => {
    clearTimeout(createLive2DWindow._t);
    createLive2DWindow._t = setTimeout(() => {
      if (w.isDestroyed()) return;
      const b = w.getBounds();
      fs.writeFile(live2dPosFile(), JSON.stringify({ x: b.x, y: b.y }), 'utf8').catch(() => {});
    }, 400);
  });
  w.on('closed', () => { live2dWin = null; });
  live2dWin = w;
  w.loadFile(path.join(__dirname, 'ui', 'live2d.html'));
  w.once('ready-to-show', () => w.show());
  return w;
}
function live2dBroadcast(channel, value) {
  try { if (live2dWin && !live2dWin.isDestroyed()) live2dWin.webContents.send(channel, value); } catch {}
}

// —— 游戏语音字幕窗（2026-11-28）——
// 独立透明置顶窗：采 VoiceMeeter 虚拟声卡 → VAD 断句 → 本机转写 → 出字幕。
// 与圆标/径向盘完全解耦：不开就不占地方；她说话时主进程广播 caption:speak 让字幕窗屏蔽。
let captionsWin = null;
const CAPTIONS_SIZE = { w: 480, h: 320 };
function captionsPosFile() { return path.join(app.getPath('userData'), 'captions-pos.json'); }
async function createCaptionsWindow() {
  // 2026-12-01：字幕窗绝不能抢焦点。冒险岛这类游戏失焦会自己静音，
  // 字幕窗一抢焦点→游戏静音→B2 没信号→字幕永远收不到声音。showInactive 只显示不激活。
  if (captionsWin && !captionsWin.isDestroyed()) { captionsWin.showInactive(); return captionsWin; }
  let saved = null;
  try {
    const raw = await fs.readFile(captionsPosFile(), 'utf8');
    const o = JSON.parse(raw.replace(/^\uFEFF/, ''));
    if (o && Number.isFinite(o.x) && Number.isFinite(o.y)) saved = o;
  } catch { /* 没存过 */ }
  if (!saved) {
    const wa = screen.getPrimaryDisplay().workArea;
    saved = { x: wa.x + 40, y: wa.y + 80 };
  }
  const w = new BrowserWindow({
    x: saved.x, y: saved.y, width: CAPTIONS_SIZE.w, height: CAPTIONS_SIZE.h,
    frame: false, transparent: true, backgroundColor: '#00000000',
    hasShadow: false, resizable: true, maximizable: false, minimizable: false,
    skipTaskbar: true, alwaysOnTop: true, show: false,
    webPreferences: {
      preload: path.join(__dirname, 'captions-preload.cjs'),
      contextIsolation: true, nodeIntegration: false, sandbox: true,
    },
  });
  w.webContents.on('will-navigate', (e) => e.preventDefault());
  w.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  w.webContents.on('console-message', (_e, level, msg) => {
    if (process.env.CAPTIONS_DEBUG === '1') console.log('[captions]', msg);
  });
  w.on('moved', () => {
    clearTimeout(createCaptionsWindow._t);
    createCaptionsWindow._t = setTimeout(() => {
      if (w.isDestroyed()) return;
      const b = w.getBounds();
      fs.writeFile(captionsPosFile(), JSON.stringify({ x: b.x, y: b.y }), 'utf8').catch(() => {});
    }, 400);
  });
  w.on('closed', () => { captionsWin = null; broadcastCaptionState(); });
  w.on('show', () => broadcastCaptionState());
  w.on('hide', () => broadcastCaptionState());
  captionsWin = w;
  // 2026-12-05：字幕窗跟随主题。query 让首帧就是当前皮肤，did-finish-load 再推一次兜底
  // （换肤发生在开窗与加载完成之间时不会漏）。跟 dialogue 窗同一套补推思路。
  w.once('did-finish-load', () => {
    try { w.webContents.send('caption:theme', currentTheme); } catch { /* 窗口正在销毁 */ }
  });
  w.loadFile(path.join(__dirname, 'ui', 'captions.html'), { query: { theme: currentTheme } });
  // 开窗就拉起常驻转写（首次加载模型约 20s），别让队友第一句话等模型。
  try { getAsrDaemon().warmup(); } catch (e) { console.warn('[asr] 预热失败', e?.message ?? e); }
  // 同上：首次开窗也不抢焦点，保持游戏（冒险岛）处于激活态，否则游戏失焦静音。
  w.once('ready-to-show', () => w.showInactive());
  return w;
}
// 字幕窗可见态广播给主窗/面板：信息卡「字幕」按钮据此高亮（2026-12-04，跟代说同款激活态）。
// 走 show/hide/closed 三个事件汇总，比只在 toggle 里发更全：字幕窗自己点 × 关闭也要同步灭灯。
function broadcastCaptionState() {
  const on = !!captionsWin && !captionsWin.isDestroyed() && captionsWin.isVisible();
  sendBoth('caption:state', on);
}
function captionsBroadcast(on) {
  try { if (captionsWin && !captionsWin.isDestroyed()) captionsWin.webContents.send('caption:speak', !!on); } catch {}
}
function captionsAsrReady() {
  try { if (captionsWin && !captionsWin.isDestroyed()) captionsWin.webContents.send('caption:asr-ready', true); } catch {}
}

// —— 灵溪对话框悬浮窗（2026-12-01）——
// 独立透明置顶窗：灵溪 TTS 说话时把文字打字机式显示在气泡里。
// 与字幕窗分工：字幕窗显示「队友/游戏里别人说的话」，这个窗显示「灵溪自己说的话」。
// 文字来源：applyShellDirective 的 notice{voice:true} 分支转发（那里 p.text 是完整文本）。
let dialogueWin = null;
// 2026-12-02：可能出现多个气泡窗实例（并发 create + 旧窗没关）。全部登记在这里，
// 否则旧窗收不到 auto-hide，会一直透明可见地盖在桌面图标上吃掉点击。
const dialogueWins = new Set();
let dialogueCreating = null;
// 对话框窗按气泡实际尺寸自适应（见 dialogue:resize），这里只给一个贴近漫画泡的初始尺寸。
const DIALOGUE_SIZE = { w: 294, h: 150 };
function dialoguePosFile() { return path.join(app.getPath('userData'), 'dialogue-pos.json'); }
// 对话框外观偏好：主程序持有权威副本，气泡窗关着时改的值也要能带到下次打开。
function dialoguePrefsFile() { return path.join(app.getPath('userData'), 'dialogue-prefs.json'); }
async function createDialogueWindow() {
  if (quitting) return null;   // 退出中不再造窗（异步竞态的最后一道闸）
  if (dialogueWin && !dialogueWin.isDestroyed()) { dialogueWin.showInactive(); return dialogueWin; }
  // 并发保护：await 读盘期间可能又来一次调用，别再造一个窗。
  if (dialogueCreating) return dialogueCreating;
  dialogueCreating = (async () => {
    // 旧实例没收到过广播、可能还可见：先关掉，避免叠在桌面图标上挡点击。
    for (const old of [...dialogueWins]) {
      if (old.isDestroyed()) { dialogueWins.delete(old); continue; }
      if (old === dialogueWin) continue;
      try { old.close(); } catch { /* 忽略 */ }
      dialogueWins.delete(old);
    }
    let saved = null;
    try {
      const raw = await fs.readFile(dialoguePosFile(), 'utf8');
      const o = JSON.parse(raw.replace(/^\uFEFF/, ''));
      if (o && Number.isFinite(o.x) && Number.isFinite(o.y)) saved = o;
    } catch { /* 没存过 */ }
    if (quitting) return null;   // await 读盘期间可能已经进入退出流程
    if (!saved) {
      const wa = screen.getPrimaryDisplay().workArea;
      saved = { x: wa.x + Math.max(0, Math.round((wa.width - DIALOGUE_SIZE.w) / 2)), y: wa.y + 40 };
    }
    const w = new BrowserWindow({
    x: saved.x, y: saved.y, width: DIALOGUE_SIZE.w, height: DIALOGUE_SIZE.h,
    frame: false, transparent: true, backgroundColor: '#00000000',
    hasShadow: false, resizable: true, maximizable: false, minimizable: false,
    skipTaskbar: true, alwaysOnTop: true, show: false,
    webPreferences: {
      preload: path.join(__dirname, 'dialogue-preload.cjs'),
      contextIsolation: true, nodeIntegration: false, sandbox: true,
    },
  });
  w.webContents.on('will-navigate', (e) => e.preventDefault());
  w.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  w.webContents.on('console-message', (_e, level, msg) => {
    if (process.env.DIALOGUE_DEBUG === '1') console.log('[dialogue]', msg);
  });
  w.on('moved', () => {
    clearTimeout(createDialogueWindow._t);
    createDialogueWindow._t = setTimeout(() => {
      if (w.isDestroyed()) return;
      const b = w.getBounds();
      fs.writeFile(dialoguePosFile(), JSON.stringify({ x: b.x, y: b.y }), 'utf8').catch(() => {});
    }, 400);
  });
    w.on('show', () => broadcastDialogueState());
    w.on('hide', () => broadcastDialogueState());
    w.on('closed', () => {
      dialogueWins.delete(w);
      if (dialogueWin === w) dialogueWin = null;
      broadcastDialogueState();
    });
    dialogueWins.add(w);
    dialogueWin = w;
    // 新开的窗补推当前主题（换肤时它可能还没开着，收不到广播）。先注册再 load，免得错过首次加载。
    w.webContents.once('did-finish-load', () => {
      dialogueBroadcast('dialogue:theme', currentTheme);
      // 气泡窗关着时在主程序改的设置，开窗时要补推过去，否则会落到它自己的旧 localStorage。
      if (dialoguePrefsCache) dialogueBroadcast('dialogue:prefs', dialoguePrefsCache);
      // 设置面板正开着的话，新窗起来就进预览态（示例文字）。
      if (dialoguePreviewOn) dialogueBroadcast('dialogue:preview', true);
    });
    w.loadFile(path.join(__dirname, 'ui', 'dialogue.html'));
    // 2026-12-02：气泡窗不再创建即透明常驻。只有她说话/系统提示时才显示，
    // 气泡淡出后由渲染层请求隐藏（dialogue:auto-hide）。预览模式由 preview-start 显式显示。
    return w;
  })();
  try { return await dialogueCreating; } finally { dialogueCreating = null; }
}
function dialogueBroadcast(channel, value) {
  // 广播给所有登记过的气泡窗，别让任何旧实例留在「透明但可见、还吃点击」的状态。
  for (const w of dialogueWins) {
    try { if (!w.isDestroyed()) w.webContents.send(channel, value); } catch { /* 忽略 */ }
  }
}
function hideAllDialogueWindows() {
  for (const w of dialogueWins) {
    try { if (!w.isDestroyed() && w.isVisible()) w.hide(); } catch { /* 忽略 */ }
  }
}


// 统一缩放记忆：ring/dot 从各自 localStorage 迁到主进程的一个文件。
// 面板尺寸仍走 panel-pos.json（那里还存位置），但对外都通过 scale:* / panel:* 两个入口。
const SCALE_LIMITS = { ring: { min: 0.6, max: 1.15 }, dot: { min: 0.5, max: 6.0 } };
let scaleState = { ring: 1, dot: 1 };
function clampScale(target, value) {
  const lim = SCALE_LIMITS[target];
  const v = Number(value);
  return lim && Number.isFinite(v) ? Math.min(lim.max, Math.max(lim.min, Math.round(v * 100) / 100)) : 1;
}
function scaleFile() { return path.join(app.getPath('userData'), 'ui-scale.json'); }
function loadScaleState() {
  try {
    const obj = JSON.parse(readFileSync(scaleFile(), 'utf8').replace(/^\uFEFF/, ''));
    for (const t of Object.keys(SCALE_LIMITS)) {
      if (obj && obj[t] !== undefined && obj[t] !== null) scaleState[t] = clampScale(t, obj[t]);
    }
  } catch { /* 没存过就默认 */ }
  // 命中判定/贴边几何也跟着权威值走，否则重启后看着放大了却点不中。
  lastDotScale = scaleState.dot;
}
function saveScaleState() {
  if (!ownsState) return;   // 残留壳别覆盖持锁壳的缩放
  try { writeFileSync(scaleFile(), JSON.stringify(scaleState), 'utf8'); }
  catch { /* 写不了不影响交互 */ }
}

async function loadPanelPos() {
  try {
    const raw = await fs.readFile(path.join(app.getPath('userData'), 'panel-pos.json'), 'utf8');
    const obj = JSON.parse(raw.replace(/^\uFEFF/, ''));
    for (const [k, v] of Object.entries(obj ?? {})) {
      if (v && Number.isFinite(v.x) && Number.isFinite(v.y)) panelPos.set(k, { ...v });
    }
  } catch { /* 没存过就默认 */ }
  // 老版本号字缩放窗口，存档里存的是基准尺寸；新机制不缩放窗口，
  // 首次启动把基准 × 当时的字号还原成实际尺寸，避免重启后窗口莫名缩一圈。只做一次。
  if (!fontScaleMigrated && currentPanelFont > 1.001) {
    for (const v of panelPos.values()) {
      v.w = Math.round((Number(v.w) || 0) * currentPanelFont);
      v.h = Math.round((Number(v.h) || 0) * currentPanelFont);
    }
    try {
      const posFile = path.join(app.getPath('userData'), 'panel-pos.json');
      await fs.writeFile(posFile, JSON.stringify(Object.fromEntries(panelPos)), 'utf8');
      const ap = await readAppearance();
      await fs.writeFile(appearanceFile(), JSON.stringify({ ...ap, fontScaleMigrated: true }, null, 2), 'utf8');
      fontScaleMigrated = true;
    } catch { /* 迁移失败不影响本次运行，下次再试 */ }
  }
}

function savePanelPos(kind) {
  if (!ownsState) return;   // 残留壳别覆盖持锁壳的面板位置
  const w = panelWins.get(kind);
  if (!w || w.isDestroyed()) return;
  const b = w.getBounds();
  // 位置和大小一起存：面板被拉过大小，下次打开要还是那个大小。
  // 2026-12-03 21:00：字号不再缩放窗口，直接存实际尺寸，不用除字号。
  panelPos.set(kind, { x: b.x, y: b.y, w: Math.round(b.width), h: Math.round(b.height) });
  const obj = Object.fromEntries(panelPos);
  // 2026-11-25 修：原来是 fs.writeFile 异步落盘，关窗/退出时进程先走，写盘没落地
  // —— 重启后就回到初始位置。这里必须同步写，位置这种小文件没有性能问题。
  try { writeFileSync(path.join(app.getPath('userData'), 'panel-pos.json'), JSON.stringify(obj), 'utf8'); }
  catch { /* 写不了就算了，不能影响关窗 */ }
}

function saveAllPanelPosNow() {
  for (const kind of panelWins.keys()) savePanelPos(kind);
}

function saveAllPanelPosSoon() {
  clearTimeout(saveAllPanelPosSoon._t);
  saveAllPanelPosSoon._t = setTimeout(() => {
    for (const kind of panelWins.keys()) savePanelPos(kind);
  }, 400);
}

// 2026-12-03：面板一律不再常驻置顶（用户明确不要「永远置顶」）。
// showPanel 呼出时已经 setBounds + moveTop 提到普通层级最前；这里只在尺寸变化时
// 补一次 moveTop，防止拖拽缩放后被同级窗口盖住。绝不 setAlwaysOnTop(true)。
function smoothResize(w) {
  if (!w || w.isDestroyed()) return;
  let restore = null;
  w.on('will-resize', () => { if (restore) clearTimeout(restore); });
  w.on('resize', () => {
    if (restore) clearTimeout(restore);
    restore = setTimeout(() => {
      try {
        if (!w.isDestroyed() && w.isVisible() && !w.isAlwaysOnTop()) w.moveTop();
      } catch { /* 忽略 */ }
      restore = null;
    }, 220);
  });
}

function createPanelWindow(kind) {
  const size = PANEL_SIZES[kind] ?? PANEL_SIZES.card;
  const saved = panelPos.get(kind);
  // 没保存过位置时：对话面板默认贴右下角（他要求「跟她说话移到右下角」）
  if (!saved && kind === 'chat') {
    try {
      const wa = screen.getPrimaryDisplay().workArea;
      const w0 = Number(size.w) || 480;
      const h0 = Number(size.h) || 460;
      panelPos.set('chat', { x: wa.x + wa.width - w0 - 16, y: wa.y + wa.height - h0 - 16, w: w0, h: h0 });
    } catch { /* 用默认 */ }
  }
  const scaled = panelScaledSize(kind);
  const w = new BrowserWindow({
    width: scaled.w,
    height: scaled.h,
    minWidth: 260,
    minHeight: 220,
    frame: false,
    // 卡片窗必须透明：#card 淡出到 0 后不能直接露出窗口底板（用户截图里的黑矩形）。
    // 其余面板仍保留原来的实底，免得聊天/编辑窗口看起来「飘」在桌面上。
    transparent: kind === 'card',
    backgroundColor: kind === 'card' ? '#00000000' : '#111214',
    thickFrame: kind !== 'card',
    hasShadow: kind !== 'card',
    resizable: true,
    skipTaskbar: true,
    // 2026-12-03：默认不常驻置顶（用户不要「永远置顶」）；右上角置顶按钮可单独开。
    // 这里按存档恢复，点过置顶的面板重启后仍置顶。
    alwaysOnTop: !!panelTop[kind],
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  smoothResize(w);
  // 第 7 项最小版：运行状态大脑是独立只读页，不走 index.html?view=（那会整套 UI 起来）。
  // 仍然挂在 panelWins 里，所以 hub:status / theme 等既有广播照常收得到。
  if (kind === 'brain') w.loadFile(path.join(__dirname, 'ui', 'brain.html'));
  else w.loadFile(path.join(__dirname, 'ui', 'index.html'), { query: { view: kind } });
  w.webContents.on('will-navigate', (e) => e.preventDefault());
  w.webContents.on('console-message', (_e, level, message) => {
    if (process.env.PANEL_DEBUG === '1') console.log(`[panel:${kind}:${level}]`, message);
  });
  w.webContents.on('render-process-gone', (_e, d) => console.log(`[panel:${kind}] renderer gone`, d?.reason));
  w.webContents.on('did-fail-load', (_e, code, desc) => console.log(`[panel:${kind}] load fail`, code, desc));
  // 面板加载完补发一次图标：卡片头像和桌面圆标共用同一张自定义图，晚开的窗也要拿到。
  w.webContents.on('did-finish-load', () => { sendDotImage().catch(() => {});
    // 2026-12-03：全体面板字号 + 窗口同步放大；新窗补推，hide 复用窗不重开也建好了。
    applyPanelFont(w, kind);
  });
  w.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  // 2026-11-30 19:30：删掉星图「失焦就 setAlwaysOnTop(false)」的监听。
  // 点击绿泡泡把窗口叫出来时，焦点切换会立刻触发 blur，刚置顶的面板当场被打回最下层；
  // 现在星图和其它面板一样全程常驻置顶，关闭时 hide 掉即可，不需要靠失焦去取消。
  w.on('moved', () => {
    clearTimeout(panelMoveTimers.get(kind));
    panelMoveTimers.set(kind, setTimeout(() => savePanelPos(kind), 400));
  });
  // 拉过大小就记住（卡片默认按内容长高，手动拉过之后就听你的）
  w.on('resized', () => {
    clearTimeout(panelMoveTimers.get(kind));
    panelMoveTimers.set(kind, setTimeout(() => savePanelPos(kind), 400));
  });
  // 关窗时也存一次：拖动后立刻点 ×，400ms 的防抖还没到就关了窗（异步写更容易丢）
  w.on('close', () => savePanelPos(kind));
  w.on('closed', () => panelWins.delete(kind));
  panelWins.set(kind, w);
  return w;
}

// 2026-11-20：面板被拉成全屏/拖到屏幕外时的复位（Esc 或「修一修」里那项）
function resetPanelWindows() {
  const area = screen.getPrimaryDisplay().workArea;
  for (const [kind, w] of panelWins) {
    if (!w || w.isDestroyed()) continue;
    const size = panelScaledSize(kind);
    const x = Math.round(area.x + area.width - size.w - 40);
    const y = Math.round(area.y + area.height * 0.42);
    w.setBounds({ x, y, width: size.w, height: size.h });
    panelPos.set(kind, { x, y, w: size.w, h: size.h });
    try { savePanelPos(kind); } catch { /* 存不下不影响这次 */ }
  }
  try {
    if (win && !win.isDestroyed()) {
      const c = dotCenterScreen();
      const L = layoutDims(layoutMode);
      win.setBounds({ x: Math.round(c.x - L.dot[0]), y: Math.round(c.y - L.dot[1]), width: L.w, height: L.h });
    }
  } catch { /* 忽略 */ }
}
ipcMain.on('panel:reset', () => { resetPanelWindows(); });

// 2026-11-21：图标下方的快捷发送栏（悬停 1 秒出现，3 秒不动就收）
let quickWin = null;
// 2026-11-25：发送历史 —— 快捷栏 / 卡片 / 对话面板共用一份，↑↓ 翻已发过的话。
// 2026-12-04：并行挂上语音索引 —— 翻到哪条就重播当时响过的那段（她回复的 / 代说念的都算）。
// 200 条 / 24 小时，进程内即可（重启清空，属输入辅助不是聊天记录）。
const voiceHistory = makeVoiceHistory({ max: SENT_HISTORY_MAX });
function pushSentLine(text) {
  voiceHistory.push(text);
  // 渲染层的 ↑↓ 历史原来只在首次按键时拉一次就永久缓存，之后连发的新句翻不到。
  // 这里广播一声，让输入栏刷新数据源（不动正在翻的下标）。
  sendBoth('sent:changed');
}

// 中枢推来的每条 notice：带 playAudio 的就是一次真实发声，记进最近那句发出去的话。
// 同一次话轮（turnId）的流式块归到同一个索引，翻历史时一次播完整句。
function captureVoiceNotice(msg) {
  const p = msg?.payload;
  if (!p?.playAudio || p.voice !== true) return;
  const hit = voiceHistory.attach(p.playAudio, {
    turnId: p.turnId,
    text: p.text,
    proactive: !!p.proactive,
  });
  if (hit) pushQuickHistory();   // 代说/队友栏常开，新语音立刻能翻到
}

// 快捷栏在代说/队友模式下发完不收，快照只在打开时推一次会看不到刚说的几句。
// 这里补一条只带历史的轻量推送（不带模式/主题，别把用户刚切的状态冲掉）。
function pushQuickHistory() {
  if (!quickWin || quickWin.isDestroyed() || !quickWin.isVisible()) return;
  try { quickWin.webContents.send('quick:history', voiceHistory.snapshot(SENT_HISTORY_MAX)); } catch { /* 页面还没好 */ }
}

// 把一条语音的流式块拼成整句 wav，交给主窗播放队列。
// 2026-12-04：↑↓ 只是选中历史，不再「翻到就播」；真正的播放发生在
// ① 回车发送时命中旧语音（复用）② 显式回放口。两处共用这一条出口。
async function playVoiceEntry(e) {
  if (!e) return;
  const soundsDir = path.join(__dirname, 'assets', 'sounds');
  const files = e.files.filter((f) => /^voice-dyn\/[A-Za-z0-9._-]+\.wav$/i.test(f));
  if (!files.length) return;
  let playFiles = files;
  if (files.length > 1) {
    try {
      const bufs = await Promise.all(files.map((f) => fs.readFile(path.join(soundsDir, f))));
      const merged = concatWavBuffers(bufs);
      if (merged) {
        const name = `replay-${e.index}.wav`;   // 固定名覆盖，不越攒越多
        await fs.writeFile(path.join(soundsDir, 'voice-dyn', name), merged);
        playFiles = [`voice-dyn/${name}`];
      }
    } catch { /* 块被清了/读不到：退回逐块播，别让回放整个哑掉 */ }
  }
  try { win?.webContents.send('voice:replay', { index: e.index, files: playFiles }); } catch { /* 窗还没好 */ }
}

// 发送前判定：这句话此前合成过就直接播旧音频（返回 true），否则照常走中枢合成。
// 问句（？开头）一律返回 false → 强制流式新生成（答案每次不同，不能复读）。
function reuseIfCached(text) {
  const t = String(text ?? '').trim();
  if (!t || isQuestionText(t)) return false;
  const hit = voiceHistory.findByText(t);
  if (!hit) return false;
  // 语音文件可能已被清理（超 24h / 手删）。有个文件在就复用；
  // 全没了就退回中枢重新合成，别让这一发静默哑掉。
  const soundsDir = path.join(__dirname, 'assets', 'sounds');
  if (!hit.files.some((f) => /^voice-dyn\/[A-Za-z0-9._-]+\.wav$/i.test(f) && existsSync(path.join(soundsDir, f)))) {
    return false;
  }
  playVoiceEntry(hit);   // 异步拼整句，内部自己发 IPC
  return true;
}

// 保留显式回放口（面板/外部按索引重播用），但 UI 的 ↑↓ 已不再触发它。
ipcMain.on('voice:replay', async (event, histIdx) => {
  const fromQuick = !!quickWin && !quickWin.isDestroyed() && event.sender === quickWin.webContents;
  if (!fromAnyUi(event) && !fromQuick) return;
  const entries = voiceHistory.atHistIdx(histIdx);
  if (entries.length) await playVoiceEntry(entries[entries.length - 1]);
});
let quickUserMoved = false;   // 用户拖过快捷栏后，不再每次 show 都把它拽回圆标下方
// 2026-12-02：图标下对话栏缩略跟随主进程真源，不靠渲染层自己猜。
function quickBarVisible() { return !!(quickWin && !quickWin.isDestroyed() && quickWin.isVisible()); }
function broadcastQuickState() { sendBoth('quick:state', quickBarVisible()); }
function quickInputBounds() {
  const c = dotCenterScreen();
  const wa = workAreaOf(win);
  const w = 466, h = 42;   // 「代说」+「队友」两个开关，留够宽度
  let x = Math.round(c.x - w / 2);
  let y = Math.round(c.y + 110);
  if (y + h > wa.y + wa.height - 8) y = Math.round(c.y - 110 - h);
  x = Math.min(Math.max(x, wa.x + 8), wa.x + wa.width - w - 8);
  y = Math.min(Math.max(y, wa.y + 8), wa.y + wa.height - h - 8);
  return { x, y, width: w, height: h };
}
function showQuickInput() {
  try {
    if (!quickWin || quickWin.isDestroyed()) {
      quickWin = new BrowserWindow({
        width: 466, height: 42, frame: false, transparent: true, resizable: false, movable: false,
        hasShadow: false, skipTaskbar: true, alwaysOnTop: true, show: false,
        webPreferences: { preload: path.join(__dirname, "quick-input-preload.cjs"), contextIsolation: true, nodeIntegration: false },
      });
      quickWin.setAlwaysOnTop(true, "screen-saver");
      // 不按 blur 自动收：刚显示时焦点切换就会把它关掉。收不收由页面的 3 秒计时决定。
      quickWin.on("closed", () => { quickWin = null; broadcastQuickState(); });
      quickWin.loadFile(path.join(__dirname, "ui", "quick-input.html")).catch(() => {});
    }
    // 用户拖过之后保留他摆的位置；否则才按圆标下方定位
    if (!quickUserMoved) quickWin.setBounds(quickInputBounds());
    quickWin.show();
    quickWin.focus();
    // 打开时把代说状态、已发历史和当前主题交给快捷栏（主进程是共享真源；窗口复用，主题可能被改过）
    const pushShown = () => {
      try {
        const snap = voiceHistory.snapshot(SENT_HISTORY_MAX);
        quickWin.webContents.send('quick:shown', { speakMode, teamMode, ...snap });
        quickWin.webContents.send('quick:theme', currentTheme);
      } catch { /* 页面还没好 */ }
    };
    if (quickWin.webContents.isLoading()) quickWin.webContents.once('did-finish-load', pushShown);
    else pushShown();
    broadcastQuickState();
  } catch (err) { console.log("[quick]", String(err?.message ?? err)); }
}
function hideQuickInput() {
  try { quickWin?.hide(); } catch { /* 忽略 */ }
  // 2026-12-04：quick:closed 广播已无订阅方（preload onQuickClosed 已清），删除。
  broadcastQuickState();
}
// 快捷栏拖动：渲染层拖动把手指，主进程按 dx/dy 挪窗；工作区内钳制，拖过就记住位置。
ipcMain.on("quick:drag-move", (event, { dx, dy } = {}) => {
  if (!quickWin || quickWin.isDestroyed() || event.sender !== quickWin.webContents) return;
  const b = quickWin.getBounds();
  const wa = screen.getDisplayMatching(b).workArea;
  const x = Math.min(Math.max(Math.round(b.x + (Number(dx) || 0)), wa.x + 2), wa.x + wa.width - b.width - 2);
  const y = Math.min(Math.max(Math.round(b.y + (Number(dy) || 0)), wa.y + 2), wa.y + wa.height - b.height - 2);
  quickUserMoved = true;
  quickWin.setBounds({ x, y, width: b.width, height: b.height });
});
ipcMain.on("quick:reset-pos", () => {
  quickUserMoved = false;
  if (quickWin && !quickWin.isDestroyed()) quickWin.setBounds(quickInputBounds());
});
// 2026-12-04：quick:show 无发送方（preload 同名方法已清），删除；quick:close 仍由快捷栏自己调用，保留。
ipcMain.on("quick:close", () => hideQuickInput());
ipcMain.handle("quick:get-state", () => quickBarVisible());
// 2026-12-03 添加音色：一次选三个本地文件（GPT/SoVITS 权重 + 参考音 wav），
// 按扩展名自动归类交给中枢 addVoice。不读文件内容、不做格式解析，路径直接透传。
ipcMain.handle('voice:pick-files', async (event) => {
  if (!fromAnyUi(event)) return { ok: false, reason: '不是本窗口' };
  const r = await dialog.showOpenDialog(win, {
    title: '选音色文件：GPT 权重 + SoVITS 权重 + 参考音频 wav（可多选）',
    properties: ['openFile', 'multiSelections'],
    filters: [{
      name: '音色文件（GPT .ckpt/.pth、SoVITS .pth、参考音 .wav）',
      extensions: ['ckpt', 'pth', 'wav'],
    }],
  });
  if (r.canceled || !r.filePaths?.length) return { ok: false, canceled: true };
  const files = { gpt: '', sovits: '', wav: '' };
  for (const p of r.filePaths) {
    const ext = path.extname(p).toLowerCase();
    if (ext === '.wav') { files.wav ||= p; continue; }
    // 文件名里带 sovits/s2/g 的当 SoVITS，其余当 GPT；不确定时按选择顺序兜底。
    if (/sovits|[\\/]s2|[_ -]s2[_ .]/i.test(p)) files.sovits ||= p;
    else files.gpt ||= p;
  }
  if (!files.gpt && !files.sovits) { files.gpt = r.filePaths[0]; files.sovits = r.filePaths[1] || ''; }
  else if (!files.gpt) files.gpt = r.filePaths.find((p) => p !== files.sovits) || '';
  else if (!files.sovits) files.sovits = r.filePaths.find((p) => p !== files.gpt) || '';
  return { ok: true, ...files };
});

// 2026-12-03 12:27 添加音色向导：第二步按格式逐个选文件（先命名，再选 GPT/SoVITS/参考音）。
// 老的 voice:pick-files（一次多选）保留给旧调用方，不拆。
const VOICE_PICK_KINDS = {
  gpt: { title: '选 GPT 权重（.ckpt / .pth）', name: 'GPT 权重', extensions: ['ckpt', 'pth'] },
  sovits: { title: '选 SoVITS 权重（.pth）', name: 'SoVITS 权重', extensions: ['pth'] },
  wav: { title: '选参考音频（.wav）', name: '参考音频', extensions: ['wav'] },
};
// 2026-12-03 13:47：记住每种文件上次选中的文件夹，下次直接打开那个目录。
// 存 appearance.json 的 voicePickDirs（按 kind），字号/图标同一份文件，重启也记得。
let voicePickDirs = {};
try { voicePickDirs = (await readAppearance()).voicePickDirs ?? {}; } catch { voicePickDirs = {}; }
ipcMain.handle('voice:pick-one', async (event, kind) => {
  if (!fromAnyUi(event)) return { ok: false, reason: '不是本窗口' };
  const spec = VOICE_PICK_KINDS[String(kind)];
  if (!spec) return { ok: false, reason: '未知文件类型' };
  const r = await dialog.showOpenDialog(win, {
    title: spec.title,
    properties: ['openFile'],
    ...(voicePickDirs[kind] ? { defaultPath: voicePickDirs[kind] } : {}),
    filters: [{ name: `${spec.name}（${spec.extensions.map((e) => '.' + e).join(' / ')}）`, extensions: spec.extensions }],
  });
  if (r.canceled || !r.filePaths?.length) return { ok: false, canceled: true };
  const picked = r.filePaths[0];
  // 记住目录（不是文件本身），写盘失败不影响这次返回。
  const dir = path.dirname(picked);
  if (dir && voicePickDirs[kind] !== dir) {
    voicePickDirs[kind] = dir;
    try {
      const ap = await readAppearance();
      await fs.mkdir(path.dirname(appearanceFile()), { recursive: true });
      await fs.writeFile(appearanceFile(), JSON.stringify({ ...ap, voicePickDirs }, null, 2), 'utf8');
    } catch { /* 记不住目录也不挡选文件 */ }
  }
  return { ok: true, path: picked };
});
// UI 层 flash() 的 toast 也进气泡（用户要求「其他 toast 也进气泡」）。
// kind 用渲染层的 bad/ok/warn/info，直接当 level 用；时长跟 toast 的 2.6s 对齐。
ipcMain.on('ui:toast-bubble', (_e, text, kind) => bubbleSystem(text, String(kind || 'info'), 2600));
// 2026-11-25：左键点圆标 = 呼出/收回输入框（toggle）。以前每次都 show，
// 结果再点一下只是把已经开着的框又 focus 一次，收不掉。可见性以主进程为准。
ipcMain.on("quick:toggle", () => {
  if (quickWin && !quickWin.isDestroyed() && quickWin.isVisible()) hideQuickInput();
  else showQuickInput();
});
// 代说状态：渲染层切换时同步给主进程，快捷栏与主界面用同一份
let speakMode = false;
ipcMain.on("speak:mode", (event, on) => {
  // 2026-11-25：快捷栏也是代说开关的持有者之一，必须放行它的消息。
  // 之前只用 fromAnyUi（主窗口/面板窗口），把快捷栏挡在门外 → 在图标下关了代说，
  // 主进程没更新也没广播，信息面板的开关留着旧状态。这里补上 quickWin 判定。
  const fromQuick = !!quickWin && !quickWin.isDestroyed() && event.sender === quickWin.webContents;
  if (!fromAnyUi(event) && !fromQuick) return;
  const next = !!on;
  if (speakMode === next) return;
  speakMode = next;
  // 2026-11-25 修正：信息卡 / 对话面板是独立的 panelWins（各自加载 index.html?view=kind），
  // 不是 win。之前只广播给 [win, quickWin]，把面板窗口全漏了 —— 快捷栏关了代说，面板不知道。
  // 现在广播给所有持有代说开关的窗口：主窗口 + 每个面板 + 快捷栏。
  // 收到相同值的面板会自己忽略（app.js / quick-input.html 里都有 next===speakMode 早退），不会回环。
  for (const w of [win, quickWin, ...panelWins.values()]) {
    try { if (w && !w.isDestroyed()) w.webContents.send('speak:mode', speakMode); } catch { /* 窗口还没好 */ }
  }
});
// 2026-11-29：队友模式镜像。真正的开关/VM 路由仍由信息卡(app.js)持有，主进程只存一份状态，
// 好让快捷栏和面板显示同一份、并据此决定「不自动收」。别做成双真源：快捷栏不自己改状态。
let teamMode = false;
ipcMain.on('team:state', (event, on) => {
  if (!fromAnyUi(event)) return;
  const next = !!on;
  if (teamMode === next) return;
  teamMode = next;
  for (const w of [win, quickWin, ...panelWins.values()]) {
    try { if (w && !w.isDestroyed()) w.webContents.send('team:mode', teamMode); } catch { /* 窗口还没好 */ }
  }
});
// 快捷栏点「队友」→ 只转给主窗口那份 app.js 执行真正的切换。
// 不能广播给 panelWins —— 每个面板也跑 app.js，广播会让它们各自切一次。
ipcMain.on('team:toggle', (event) => {
  const fromQuick = !!quickWin && !quickWin.isDestroyed() && event.sender === quickWin.webContents;
  if (!fromAnyUi(event) && !fromQuick) return;
  try { if (win && !win.isDestroyed()) win.webContents.send('team:toggle-request'); } catch { /* 忽略 */ }
});
ipcMain.on("quick:send", (event, text, mode) => {
  if (event.sender !== quickWin?.webContents) return;
  const t = String(text ?? "").trim();
  if (!t) { hideQuickInput(); return; }
  // 关键命令（2026-12-01 队友，2026-12-04 扩到代说）：？开头 → 问大脑，答完自动 TTS 念出来。
  // 其余：代说/队友原样念，不走大脑；普通聊天走大脑。
  const parsed = (teamMode || speakMode) ? TeamMode?.parseTeamAsk?.(t, true) : null;
  const isAsk = !!(parsed?.ask && parsed.question);
  const isSpeak = !isAsk && (mode === true || (mode == null && (speakMode || teamMode)));
  const sendText = isAsk ? parsed.question : t;
  // 代说 / 队友都是「打字直接念」，发完不收栏 —— 一直置顶摆着，随时喊下一句；问问题/普通聊天发完就收
  if (!isSpeak) hideQuickInput();
  pushSentLine(sendText);
  pushQuickHistory();   // 栏还开着（代说/队友）时立刻能翻到这句
  // 2026-12-04：选中历史→回车发送 → 灵溪决定。普通聊天这句若之前合成过（声音还在缓存），
  // 直接播旧音频，不再惊动大脑/合成；问句与代说/队友不走复用（前者要新答案，后者本来就是直念）。
  if (!isSpeak && !isAsk && reuseIfCached(sendText)) {
    sendBoth("chat:me", { cid: `cached-${Date.now()}`, text: t, cached: true });
    return;
  }
  if (!hub.ws || hub.ws.readyState !== 1) return;
  const cid = `quick-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
  const action = isSpeak
    ? { t: "action", id: "tts.speak", payload: { text: sendText, stream: sendText.length > 60 }, correlationId: cid }
    : { t: "action", id: "chat", payload: { text: sendText }, correlationId: cid };
  try { hub.ws.send(JSON.stringify(action)); } catch { return; }
  // 两栏对话流都要看到这句；问问题/普通聊天挂「正在想」，代说的没有（不走大脑）
  sendBoth("chat:me", { cid, text: isAsk ? `？${sendText}` : t, speak: isSpeak });
});

// 2026-11-25：把「中枢发起、还没确认」的那条推给卡片窗。窗口还在加载就等 did-finish-load。
function pushConfirmAsk(w) {
  if (!w || w.isDestroyed() || !pendingHubConfirm) return;
  const send = () => {
    try { w.webContents.send('hub:confirm-ask', pendingHubConfirm); } catch { /* 窗口没了 */ }
  };
  if (w.webContents.isLoading()) w.webContents.once('did-finish-load', send);
  else send();
}

function showPanel(kind) {
  const key = PANEL_SIZES[kind] ? kind : 'card';
  let w = panelWins.get(key);
  if (!w || w.isDestroyed()) w = createPanelWindow(key);
  // 星图页是纯只读 HTML，面板关闭走 hide 不销毁，导致 brain.html 整个进程只 loadFile
  // 一次——改了磁盘文件，运行中的窗口仍端着旧版。每次显示前重载，关掉重开即生效。
  else if (key === 'brain' && !w.webContents.isLoading()) w.webContents.reload();
  const pos = panelPos.get(key);
  // 记住的实际尺寸；没拉过就用默认。字号不再影响窗口大小。
  const size = panelScaledSize(key);
  const area = screen.getPrimaryDisplay().workArea;
  // 默认一上一下：卡片偏下、聊天偏上，避免完全重叠
  const fallbackY = key === 'chat' ? Math.round(area.y + area.height * 0.18) : Math.round(area.y + area.height * 0.42);
  let x = pos?.x ?? Math.round(area.x + area.width - size.w - 40);
  let y = pos?.y ?? fallbackY;
  // 夹到最近那块屏的 workArea 里，换分辨率/拔屏后不会跑到屏外。
  // 2026-12-01：面板可能比 workArea 还大（星图拉到 1773×1054 这类尺寸），
  // 老写法 hi < lo 时 Math.min 会直接取 hi，把 y 夹成负数 —— 重启看着像「没记住位置」。
  const near = screen.getDisplayNearestPoint({ x, y }) ?? screen.getPrimaryDisplay();
  const wa = near.workArea;
  const loX = wa.x + 8, loY = wa.y + 8;
  const hiX = Math.max(loX, wa.x + wa.width - size.w - 8);
  const hiY = Math.max(loY, wa.y + wa.height - size.h - 8);
  x = Math.min(Math.max(x, loX), hiX);
  y = Math.min(Math.max(y, loY), hiY);
  w.setBounds({ x, y, width: size.w, height: size.h });
  // 换屏/分辨率后位置被夹过了，把夹完的结果写回去，别每次重启都重夹一遍
  savePanelPos(key);
  // 2026-12-03：面板不再是常驻置顶。呼出时只显示在普通层级最前面，
  // 用户切到别的程序就会被盖住，需要时再点圆标/绿泡呼出。
  // 主窗圆标仍是置顶的——那是桌面宠物本体，不是「面板」。
  if (key === 'brain') {
    w.show();
    w.moveTop();
    w.focus();
  } else {
    w.showInactive();
    w.moveTop();
  }
  const sendMode = () => {
    try { w.webContents.send('panel:mode', key); } catch { /* 窗口没了 */ }
  };
  if (w.webContents.isLoading()) w.webContents.once('did-finish-load', sendMode);
  else sendMode();
  // 卡片窗打开得比确认请求晚时，把那条待确认补推一次，否则固定成「有条事等你确认」却没按钮
  if (key === 'card') pushConfirmAsk(w);
  return w;
}

function panelKindOf(event) {
  for (const [kind, w] of panelWins) {
    if (w && !w.isDestroyed() && event.sender === w.webContents) return kind;
  }
  return null;
}


// X29：独立媒体面板（取代气泡窗里的媒体区；气泡按他要求删除）
let mediaWin = null;
let mediaReady = false;
let mediaPos = null;   // 拖过就记住（userData/media-pos.json）
let mediaAutoShow = true;   // 关过一次面板就记住：不再自动弹
let mediaShownByUser = false;   // 从菜单手动打开：之后媒体变化仍保持显示（直到他关）
let mediaShowPending = false;   // 菜单点了「显示」，但页面还没加载好
const mediaSessions = new Map();
function mediaPosFile() { return path.join(app.getPath('userData'), 'media-pos.json'); }
function loadMediaPos() {
  try {
    const raw = String(readFileSync(mediaPosFile(), 'utf8')).replace(/^\uFEFF/, '');
    const o = JSON.parse(raw);
    if (Number.isFinite(o?.x) && Number.isFinite(o?.y)) mediaPos = { x: o.x, y: o.y };
    if (o?.autoShow === false) mediaAutoShow = false;
  } catch { mediaPos = null; }
}
function saveMediaPos() {
  if (!mediaWin || mediaWin.isDestroyed()) return;
  const [x, y] = mediaWin.getPosition();
  const [width, height] = mediaWin.getSize();
  mediaPos = { x, y, width, height, autoShow: mediaAutoShow };
  try { writeFileSync(mediaPosFile(), JSON.stringify(mediaPos), 'utf8'); } catch { /* 写不了就算了 */ }
}
function saveMediaPref() {
  if (mediaWin && !mediaWin.isDestroyed()) return saveMediaPos();
  const base = mediaPos ?? {};
  try { writeFileSync(mediaPosFile(), JSON.stringify({ ...base, autoShow: mediaAutoShow }), 'utf8'); } catch { /* 写不了就算了 */ }
}
function positionMedia() {
  if (!mediaWin || mediaWin.isDestroyed()) return;
  if (mediaPos) { mediaWin.setPosition(Math.round(mediaPos.x), Math.round(mediaPos.y)); return; }
  const { workArea } = screen.getPrimaryDisplay();
  const [w, h] = mediaWin.getSize();
  mediaWin.setPosition(Math.round(workArea.x + workArea.width - w - 16), Math.round(workArea.y + workArea.height - h - 56));
}
function pushMedia() {
  if (!mediaWin || mediaWin.isDestroyed() || !mediaReady) return;
  const list = [...mediaSessions.values()];
  // 他手动关过面板（autoShow=false）就别再自己弹；从菜单手动打开后（shownByUser）保持显示
  if ((mediaAutoShow || mediaShownByUser) && list.length) mediaWin.showInactive(); else mediaWin.hide();
  try { mediaWin.webContents.send('media:update', list); } catch { /* 页面还没好 */ }
}
function pushMediaForced() {
  if (!mediaWin || mediaWin.isDestroyed()) return;
  try { mediaWin.webContents.send('media:update', [...mediaSessions.values()]); } catch { /* 页面还没好 */ }
}
function createMediaWindow() {
  if (mediaWin && !mediaWin.isDestroyed()) return;
  loadMediaPos();
  mediaWin = new BrowserWindow({
    width: mediaPos?.width || 380, height: mediaPos?.height || 220,
    minWidth: 240, minHeight: 180,   // 再小就装不下「标签+标题+三个键+进度条」——不给滚动条，直接不许拖那么小
    x: mediaPos?.x, y: mediaPos?.y,
    frame: false, transparent: false, backgroundColor: '#111214', thickFrame: true, hasShadow: false, resizable: true,
    skipTaskbar: true, alwaysOnTop: true, focusable: true, show: false,
    webPreferences: { preload: path.join(__dirname, 'media-preload.cjs'), contextIsolation: true, sandbox: true },
  });
  mediaWin.setAlwaysOnTop(true);
  smoothResize(mediaWin);
  mediaWin.loadFile(path.join(__dirname, 'ui', 'media.html'));
  mediaWin.on('moved', () => { saveMediaPos(); });   // 拖完立刻记，1.5 秒的推送不会再把它吸回去
  mediaWin.on('resized', () => { saveMediaPos(); });  // 原生拉大小也记住
  mediaWin.webContents.once('did-finish-load', () => {
    mediaReady = true;
    try {
      const ap = JSON.parse(readFileSync(appearanceFile(), 'utf8').replace(/^\uFEFF/, ''));
      mediaWin.webContents.send('media:theme', THEMES.includes(ap?.theme) ? ap.theme : DEFAULT_THEME);
    } catch { mediaWin.webContents.send('media:theme', DEFAULT_THEME); }
    if (!mediaPos) positionMedia();   // 只在从没拖过时给个默认位置
    pushMedia();
    if (mediaShowPending) { mediaShowPending = false; mediaWin.showInactive(); pushMediaForced(); }
  });
  mediaWin.on('closed', () => { mediaWin = null; mediaReady = false; });
}
ipcMain.on('media:act', (event, { id, payload } = {}) => {
  if (event.sender !== mediaWin?.webContents) return;
  if (!id || !/^audio\./.test(String(id))) return;
  if (!hub.ws || hub.ws.readyState !== 1) return;
  const correlationId = `media-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
  try {
    hub.ws.send(JSON.stringify({ t: 'action', id, payload: payload ?? {}, correlationId }));
  } catch { /* 断线就等下一拍 */ }
});
ipcMain.on('media:resize-by', (event, { dir, dx, dy } = {}) => {
  if (!mediaWin || mediaWin.isDestroyed() || event.sender !== mediaWin.webContents) return;
  const b = mediaWin.getBounds();
  let { x, y, width, height } = b;
  const d = String(dir ?? '');
  const ddx = Number(dx) || 0, ddy = Number(dy) || 0;
  if (d === 'e' || d === 'se') width += ddx;
  if (d === 's' || d === 'se') height += ddy;
  width = Math.max(300, Math.round(width));
  height = Math.max(140, Math.round(height));
  mediaWin.setBounds({ x: Math.round(x), y: Math.round(y), width, height });
});
ipcMain.on('media:ready', () => pushMedia());

// 内容自适应高度：媒体面板按内容长高/缩回，省得他每次手动拖
ipcMain.on('media:fit', (event, h) => {
  if (!mediaWin || mediaWin.isDestroyed() || event.sender !== mediaWin.webContents) return;
  const want = Math.round(Number(h) || 0);
  if (!(want > 0)) return;
  const b = mediaWin.getBounds();
  const wa = screen.getDisplayNearestPoint({ x: b.x + Math.round(b.width / 2), y: b.y }).workArea;
  const maxH = Math.round(wa.height * 0.7);
  const target = Math.max(180, Math.min(maxH, want));
  if (Math.abs(target - b.height) <= 2) return;
  // 贴着底边放的时候，变高要往上长，别顶到屏幕外
  const y = Math.min(b.y, wa.y + wa.height - target - 8);
  mediaWin.setBounds({ x: b.x, y, width: b.width, height: target });
});
ipcMain.on('media:close', (event) => {
  if (event.sender !== mediaWin?.webContents) return;
  mediaSessions.clear();
  // 手动关 = 以后别再自动弹；再看得从径向盘「显示播放面板」
  mediaAutoShow = false;
  mediaShownByUser = false;
  saveMediaPref();
  if (mediaWin && !mediaWin.isDestroyed()) mediaWin.hide();
});

// 径向盘「显示播放面板」：打开它；不改「自动弹」那个偏好（关过就是关过）
ipcMain.handle('media:panel', (event, { op } = {}) => {
  // 2026-11-25 复核修：这个口原来不校验来源，任何渲染窗（live2d、快捷栏）都能调
  if (!fromAnyUi(event)) return { ok: false, reason: '不是本窗口' };
  if (op === 'show' || op === 'toggle') {
    mediaShownByUser = true;
    if (mediaWin && !mediaWin.isDestroyed()) {
      if (mediaReady) {
        mediaWin.showInactive();
        pushMediaForced();
      } else {
        mediaShowPending = true;   // 页面还没好，等 did-finish-load
      }
    }
  }
  // hide：只收起这一下，不动「以后自动弹」的偏好。
  // 信息卡那个开合按钮用 hide —— 以前它发 off，点一次就把 mediaAutoShow 永久关了（2026-11-25 复核修）。
  if (op === 'hide') {
    if (mediaWin && !mediaWin.isDestroyed()) mediaWin.hide();
  }
  if (op === 'off') {
    mediaAutoShow = false;
    mediaShownByUser = false;
    saveMediaPref();
    if (mediaWin && !mediaWin.isDestroyed()) mediaWin.hide();
  }
  return { ok: true, autoShow: mediaAutoShow, shownByUser: mediaShownByUser };
});

// —— 主窗口 IPC ——
// —— Live2D 悬浮窗 IPC ——
ipcMain.on('live2d:drag-move', (event, { dx, dy } = {}) => {
  if (!live2dWin || live2dWin.isDestroyed() || event.sender !== live2dWin.webContents) return;
  const b = live2dWin.getBounds();
  live2dWin.setBounds({ x: Math.round(b.x + (Number(dx) || 0)), y: Math.round(b.y + (Number(dy) || 0)) });
});
ipcMain.on('live2d:close', (event) => {
  if (event.sender !== live2dWin?.webContents) return;
  live2dWin?.hide();
});
ipcMain.on('live2d:ready', (event) => {
  if (event.sender !== live2dWin?.webContents) return;
  // 补发当前情绪：窗口是后开的，之前的中枢事件已经错过了
  const mood = hub.lastMood ?? '';
  if (mood) live2dBroadcast('live2d:mood', mood);
});
ipcMain.on('live2d:toggle', () => {
  if (live2dWin && !live2dWin.isDestroyed() && live2dWin.isVisible()) live2dWin.hide();
  else createLive2DWindow();
});
ipcMain.on('live2d:reset', () => {
  if (live2dWin && !live2dWin.isDestroyed()) {
    const wa = screen.getPrimaryDisplay().workArea;
    live2dWin.setBounds({ x: wa.x + 24, y: wa.y + Math.max(0, wa.height - LIVE2D_SIZE.h - 24), width: LIVE2D_SIZE.w, height: LIVE2D_SIZE.h });
  }
  live2dBroadcast('live2d:reset', true);
});

// —— 游戏语音字幕窗 IPC ——
ipcMain.on('caption:drag-move', (event, { dx, dy } = {}) => {
  if (!captionsWin || captionsWin.isDestroyed() || event.sender !== captionsWin.webContents) return;
  const b = captionsWin.getBounds();
  captionsWin.setBounds({ x: Math.round(b.x + (Number(dx) || 0)), y: Math.round(b.y + (Number(dy) || 0)) });
});
ipcMain.on('caption:close', (event) => {
  if (event.sender !== captionsWin?.webContents) return;
  captionsWin?.hide();
});
ipcMain.on('caption:toggle', () => {
  if (captionsWin && !captionsWin.isDestroyed() && captionsWin.isVisible()) captionsWin.hide();
  else createCaptionsWindow();
});
// —— 灵溪对话框悬浮窗 IPC ——
ipcMain.on('dialogue:close', (event) => {
  if (![...dialogueWins].some((w) => !w.isDestroyed() && w.webContents === event.sender)) return;
  hideAllDialogueWindows();
  broadcastDialogueState();
});
// 「对话框」开关 = 气泡是否启用（不是窗口是否可见）。广播给主窗/面板让按钮高亮。
// 2026-12-02：气泡窗改为消息驱动——开着但没消息时窗口是隐藏的，不会透明常驻。
function broadcastDialogueState() {
  sendBoth('dialogue:state', dialogueEnabled);
}
ipcMain.on('dialogue:toggle', () => {
  dialogueEnabled = !dialogueEnabled;
  if (!dialogueEnabled) hideAllDialogueWindows();
  broadcastDialogueState();
});
// 渲染层在最后一条气泡淡出后请求隐藏窗口；预览期间不隐藏（设置面板要一直看得到示例）。
// 任何登记过的气泡窗都能请求隐藏自己，旧实例也不能留在屏幕上吃点击。
ipcMain.on('dialogue:auto-hide', (event) => {
  const w = [...dialogueWins].find((x) => !x.isDestroyed() && x.webContents === event.sender);
  if (!w) return;
  if (dialoguePreviewOn) return;
  if (w.isVisible()) w.hide();
});
// 「其他 → 灵溪对话框」设置面板打开时，弹出真实气泡窗显示示例，改设置所见即所得。
// 预览标志单独记：新窗 did-finish-load 时补推，避免消息发到还没加载完的 webContents。
let dialoguePreviewOn = false;
// 「其他 → 灵溪对话框」可能在卡片窗，也可能在对话面板窗（panelWins）里点开。
// 用 fromAnyUi 而不是 fromOurWindow：后者只认主窗，会把面板窗发来的预览请求挡掉。
ipcMain.on('dialogue:preview-start', async (event) => {
  if (!fromAnyUi(event)) return;
  dialoguePreviewOn = true;
  await createDialogueWindow();
  // 预览是用户主动要看的：即使气泡关闭也强制显示窗口（示例气泡常驻）。
  if (dialogueWin && !dialogueWin.isDestroyed() && !dialogueWin.isVisible()) dialogueWin.showInactive();
  dialogueBroadcast('dialogue:preview', true);
});
ipcMain.on('dialogue:preview-stop', (event) => {
  if (!fromAnyUi(event)) return;
  dialoguePreviewOn = false;
  dialogueBroadcast('dialogue:preview', false);
});
// 「其他 → 灵溪对话框」的设置：主窗改了下发到对话框窗；对话框打开时也回传当前值。
let dialoguePrefsCache = null;
try {
  const raw = readFileSync(dialoguePrefsFile(), 'utf8').replace(/^\uFEFF/, '');
  const saved = JSON.parse(raw);
  if (saved && typeof saved === 'object') dialoguePrefsCache = saved;
} catch { /* 没存过就用气泡窗自己的默认值 */ }
// 系统提示开关的权威值跟着偏好存档恢复（主进程直接读，不用等渲染层转发）。
if (typeof dialoguePrefsCache?.statusInBubble === 'boolean') sysBubbleEnabled = dialoguePrefsCache.statusInBubble;
function saveDialoguePrefs() {
  if (!dialoguePrefsCache) return;
  fs.writeFile(dialoguePrefsFile(), JSON.stringify(dialoguePrefsCache), 'utf8').catch(() => {});
}
ipcMain.handle('dialogue:get-prefs', () => dialoguePrefsCache || {});
// 字幕窗可见态查询：信息卡渲染层初次加载时据此点亮「字幕」按钮（2026-12-04）。
ipcMain.handle('caption:get-state', () => !!captionsWin && !captionsWin.isDestroyed() && captionsWin.isVisible());
ipcMain.handle('dialogue:get-state', () => [...dialogueWins].some((w) => !w.isDestroyed() && w.isVisible()));
// 启用态跟窗口可见性不是一回事：设置面板里的开关要跟着真源走（2026-12-02 卡片入口撤掉后更需要）。
ipcMain.handle('dialogue:get-enabled', () => dialogueEnabled);
ipcMain.on('dialogue:prefs-report', (event, p) => {
  if (event.sender !== dialogueWin?.webContents) return;
  // 气泡窗上报的是它自己的 localStorage 现状，只给面板显示用，**不能覆盖主进程的权威缓存**：
  // 否则气泡窗关着时在面板改的值，会在下次开窗被它自己的旧存档整个冲掉（看着像"设置没生效"）。
  // 权威源是主进程 dialoguePrefsCache（由 prefs-set 维护 + 落盘）。
  const shown = dialoguePrefsCache ? { ...dialoguePrefsCache, ...(p || {}) } : (p || {});
  sendBoth('dialogue:prefs-state', shown);
});
ipcMain.on('dialogue:prefs-set', (event, p) => {
  if (!fromAnyUi(event)) return;
  dialoguePrefsCache = { ...(dialoguePrefsCache || {}), ...(p || {}) };
  if (typeof p.statusInBubble === 'boolean') sysBubbleEnabled = p.statusInBubble;
  saveDialoguePrefs();
  try { if (dialogueWin && !dialogueWin.isDestroyed()) dialogueWin.webContents.send('dialogue:prefs', dialoguePrefsCache); } catch {}
  sendBoth('dialogue:prefs-state', dialoguePrefsCache);
});
// 窗口跟着气泡尺寸收缩/放大，保持中心点不动，气泡周围不留空白矩形。
ipcMain.on('dialogue:resize', (event, size) => {
  if (event.sender !== dialogueWin?.webContents || dialogueWin.isDestroyed()) return;
  const w = Math.round(Number(size?.w) || 0);
  const h = Math.round(Number(size?.h) || 0);
  if (w < 40 || h < 30 || w > 820 || h > 620) return;
  const b = dialogueWin.getBounds();
  const cx = b.x + b.width / 2;
  const cy = b.y + b.height / 2;
  dialogueWin.setBounds({ x: Math.round(cx - w / 2), y: Math.round(cy - h / 2), width: w, height: h });
});
// 窗口加载完才订阅 onAsrReady；引擎可能已经先就绪了，这里补一次回执。
ipcMain.on('caption:ready', (event) => {
  if (event.sender !== captionsWin?.webContents) return;
  try { getAsrDaemon().warmup(); } catch { /* 已经起过了 */ }
  if (asrDaemon?.stats?.().ready) captionsAsrReady();
});
// 队友模式切字幕采集总线（B1 ↔ B2）：字幕窗自己按 label 认设备（它有麦克风授权）。
ipcMain.on('caption:use-bus', (event, bus) => {
  if (!fromAnyUi(event)) return;
  try {
    if (captionsWin && !captionsWin.isDestroyed()) captionsWin.webContents.send('caption:use-bus', String(bus ?? ''));
  } catch { /* 字幕窗还没好 */ }
});
// 队友模式（标准版）：B1 被灵溪占用、又没有 B2，字幕整段暂停/恢复，别把她的话转成字幕。
ipcMain.on('caption:pause', (event, on) => {
  if (!fromAnyUi(event)) return;
  try {
    if (captionsWin && !captionsWin.isDestroyed()) captionsWin.webContents.send('caption:pause', !!on);
  } catch { /* 字幕窗还没好 */ }
});

// —— 队友模式：改 VoiceMeeter 发送位（spawn python 调 VM 远程接口）——
// 单一职责：把一组 {参数:0/1} 写进 VM，读回确认。UI 侧决定写什么、何时还原。
const VM_ROUTE_PY = path.join(repoRoot, 'tools', 'vm_route.py');
ipcMain.handle('vm:route', async (event, op, payload) => {
  if (!fromAnyUi(event)) return { ok: false, error: '不是本窗口' };
  const pyCandidates = [process.env.TEAM_PYTHON, 'python'].filter(Boolean);
  const args = [VM_ROUTE_PY, String(op ?? 'get'), JSON.stringify(payload ?? {})];
  const errors = [];
  for (const py of pyCandidates) {
    const r = await new Promise((resolve) => {
      let child;
      try { child = spawn(py, args, { windowsHide: true, env: { ...process.env, PYTHONIOENCODING: 'utf-8' } }); }
      catch (e) { resolve({ code: -1, err: String(e?.message ?? e) }); return; }
      let out = '', err = '';
      const timer = setTimeout(() => { try { child.kill(); } catch {} }, 8000);
      child.stdout.on('data', (d) => { out += String(d); });
      child.stderr.on('data', (d) => { err += String(d); });
      child.on('error', (e) => { clearTimeout(timer); resolve({ code: -1, err: String(e?.message ?? e) }); });
      child.on('close', (code) => { clearTimeout(timer); resolve({ code, out, err }); });
    });
    if (r.code === -1 && /ENOENT/i.test(r.err)) { errors.push(`${py}: 找不到解释器`); continue; }
    const line = String(r.out || '').trim().split(/\r?\n/).filter(Boolean).pop();
    try {
      const parsed = JSON.parse(line);
      if (parsed && typeof parsed.ok === 'boolean') return parsed;
      errors.push(`${py}: 返回格式不对`);
    } catch { errors.push(`${py}: ${(r.err || r.out || '无输出').trim().slice(-160)}`); }
    break;   // 解释器能跑但脚本失败，换解释器没用
  }
  return { ok: false, error: errors.join('；') || 'VM 路由脚本没返回' };
});

// —— 队友模式按需拉起 VoiceMeeter（2026-12-01：优先专业版，不再默认拉标准版）——
// 平时外放走系统扬声器、VM 可以关；点「队友」时再把它拉起来，不污染平时设置。
// exe 名→版本在各安装包里不统一（voicemeeterpro.exe 在有的包是 Banana、有的包是 Potato），
// 所以这里只用 exe 名「找到并拉起 VM」，不拿它判版本——版本一律由 vm_route.py detect 用
// VBVMR_GetVoicemeeterType 权威判定。已装多个时优先专业版（Banana / Potato），
// 标准版只作最后兜底：用户已明确不要标准版，而且只有专业版有 B2 能给字幕做物理隔离。
const VM_DIR = 'C:\\Program Files (x86)\\VB\\Voicemeeter\\';
const VM_EXES = [
  'voicemeeterpro.exe',     // 专业版 32 位（本机正在跑的 Banana）
  'voicemeeterpro_x64.exe', // 专业版 64 位
  'voicemeeter8x64.exe',    // 有的安装包把 Potato/8 单独放这个 exe
  'voicemeeter8.exe',
  'voicemeeter_x64.exe',    // 标准版兜底
  'voicemeeter.exe',
];
function vmRunningExe() {
  const list = spawnSync('tasklist', [], { encoding: 'utf8', windowsHide: true });
  const out = String(list.stdout || '');
  return VM_EXES.find((exe) => out.toLowerCase().includes(exe.toLowerCase())) || null;
}
// 单飞：已经运行不再拉；正在拉也复用同一次，避免代说/队友/字幕几乎同时到时各 spawn 一个。
let vmStartInFlight = null;
function startVmOnce() {
  if (vmStartInFlight) return vmStartInFlight;
  vmStartInFlight = (async () => {
    try {
      const running = vmRunningExe();
      console.log('[vm:start] 已在运行=', running || '无');
      if (running) return { ok: true, already: true, exe: running };
      const installed = VM_EXES.find((exe) => existsSync(VM_DIR + exe));
      if (!installed) {
        console.log('[vm:start] 各版本 exe 都没找到');
        return { ok: false, error: '找不到 VoiceMeeter（Banana / Potato / 标准版都没装）' };
      }
      const child = spawn(VM_DIR + installed, [], { detached: true, stdio: 'ignore', windowsHide: false });
      child.unref?.();
      console.log('[vm:start] 已 spawn', installed, 'pid=', child.pid, 'exitCode=', child.exitCode);
      return { ok: true, started: true, pid: child.pid, exe: installed };
    } catch (err) {
      console.log('[vm:start] 异常', String(err?.message ?? err));
      return { ok: false, error: String(err?.message ?? err) };
    }
  })();
  vmStartInFlight.finally(() => { vmStartInFlight = null; });
  return vmStartInFlight;
}
ipcMain.handle('vm:start', async (event) => {
  const src = fromAnyUi(event) ? 'ui' : (event.sender?.getURL?.() || 'unknown');
  console.log('[vm:start] 被调用 fromAnyUi=', fromAnyUi(event), 'src=', src);
  if (!fromAnyUi(event)) { console.log('[vm:start] 拒绝：非本窗口'); return { ok: false, error: '不是本窗口' }; }
  return startVmOnce();
});

ipcMain.on('passthrough', (event, ignore) => {
  if (!fromOurWindow(event)) return;
  passthroughToggles += 1;
  if (process.env.DESK_LOG_PASS === '1') console.log('[pass]', !!ignore);
  win.setIgnoreMouseEvents(!!ignore, ignore ? { forward: true } : undefined);
});

// —— 唤醒词配置（2026-12-05）——
// 渲染层只读这一份，来自 config/hub.json 的 voice.wakeWord。
// 默认 enabled=false：不常驻偷录，用户明确打开才开麦。改配置后下次启动生效。
ipcMain.handle('wake:config', (event) => {
  if (!fromAnyUi(event)) return { ok: false, enabled: false, reason: '不是本窗口' };
  try {
    const cfg = JSON.parse(readFileSync(path.join(repoRoot, 'config', 'hub.json'), 'utf8'));
    const w = cfg?.voice?.wakeWord ?? {};
    return {
      ok: true,
      enabled: w.enabled === true,
      words: Array.isArray(w.words) && w.words.length ? w.words : ['灵溪'],
      confirmMs: Math.max(150, Number(w.confirmMs) || 300),
      cooldownMs: Math.max(1000, Number(w.cooldownMs) || 3000),
      listenMs: Math.max(5000, Number(w.listenMs) || 30000),
      maxWaitMs: Math.max(500, Number(w.maxWaitMs) || 6000),
      silenceRms: Math.max(0, Number(w.silenceRms) || 120),
    };
  } catch (err) {
    return { ok: false, enabled: false, reason: String(err?.message ?? err) };
  }
});

// —— 光标轮询（穿透的兜底）——
// forward:true 只转发「鼠标移动」，不转发按键。于是光标停在圆标上没动时
// （启动后、右键关盘后、拖完停住），窗口还是穿透态，那一下右键直接落到下层窗口，
// 渲染端连事件都收不到。这里每 100ms 把光标在窗口里的坐标喂过去，
// 让渲染端用同一份 hitTest 判一次 —— 不依赖 mousemove。
const HIT_POLL_MS = 60;   // 光标轮询：100→60ms，收回更跟手（穿透判定也跟着更灵敏）
let hitPollTimer = null;
let hoverPointOverride = null;  // 仅 DESK_TEST_HOVER 自测注入光标点；正常为 null 走真实 screen 光标
// 2026-11-24 重做 X22：拖到屏幕四边 → 圆标中心贴边、收成小胶囊（外观在 CSS）；悬停滑出整圆，离开收回。
// 旧细条方案没生效的根因：靠 moved 触发（setPosition 不触发）+ 按窗口边判定（圆标在中心）+ 裁窗裁掉圆标。
// 胶囊只换渲染层外观，几何/命中仍以圆标中心为锚。悬停展开在 startHitPoll 里判定（点击仍可兜底）。
let dockState = null;   // { side: 'left'|'right'|'top'|'bottom', phase: 'half'|'full' }
// LIVE_SNAP_THRESHOLD 在 edge-dock.js（和 dragStep 一起，便于单测）
let dragFree = null;             // 拖拽期「未吸附」的圆标中心：吸附只改显示，不吞位移（2026-11-25 复核修）
let dragSnapSide = null;         // 最近一次位移复核出的贴边方向，松手直接用它
let dragOriginSide = null;       // 本次拖动开始前是否已吸附（2026-12-01：缩小拖动不该脱钩）
let dragMoved = false;           // 本次是否真的移动过（纯点击不能误触发脱离）
let docking = false;
let dockGlide = null;   // 滑出/收回动画的计时器
let dockHoldUntil = 0;  // 滑出后的宽限期：只为盖住展开动画 + 一次轮询
let dockRearmUntil = 0; // 收回后的重新武装期：这段时间内不因悬停在胶囊边上又立刻弹出（防抖）
let dockLeftSince = null; // 光标首次离开圆标的时刻；离开满 COLLAPSE_LEAVE_DELAY_MS(2s) 才收回，中途回来清零
function workAreaOf(win) {
  try { return screen.getDisplayMatching(win.getBounds()).workArea; } catch { return screen.getPrimaryDisplay().workArea; }
}

// 把圆标中心挪到目标位置（窗口以圆标中心为锚，跟着长大/缩小）
function placeDockCenter(side, phase, scale = lastDotScale) {
  if (!win || win.isDestroyed()) return;
  const wa = workAreaOf(win);
  const center = dockCenter(side, wa, dotCenterScreen(), phase, scale);
  const L = layoutDims();   // 折叠态 = 700×700，圆标在中心
  docking = true;
  win.setBounds(windowBoundsForCenter(center, L));
  setTimeout(() => { docking = false; }, 120);
  clearTimeout(posTimer);
  posTimer = setTimeout(saveDotPos, 500);
}

// 吸附：记住当前形态，圆标中心贴边收成小胶囊
function dockTo(side) {
  if (!win || win.isDestroyed() || layoutMode !== 'collapsed') return;
  if (dockState && dockState.side === side && dockState.phase === 'half') return;
  dockState = { side, phase: 'half' };
  placeDockCenter(side, 'half');
  saveShellStateNow();   // 吸附态即时落盘，别等退出（2026-12-01）
  try { win.webContents.send('dock:state', dockState); } catch {}
}

// 缓动：弹出快起慢收（有「探出来」的轻盈感），收回快收（利落）。
// easeOutCubic 起步猛、尾段稳，比线性插值看着顺很多。
const easeOutCubic = (k) => 1 - Math.pow(1 - k, 3);
const easeInOutCubic = (k) => (k < 0.5 ? 4 * k * k * k : 1 - Math.pow(-2 * k + 2, 3) / 2);

// 胶囊 → 滑出整圆：悬停触发（渲染端点击也走这里兜底）。分几帧挪过去，不是瞬移（瞬移会被当成闪屏）
function expandDock() {
  if (!dockState || dockState.phase !== 'half' || !win || win.isDestroyed()) return;
  dockState = { ...dockState, phase: 'full' };
  // 保护期盖住弹出动画(~150ms)+一次轮询；离开计时从「展开后光标首次离开」才开始。
  dockHoldUntil = Date.now() + 200;
  dockLeftSince = null; // 刚弹出，还没进入「离开计时」
  dockRearmUntil = 0;   // 展开即解除「收回后的重新武装」
  glideDockCenter(() => dockCenter(dockState.side, workAreaOf(win), dotCenterScreen(), 'full', lastDotScale), { steps: 9, ease: easeOutCubic });
  try { win.webContents.send('dock:state', dockState); } catch {}
}

// 光标离开圆标 → 收回成小胶囊（收得比弹出快，手感利落）
function collapseDock() {
  if (!dockState || dockState.phase !== 'full' || !win || win.isDestroyed()) return;
  dockState = { ...dockState, phase: 'half' };
  dockLeftSince = null; // 已收回，清掉离开计时
  // 收回后短暂「重新武装」：这段时间鼠标若还贴在胶囊边上，不再立刻弹出去 —— 防边缘反复抖。
  dockRearmUntil = Date.now() + 450;
  glideDockCenter(() => dockCenter(dockState.side, workAreaOf(win), dotCenterScreen(), 'half', lastDotScale), { steps: 6, ease: easeInOutCubic });
  try { win.webContents.send('dock:state', dockState); } catch {}
}

function glideDockCenter(targetFn, { steps = 6, ease = easeOutCubic } = {}) {
  clearInterval(dockGlide);
  docking = true;
  const L = layoutDims();
  const from = dotCenterScreen();
  const to = targetFn();
  let i = 1;
  dockGlide = setInterval(() => {
    if (!win || win.isDestroyed() || !dockState) { clearInterval(dockGlide); docking = false; return; }
    const k = ease(Math.min(1, i / steps));
    const c = { x: from.x + (to.x - from.x) * k, y: from.y + (to.y - from.y) * k };
    win.setBounds(windowBoundsForCenter(c, L));
    if (++i > steps) { clearInterval(dockGlide); dockGlide = null; docking = false; }
  }, 18);
}

function undock() {
  dragSnapSide = null;
  dockLeftSince = null;
  if (!dockState) return;
  dockState = null;
  clearInterval(dockGlide);
  dockGlide = null;
  docking = false;
  saveShellStateNow();   // 脱离吸附也要即时落盘（2026-12-01）
  try { win.webContents.send('dock:state', null); } catch {}
}

function startHitPoll() {
  if (hitPollTimer) return;
  hitPollTimer = setInterval(() => {
    if (!win || win.isDestroyed() || !win.isVisible()) return;
    let p;
    try { p = hoverPointOverride || screen.getCursorScreenPoint(); } catch { return; }
    const b = win.getBounds();
    const x = p.x - b.x;
    const y = p.y - b.y;
    const inside = x >= 0 && y >= 0 && x <= b.width && y <= b.height;
    // 吸附态：悬停胶囊 → 自动滑出整圆；滑出后光标离开圆标（不是离开整个窗口）→ 收回胶囊。
    // 迟滞防抖：胶囊热区（矩形、约 19×47）远小于圆标判定半径（>=72），滑出时圆心离边
    // 从 6 移到 36，光标停在原地时距新圆心约 30 < 72 → 仍算「在圆标上」，不会刚滑出又收回。
    // docking 动画期间不判定，避免窗口在滑动时把光标误判成离开。
    if (dockState && !docking && layoutMode === 'collapsed') {
      const d = layoutDims().dot;   // 数组 [cx, cy]，别直接当对象传
      const dotC = { x: d[0], y: d[1] };
      const now = Date.now();
      const onPill = isOnPill({ x, y }, dotC, dockState.side, lastDotScale);
      const onDot = isOnDot({ x, y }, dotC, lastDotScale);
      // 离开计时：光标首次离开圆标记时刻，中途回来清零；满 1s 才判收回。
      dockLeftSince = leaveSince({ onDot, now, leftSince: dockLeftSince });
      if (shouldExpand({ phase: dockState.phase, now, rearmUntil: dockRearmUntil, onPill, inside })) {
        expandDock();
      } else if (shouldCollapse({ phase: dockState.phase, now, holdUntil: dockHoldUntil, onDot, leftSince: dockLeftSince })) {
        collapseDock();
      }
    }
    try { win.webContents.send('hit:cursor', { x, y, inside }); } catch { /* 页面还没加载好 */ }
  }, HIT_POLL_MS);
  hitPollTimer.unref?.();
}
function stopHitPoll() {
  if (hitPollTimer) clearInterval(hitPollTimer);
  hitPollTimer = null;
}

// 统一缩放状态入口：渲染进程只认这些 IPC，不再各存各的 localStorage。
// 同步通道给页面启动时用（异步 invoke 会先渲染 100% 再跳回来）。
ipcMain.on('scale:get-sync', (event) => {
  event.returnValue = fromAnyUi(event) ? { ...scaleState } : null;
});

ipcMain.handle('scale:get', (event) => {
  if (!fromAnyUi(event)) return null;
  return { ...scaleState };
});

ipcMain.on('scale:set', (event, { target, value } = {}) => {
  if (!fromAnyUi(event)) return;
  const t = String(target ?? '');
  if (!SCALE_LIMITS[t]) return;
  const v = clampScale(t, value);
  if (scaleState[t] === v) return;
  scaleState[t] = v;
  if (t === 'dot') lastDotScale = v;   // 滚轮缩放后命中判定要立刻跟上
  saveScaleState();
});

// 2026-12-04：dot:scale handler 无发送方（缩放统一走 scale:*），删除。

ipcMain.on('layout', (event, mode) => {
  if (!fromOurWindow(event)) return;
  setLayout(String(mode));
});

ipcMain.on('drag-move', (event, delta) => {
  if (!fromOurWindow(event) || !delta) return;
  const dx = Math.round(Number(delta.dx) || 0);
  const dy = Math.round(Number(delta.dy) || 0);
  if (!dx && !dy) return;
  // 2026-11-24：吸附态下再拖 = 手动脱离，先清掉半圆状态,免得松手又吸回去
  // 2026-12-01：但记下起始边 —— 缩放后滑出态圆心离边可能 > 判定阈值，
  // 轻推一下不该直接掉出吸附；真正拖远了才由下面的阈值判脱离。
  if (!dragMoved) dragOriginSide = dockState?.side ?? null;
  dragMoved = true;
  if (dockState) undock();
  const L = layoutDims();
  const wa = workAreaOf(win);
  const [x, y] = win.getPosition();
  // 未吸附的中心单独累加：拖动一开始就从圆标当前位置起算，之后不再读窗口位置 ——
  // 否则吸附过的窗口位置会把位移吃掉（旧写法：每帧从「已吸附的位置」重算，往里拖永远出不来）
  if (!dragFree) dragFree = { x: x + L.dot[0], y: y + L.dot[1] };
  const step = dragStep({
    free: dragFree, delta: { dx, dy }, wa, margin: HALF_INSET,
    scale: lastDotScale, threshold: liveSnapThreshold(lastDotScale),
  });
  dragFree = step.free;
  // 还在原来那条边的判定范围内就保持吸附，拖远了才清空
  dragSnapSide = step.side
    ?? (dragOriginSide && nearestEdge(step.center, wa, dockSnapThreshold(lastDotScale)) === dragOriginSide ? dragOriginSide : null);
  const nx = Math.round(step.center.x - L.dot[0]);
  const ny = Math.round(step.center.y - L.dot[1]);
  win.setPosition(nx, ny, false);
  clearTimeout(posTimer);
  posTimer = setTimeout(saveDotPos, 500);
  // 吸附/夹边都会改变实际位移，面板要按实际走的距离跟，不然会错位
  const adx = nx - x;
  const ady = ny - y;
  // 面板跟着圆标一起走：相对位置不变（拖到哪里，打开的面板跟到哪里）
  for (const [kind, pw] of panelWins) {
    if (!pw || pw.isDestroyed() || !pw.isVisible()) continue;
    const b = pw.getBounds();
    pw.setPosition(b.x + adx, b.y + ady, false);
    panelPos.set(kind, { ...(panelPos.get(kind) ?? {}), x: b.x + adx, y: b.y + ady });
  }
  saveAllPanelPosSoon();
});

// 松手时判吸附：只看圆标中心离哪条边最近（不看窗口边，圆标在窗口正中心）
ipcMain.on('drag-end', (event) => {
  if (!fromOurWindow(event) || !win || win.isDestroyed()) return;
  if (layoutMode !== 'collapsed') { dragSnapSide = null; dragFree = null; dragOriginSide = null; dragMoved = false; return; }
  // 优先用拖动中最后一次复核出的边；一次都没复核到才按当前位置补判。
  // 2026-11-25：放大后滑出态圆心离边 > 判定阈值，别把「点了一下」误判成脱离吸附 ——
  // 已吸附且没判出新边时保留原边，圆标才还能缩回细长条。
  const side = resolveDockSideOnDragEnd({
    snappedSide: dragSnapSide,
    center: dotCenterScreen(),
    wa: workAreaOf(win),
    // 真拖动过就别用 currentSide 兜底，否则往屏幕中间拖也会重新吸回去
    currentSide: dragMoved ? null : dragOriginSide,
    threshold: dockSnapThreshold(lastDotScale),   // 阈值随图标缩放（2026-12-01）
  });
  dragSnapSide = null;
  dragFree = null;   // 下一次拖动从新的窗口位置重新起算
  dragOriginSide = null;
  dragMoved = false;
  if (side) dockTo(side);
  else undock();
});

// 点半圆 → 滑出整圆（渲染端只发这个信号，几何全在主进程）
ipcMain.on('dock:expand', (event) => {
  if (!fromOurWindow(event)) return;
  expandDock();
});
// 2026-12-04：move-to-display handler 无发送方（preload 同名方法已清），删除。副屏拖动圆标仍可用。

ipcMain.on('quit', (event) => {
  console.log('[quit] 收到退出请求', fromOurWindow(event));
  quitLog(`收到退出请求 fromOurWindow=${fromOurWindow(event)}`);
  if (!fromAnyUi(event)) { quitLog('退出请求被拒：来源非本窗口'); return; }
  app.quit();
});


ipcMain.on('panel:toggle', (event, kind) => {
  if (!fromAnyUi(event) && panelKindOf(event) === null) return;
  const key = PANEL_SIZES[kind] ? String(kind) : 'card';
  const w = panelWins.get(key);
  if (w && !w.isDestroyed() && w.isVisible()) {
    savePanelPos(key);
    w.hide();
  } else {
    showPanel(key);
  }
});

// 2026-12-04：diag:copy handler 无发送方（preload 同名方法已清），删除。诊断复制走「其他→日志」。

// 「其他 → 设置与修复 → 日志」：用系统默认程序打开当天的中枢日志。
// 文件名跟 hub/log.js 的 dayStamp() 一致（本地日期）；文件还没落、或 .jsonl 没关联默认程序时，
// 退回打开日志目录，至少能看到日志文件。路径全在主进程拼，不收渲染层传参。
ipcMain.handle('log:open', async (event) => {
  if (!fromAnyUi(event)) return { ok: false, reason: '来源非本窗口' };
  try {
    const d = new Date();
    const pad = (n) => String(n).padStart(2, '0');
    const day = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
    const logsDir = path.join(dataDir, 'logs');
    const logFile = path.join(logsDir, `hub-${day}.jsonl`);
    if (existsSync(logFile)) {
      const err = await electronShell.openPath(logFile);
      if (!err) return { ok: true, path: logFile };
    }
    // 当天日志还没生成，或没关联默认程序 → 打开目录
    const err = await electronShell.openPath(logsDir);
    if (err) { console.log('[log:open] 打开失败', err); return { ok: false, reason: err }; }
    return { ok: true, path: logsDir };
  } catch (e) {
    console.log('[log:open] 失败', String(e?.message ?? e));
    return { ok: false, reason: String(e?.message ?? e) };
  }
});

// 「其他 → 设置与修复 → 本次日志」：只抽本次运行的日志（startedAt == 当前中枢世代），
// 写到 data/logs/本次日志.jsonl 再打开。中枢日志按天分文件，一次运行可能跨天，
// 所以从启动那天扫到今天；中枢重启后世代变了，下次点会重新生成、覆盖这份。
ipcMain.handle('log:open-session', async (event) => {
  if (!fromAnyUi(event)) return { ok: false, reason: '来源非本窗口' };
  const gen = Number(hub.startedAt) || 0;
  if (!gen) return { ok: false, reason: '中枢还没连上，等它就绪再试' };
  try {
    const pad = (n) => String(n).padStart(2, '0');
    const dayStr = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
    const logsDir = path.join(dataDir, 'logs');
    const start = new Date(gen);
    const from = new Date(start.getFullYear(), start.getMonth(), start.getDate());
    const now = new Date();
    const to = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    const lines = [];
    for (let d = from; d <= to; d = new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1)) {
      const file = path.join(logsDir, `hub-${dayStr(d)}.jsonl`);
      if (!existsSync(file)) continue;
      const content = await fs.readFile(file, 'utf8');
      for (const line of content.split('\n')) {
        if (!line.trim()) continue;
        try { if (JSON.parse(line).startedAt === gen) lines.push(line); } catch { /* 坏行跳过 */ }
      }
    }
    if (!lines.length) return { ok: false, reason: '本次还没有日志' };
    // 固定文件名：下次点（可能是新世代）会重写，不会堆一堆历史文件
    const out = path.join(logsDir, '本次日志.jsonl');
    await fs.writeFile(out, lines.join('\n') + '\n', 'utf8');
    const err = await electronShell.openPath(out);
    if (err) {
      const dirErr = await electronShell.openPath(logsDir);
      if (dirErr) { console.log('[log:open-session] 打开失败', err, dirErr); return { ok: false, reason: err }; }
    }
    return { ok: true, path: out, count: lines.length };
  } catch (e) {
    console.log('[log:open-session] 失败', String(e?.message ?? e));
    return { ok: false, reason: String(e?.message ?? e) };
  }
});

function restartHub() {
  console.log('[hub] 用户请求重启中枢');
  // 人工重启 = 解封：熔断置过 stopping，这里要能拉回来
  hub.stopping = false;
  crashFuse.reset();
  hub.retry = 0;
  if (hub.child) {
    hub.manualRestart = true;   // 这次 kill 是我们自己发起的，别记成崩溃
    try { hub.child.kill(); } catch { hub.manualRestart = false; }
  } else {
    // 没有自己拉起来的中枢（复用外部那种），直接重连
    ensureHub().then((rt) => connect(rt)).catch(() => scheduleReconnect());
  }
}

ipcMain.on('hub:restart', (event) => {
  if (!fromAnyUi(event)) return;
  restartHub();
});

// —— 2026-12-03 16:00：本地游戏辅助脚本开关（其他面板）——
// 不进 hub 能力体系：纯本机进程启停，不需要模型调用/审计确认条。
// 状态靠扫命令行（脚本会 UAC 自我提权、PID 会变），指标通过 hub:event 推给全体 UI。
const gameScriptState = { ok: false, scripts: {} };
let gameScriptTimer = null;
let gameScriptScanning = false;
// 异步扫进程：WMI 全量查询实测约 190ms，spawnSync 版每 5 秒把 Electron 主进程
// 同步冻住一次，透明无框窗上的鼠标就会一顿一顿。改成后台子进程，主进程不阻塞。
function scanGameScripts() {
  return new Promise((resolve) => {
    try {
      const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', SCAN_COMMAND], {
        windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
      });
      let out = '';
      let timedOut = false;
      const timer = setTimeout(() => { timedOut = true; try { child.kill(); } catch { /* 已退出 */ } }, 8000);
      child.stdout?.on('data', (d) => { out += String(d); });
      child.on('error', () => { clearTimeout(timer); resolve(null); });
      child.on('close', (code) => {
        clearTimeout(timer);
        if (timedOut || code !== 0) return resolve(null);
        try { resolve(parseProcessRows(out)); } catch { resolve(null); }
      });
    } catch { resolve(null); }
  });
}
// UAC 确认期间 PowerShell 会一直挂着；同样用异步，别让主进程跟着卡住。
function stopGameScriptPid(pid) {
  return new Promise((resolve) => {
    try {
      const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', buildStopCommand(pid)], {
        windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
      });
      let err = '';
      let timedOut = false;
      const timer = setTimeout(() => { timedOut = true; try { child.kill(); } catch { /* 已退出 */ } }, 20000);
      child.stderr?.on('data', (d) => { err += String(d).slice(0, 300); });
      child.on('error', (e) => { clearTimeout(timer); resolve(String(e?.message ?? e)); });
      child.on('close', (code) => {
        clearTimeout(timer);
        resolve(timedOut || code !== 0 ? (err || '提权失败') : '');
      });
    } catch (e) { resolve(String(e?.message ?? e)); }
  });
}
function pushGameScriptMetrics(rows) {
  if (!rows) return;
  const status = buildStatus(rows);
  let changed = !gameScriptState.ok;
  for (const s of GAME_SCRIPTS) {
    const was = gameScriptState.scripts[s.id]?.running;
    if (was !== status[s.id].running) changed = true;
  }
  gameScriptState.ok = true;
  gameScriptState.scripts = status;
  // 状态没变就不刷指标，免得「其他」浮层每轮都重建（轮询是 5s 一次）。
  if (!changed) return;
  for (const s of GAME_SCRIPTS) {
    sendBoth('hub:event', {
      type: 'metric',
      payload: { id: metricId(s.id), label: s.label, value: statusValue(status[s.id]) },
      ts: Date.now(),
    });
  }
}
async function refreshGameScripts() {
  if (gameScriptScanning) return;          // 上一轮还没回来就跳过，别堆请求
  gameScriptScanning = true;
  try { pushGameScriptMetrics(await scanGameScripts()); }
  finally { gameScriptScanning = false; }
}
function startGameScriptPolling() {
  refreshGameScripts();
  if (gameScriptTimer) clearInterval(gameScriptTimer);
  // 15s 一次足够跟上手关脚本；WMI 查询本身就吃 CPU，密了会拖慢整机。
  gameScriptTimer = setInterval(refreshGameScripts, 15000);
  gameScriptTimer.unref?.();
}

ipcMain.handle('gameScript:list', async (event) => {
  if (!fromAnyUi(event)) return { ok: false, reason: '不是本窗口' };
  // 只读缓存，不在这里触发 WMI：打开「其他」面板不该等半秒。
  return { ok: true, scripts: JSON.parse(JSON.stringify(gameScriptState.scripts)) };
});

ipcMain.handle('gameScript:start', async (event, id) => {
  if (!fromAnyUi(event)) return { ok: false, reason: '不是本窗口' };
  const s = GAME_SCRIPTS.find((x) => x.id === id);
  if (!s) return { ok: false, reason: '没这个脚本' };
  const rows = await scanGameScripts();
  if (rows && buildStatus(rows)[s.id].running) return { ok: false, reason: '已经在运行了', already: true };
  try {
    const spec = launchSpec(s);
    const child = spawn(spec.cmd, spec.args, spec.opts);
    let err = '';
    child.stderr?.on('data', (d) => { err += String(d).slice(0, 300); });
    child.on('error', (e) => console.error('[game-script] 启动失败', s.id, String(e?.message ?? e)));
    child.unref?.();
    // 脚本自己会弹 UAC 提权，原进程马上退出；给它几秒起来再扫，避免状态显示还是「未运行」。
    setTimeout(refreshGameScripts, 2500);
    setTimeout(refreshGameScripts, 6000);
    return { ok: true, label: s.label, note: '脚本可能弹一次 UAC，确认后才会启动' };
  } catch (e) {
    return { ok: false, reason: String(e?.message ?? e) };
  }
});

ipcMain.handle('gameScript:stop', async (event, id) => {
  if (!fromAnyUi(event)) return { ok: false, reason: '不是本窗口' };
  const s = GAME_SCRIPTS.find((x) => x.id === id);
  if (!s) return { ok: false, reason: '没这个脚本' };
  const rows = await scanGameScripts();
  const pids = rows ? buildStatus(rows)[s.id].pids : [];
  if (!pids.length) return { ok: false, reason: '当前没在运行', already: true };
  let stopped = 0;
  let lastErr = '';
  for (const pid of pids) {
    // 提权跑 taskkill（不带 /F → WM_CLOSE，脚本能写回设置/还原窗口），会弹一次 UAC。
    // 异步等它，UAC 弹窗期间主进程照常响应，不会让整个桌面壳卡死。
    const err = await stopGameScriptPid(pid);
    if (err) lastErr = err;
    else stopped++;
  }
  setTimeout(refreshGameScripts, 1800);
  if (!stopped) return { ok: false, reason: `没停掉：${lastErr}` };
  return { ok: true, label: s.label, count: stopped, note: '已发送关闭请求（弹了 UAC 的话脚本会干净退出）' };
});

ipcMain.on('panel:open', (event, kind) => {
  if (!fromAnyUi(event) && panelKindOf(event) === null) return;
  showPanel(String(kind));
});

// 兼容通道：外部要求开信息卡并展开「其他」。日常右键已改成只开卡，不再走这里；
// 保留给自检/旧链路。信号要等卡片窗加载完再发，否则 onShowOther 还没注册会白发。
ipcMain.on('panel:open-other', (event) => {
  if (!fromAnyUi(event) && panelKindOf(event) === null) return;
  const w = showPanel('card');
  const send = () => { try { w.webContents.send('card:show-other'); } catch { /* 窗口没了 */ } };
  if (w.webContents.isLoading()) w.webContents.once('did-finish-load', send);
  else send();
});

ipcMain.on('panel:close', (event, kindArg) => {
  if (!fromAnyUi(event)) return;
  // 带 kind = 关指定面板（主窗右键开卡时用它先收聊天窗）；不带 = 发送方自己关。
  // 只认 PANEL_SIZES 里的名字，别让渲染端传任意字符串进来。
  const asked = typeof kindArg === 'string' ? kindArg : '';
  const kind = PANEL_SIZES[asked] ? asked : panelKindOf(event);
  if (!kind) return;
  savePanelPos(kind);
  panelWins.get(kind)?.hide();
});

// 「右键返回上一步」：独立面板窗（记忆/历史/账本/编辑器/星图等）右键时，
// 收掉当前面板并回到信息卡的「其他」浮层——这些面板大多从「其他」点进来。
// 关之前先存一次位置：面板是 hide 不是 close，close 事件不会触发。
ipcMain.on('panel:back', (event) => {
  if (!fromAnyUi(event) && panelKindOf(event) === null) return;
  const from = panelKindOf(event);
  if (from) {
    savePanelPos(from);
    panelWins.get(from)?.hide();
  }
  const card = showPanel('card');
  const send = () => { try { card.webContents.send('card:show-other'); } catch { /* 窗口没了 */ } };
  if (card.webContents.isLoading()) card.webContents.once('did-finish-load', send);
  else send();
});

// 面板/主窗拖边：8 个方向同一套锚点算法，和 lasso 选区共用 shell/ui/geometry.js。
// 以前只认 e/s/se，且 n/w 会把面板整块带走；现在对边钉住，并钳制在工作区内。
ipcMain.on('panel:resize-by', (event, { dir, dx, dy } = {}) => {
  const sender = event.sender;
  let target = null;
  if (win && !win.isDestroyed() && win.webContents === sender) target = win;
  if (!target) {
    for (const w of panelWins.values()) if (w && !w.isDestroyed() && w.webContents === sender) { target = w; break; }
  }
  if (!target) return;
  const b = target.getBounds();
  const wa = screen.getDisplayMatching(b).workArea;
  const isPanel = panelKindOf(event) !== null;
  const next = geometry.resizeRect(
    { x: b.x, y: b.y, w: b.width, h: b.height },
    dir, dx, dy,
    { minW: isPanel ? 220 : 260, minH: isPanel ? 160 : 220, bounds: wa }
  );
  target.setBounds({ x: next.x, y: next.y, width: next.w, height: next.h });
});

// 拖完立刻落盘：以前只有关窗才存，拖完直接退出会丢新尺寸。
ipcMain.on('panel:resize-end', (event) => {
  const kind = panelKindOf(event);
  if (kind) savePanelPos(kind);
});

ipcMain.on('panel:resize', (event, h) => {
  const kind = panelKindOf(event);
  if (!kind) return;
  // 卡片默认按内容长高；但用户自己拉过大小之后，就不再自动改它的高度
  if (kind === 'card' && Number(panelPos.get('card')?.h)) return;
  const w = panelWins.get(kind);
  const height = Math.max(200, Math.min(900, Math.round(Number(h) || 0)));
  if (!w || !height) return;
  const b = w.getBounds();
  w.setBounds({ x: b.x, y: b.y, width: b.width, height });
});

// 运行状态大脑只读 health.json：走既有 hub:status 通道，不新开 IPC、不复制数据源。
// render 端 file:// 不能 fetch 本地文件，所以在主进程按固定路径读（HUB_DATA_DIR 同中枢）。
function readHealthSnapshot() {
  try {
    const h = JSON.parse(readFileSync(path.join(dataDir, 'health.json'), 'utf8'));
    return { ts: h.ts, pid: h.pid, startedAt: h.startedAt, adapters: h.adapters ?? {}, state: h.state ?? {} };
  } catch { return null; }
}
ipcMain.handle('hub:status', (event) => {
  if (!fromAnyUi(event)) return { state: 'offline', detail: '' };
  return { state: hub.state, detail: hub.detail, startedAt: hub.startedAt, health: readHealthSnapshot() };
});

// 语音转文字：本地整段转写，纯计算，不进中枢动作状态机。
// 音频只从本壳窗口进来（不新开监听、不落盘到项目里），转完立刻把文本交回渲染层填入输入框。
let asrEngine = null;
function getAsrEngine() {
  if (asrEngine) return asrEngine;
  let cfg = {};
  try {
    cfg = JSON.parse(readFileSync(path.join(repoRoot, 'config', 'hub.json'), 'utf8')).asr ?? {};
  } catch { /* 配置坏了就用 makeAsr 的默认值 */ }
  asrEngine = makeAsr({ config: cfg });
  return asrEngine;
}
// 字幕窗专用常驻引擎：小模型只加载一次，队友说完一句约 1 秒出字。
// 对话输入框那次「转文字」仍走 getAsrEngine() 的一次性引擎，互不干扰。
let asrDaemon = null;
function getAsrDaemon() {
  if (asrDaemon) return asrDaemon;
  let cfg = {};
  try {
    cfg = JSON.parse(readFileSync(path.join(repoRoot, 'config', 'hub.json'), 'utf8')).asr ?? {};
  } catch { /* 配置坏了就用默认值 */ }
  asrDaemon = makeAsrDaemon({
    config: cfg,
    onReady: () => captionsAsrReady(),
    log: {
      info: (tag, msg) => console.log(`[${tag}] ${msg}`),
      warn: (tag, msg) => console.warn(`[${tag}] ${msg}`),
    },
  });
  return asrDaemon;
}

// 字幕窗专用真流式引擎：sherpa-onnx streaming zipformer，逐帧喂、partial 即时回。
// 和上面的整句常驻引擎并存：流式起不来时，字幕窗自动回退到 asr:transcribe。
let asrStreamDaemon = null;
function captionsStreamPartial(text) {
  try {
    if (captionsWin && !captionsWin.isDestroyed()) captionsWin.webContents.send('asr:partial', { text: String(text ?? '') });
  } catch { /* 窗口收尾中 */ }
}
function getAsrStreamDaemon() {
  if (asrStreamDaemon) return asrStreamDaemon;
  let cfg = {};
  try {
    cfg = JSON.parse(readFileSync(path.join(repoRoot, 'config', 'hub.json'), 'utf8')).asrStream ?? {};
  } catch { /* 配置坏了就用内置 venv / 模型 */ }
  asrStreamDaemon = makeAsrStreamDaemon({
    config: cfg,
    onPartial: captionsStreamPartial,
    log: {
      info: (tag, msg) => console.log(`[${tag}] ${msg}`),
      warn: (tag, msg) => console.warn(`[${tag}] ${msg}`),
    },
  });
  return asrStreamDaemon;
}
function isCaptionsSender(event) {
  return !!captionsWin && !captionsWin.isDestroyed() && event.sender === captionsWin.webContents;
}
ipcMain.handle('asr:stream-start', async (event) => {
  if (!isCaptionsSender(event)) return { ok: false, reason: '不是字幕窗' };
  try {
    await getAsrStreamDaemon().start();
    return { ok: true };
  } catch (err) {
    return { ok: false, reason: String(err?.message ?? err) };
  }
});
ipcMain.on('asr:stream-feed', (event, audio) => {
  if (!isCaptionsSender(event)) return;
  const raw = String(audio ?? '');
  if (!raw || raw.length > 2 * 1024 * 1024) return;   // 一帧约 11k 字符，挡住异常大包
  try { getAsrStreamDaemon().feed(raw); } catch { /* 进程还没就绪，字幕窗会回退整句 */ }
});
ipcMain.on('asr:stream-reset', (event) => {
  if (!isCaptionsSender(event)) return;
  try { getAsrStreamDaemon().reset(); } catch { /* 已退 */ }
});
// commit 也走 send + 事件回执：和 feed/reset 同频道，顺序确定，不会 reset 跑到 commit 前面。
ipcMain.on('asr:stream-commit', async (event, id) => {
  if (!isCaptionsSender(event)) return;
  const want = String(id ?? '');
  const reply = (payload) => {
    try {
      if (captionsWin && !captionsWin.isDestroyed()) captionsWin.webContents.send('asr:final', { id: want, ...payload });
    } catch { /* 窗口收尾中 */ }
  };
  try {
    const r = await getAsrStreamDaemon().commit();
    reply({ ok: true, text: String(r.text ?? '') });
  } catch (err) {
    reply({ ok: false, reason: String(err?.message ?? err) });
  }
});

// ── 系统声音 Loopback 采集（冒险岛这类走系统默认扬声器、不进 VM 的游戏）──────────
// 浏览器 getUserMedia 看不到 [Loopback] 端点，采集下沉到 Python；帧通过 IPC 转给字幕窗，
// 字幕窗的 VAD / partial / commit 链路和麦克风源完全一致，不用改识别逻辑。
let loopbackCapture = null;
function getLoopbackCapture() {
  if (loopbackCapture) return loopbackCapture;
  loopbackCapture = makeLoopbackCapture({
    config: {},
    log: {
      info: (tag, msg) => console.log(`[${tag}] ${msg}`),
      warn: (tag, msg) => console.warn(`[${tag}] ${msg}`),
    },
    onPCM: (audio) => {
      try {
        if (captionsWin && !captionsWin.isDestroyed()) captionsWin.webContents.send('caption:loopback-pcm', String(audio));
      } catch { /* 窗口收尾中 */ }
    },
    onStatus: (s) => {
      try {
        if (captionsWin && !captionsWin.isDestroyed()) captionsWin.webContents.send('caption:loopback-status', s);
      } catch { /* 窗口收尾中 */ }
    },
  });
  return loopbackCapture;
}
ipcMain.handle('caption:loopback-start', async (event) => {
  if (!isCaptionsSender(event)) return { ok: false, reason: '不是字幕窗' };
  try {
    const ok = await getLoopbackCapture().start();
    return ok ? { ok: true } : { ok: false, reason: getLoopbackCapture().stats().error || 'Loopback 没起来（检查 Realtek 独占是否已关）' };
  } catch (err) {
    return { ok: false, reason: String(err?.message ?? err) };
  }
});
ipcMain.on('caption:loopback-stop', (event) => {
  if (!isCaptionsSender(event)) return;
  try { loopbackCapture?.stop(); } catch { /* 已退 */ }
});

ipcMain.handle('asr:transcribe', async (event, req) => {
  // 主窗/面板 + 游戏语音字幕窗都允许：字幕窗是本机的 VAD 断句喂进来的，同机同用户。
  const fromCaptions = !!captionsWin && !captionsWin.isDestroyed() && event.sender === captionsWin.webContents;
  if (!fromAnyUi(event) && !fromCaptions) return { ok: false, reason: '不是本窗口' };
  const raw = String(req?.audio ?? '');
  if (!raw) return { ok: false, reason: '没有音频' };
  if (raw.length > 40 * 1024 * 1024) return { ok: false, reason: '音频太大（>30MB）' };
  const ext = String(req?.ext ?? 'wav');
  // 字幕优先常驻；常驻起不来（缺 venv / 模型）就自动退回一次性引擎，绝不静默吞字。
  if (fromCaptions) {
    try {
      const r = await getAsrDaemon().transcribeBase64(raw, { ext });
      return { ok: true, text: String(r.text ?? ''), ms: r.ms, language: r.language, daemon: true };
    } catch (err) {
      console.warn('[asr] 常驻转写失败，回退一次性引擎：', err?.message ?? err);
      try { asrDaemon?.close(); } catch { /* 已退 */ }
      asrDaemon = null;   // 下次重新拉起，别一直用坏掉的进程
    }
  }
  try {
    const r = await getAsrEngine().transcribeBase64(raw, { ext });
    return { ok: true, text: String(r.text ?? ''), ms: r.ms, language: r.language };
  } catch (err) {
    console.error('[asr] 转写失败', err?.message ?? err);
    return { ok: false, reason: String(err?.message ?? err) };
  }
});

// 动作：壳只发请求，执行与确认状态都由中枢的状态机回推（§2.5.5）
ipcMain.handle('hub:action', (event, req) => {
  if (!fromAnyUi(event)) return { ok: false, reason: '不是本窗口' };
  if (!hub.ws || hub.ws.readyState !== 1) return { ok: false, reason: '中枢没连上' };
  const { id, payload, correlationId } = req ?? {};
  if (!id || !correlationId) return { ok: false, reason: '缺 id 或 correlationId' };
  actionOwner.set(correlationId, event.sender.id);
  // 别处发的聊天，其余窗口也要看见「我：…」，不然面板里只有她的话
  if (id === 'chat') {
    pushSentLine(payload?.text);
    pushQuickHistory();
    // 2026-12-04：面板/主窗「选中历史→发送」也走同一判定。问句强制新生成，
    // 非问句命中缓存就播旧音频、不惊动大脑；回执 cached:true 让发起窗别挂「正在想」。
    if (reuseIfCached(payload?.text)) {
      sendOthers(event.sender, 'chat:me', { cid: correlationId, text: String(payload?.text ?? ''), cached: true });
      return { ok: true, cached: true };
    }
    sendOthers(event.sender, 'chat:me', { cid: correlationId, text: String(payload?.text ?? '') });
  }
  // 代说（用户主动念的话）进历史；她回复后自动 TTS 念出的那份带 fromReply，
  // 是她的回答不是用户发的话，不计入 ↑↓ 历史，免得翻历史翻出一堆她的回答。
  if (id === 'tts.speak' && !payload?.fromReply) { pushSentLine(payload?.text); pushQuickHistory(); }
  hub.ws.send(JSON.stringify({ t: 'action', id, payload: payload ?? {}, correlationId }));
  return { ok: true };
});

// 已发历史（↑↓ 翻页用）：文字和语音两份并行数组，下标一一对应。
ipcMain.handle('sent:history', () => voiceHistory.history().slice(-SENT_HISTORY_MAX));
ipcMain.handle('sent:voices', () => voiceHistory.snapshot(SENT_HISTORY_MAX).voices);

ipcMain.handle('hub:control', async (event, req) => {
  if (!fromAnyUi(event)) return { ok: false, reason: '不是本窗口' };
  const { t, correlationId, ...params } = req ?? {};
  // 谁发起的动作，谁才能确认/取消（防止面板之间互抢）
  // 没登记过的 cid 一律拒：以前的 `owner !== undefined` 是 fail-open，任何窗口都能确认「别人发起的、从事件流里看见的」cid。
  if (['confirm', 'cancel'].includes(t) && correlationId) {
    const owner = actionOwner.get(correlationId);
    // 2026-11-25：中枢发起的动作没有发起窗口，确认条只在卡片窗/主窗出现 ——
    // 这两个窗可以点，其它面板照旧不许替它点；壳自己发的动作仍只认发起窗口。
    const hubOwned = hubOriginCids.has(correlationId)
      && (fromOurWindow(event) || panelKindOf(event) === 'card');
    if (owner !== event.sender.id && !hubOwned) {
      return { ok: false, reason: '只能由发起该动作的窗口确认' };
    }
  }
  if (!hub.ws || hub.ws.readyState !== 1) return { ok: false, reason: '中枢没连上' };
  // V2 #5：ledger:read 是只读的「账本」查询（目标/授权/待确认推断/浏览器态），不要 correlationId。
  // 白名单仍是白名单：壳不能借这个口发任意控制消息。
  const OK_CONTROL = new Set(['memory:list', 'fetchChatHistory', 'ledger:read', 'confirm', 'cancel', 'voiceEnd', 'filter:reload']);
  if (!OK_CONTROL.has(t)) return { ok: false, reason: '参数不对' };
  if (!['memory:list', 'fetchChatHistory', 'ledger:read', 'voiceEnd', 'filter:reload'].includes(t) && !correlationId) return { ok: false, reason: '参数不对' };

  // §13.6：每个控制消息带 rid，等 ack（5s 没 ack = 中枢没响应）
  const rid = randomBytes(9).toString('base64url');
  const frame = JSON.stringify({ t, rid, ...(correlationId ? { correlationId } : {}), ...params });
  // §2.2-2「重连后按原 rid 恢复重发」：先记在案，重连时补发；收不到 ack 的超时就丢掉
  pendingCtl.add(rid, frame, t);
  const ackP = acks.wait(rid);
  hub.ws.send(frame);
  const ack = await ackP;
  // 只有真收到 ack 才出队；超时（5 秒返回 null）就留着，等重连补发（迟到 ack 由消息分发清掉）
  if (ack) pendingCtl.done(rid);
  if (!ack) {
    // 断线导致的失败不是「5 秒没确认」，别报错因
    const lost = hub.state !== 'online';
    pushStatus(lost ? '中枢断开，消息未送达' : '中枢无响应（5 秒没确认）');
    if (!lost) win?.webContents.send('hub:no-ack');
    console.warn('[hub] 控制消息没收到 ack：', t);
  }
  return { ok: true, acked: !!ack, rid };
});

// 便笺：中枢自有状态，壳只发 op，结果从 t:'memos' 回来（§13.5）
ipcMain.handle('hub:memo', (event, req) => {
  if (!fromAnyUi(event)) return { ok: false, reason: '不是本窗口' };
  if (!hub.ws || hub.ws.readyState !== 1) return { ok: false, reason: '中枢没连上' };
  const { op, ...args } = req ?? {};
  if (!['add', 'toggle', 'update', 'remove'].includes(op)) return { ok: false, reason: `未知操作 ${op}` };
  hub.ws.send(JSON.stringify({ t: `memo:${op}`, ...args }));
  return { ok: true };
});

// —— 菜单布局（用户自己摆的，属于界面偏好 → 存壳本地 userData，§13.5）——
function menuLayoutFile() {
  return path.join(app.getPath('userData'), 'menu-layout.json');
}

async function readMenuLayout() {
  try {
    const raw = JSON.parse(await fs.readFile(menuLayoutFile(), 'utf8'));
    return Array.isArray(raw?.containers) ? raw : null;
  } catch { return null; }
}

ipcMain.handle('layout:get-menu', async (event) => {
  if (!fromAnyUi(event)) return null;
  return readMenuLayout();
});

ipcMain.handle('layout:save-menu', async (event, payload) => {
  if (!fromAnyUi(event)) return { ok: false, reason: '不是本窗口' };
  const containers = Array.isArray(payload?.containers) ? payload.containers : null;
  if (!containers) return { ok: false, reason: '缺 containers' };
  try {
    const file = menuLayoutFile();
    const tmp = `${file}.tmp`;
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(tmp, JSON.stringify({ v: 1, containers }, null, 2), 'utf8');
    await fs.rename(tmp, file);
    sendBoth('menu:layout-changed');   // 让所有窗重读布局
    return { ok: true };
  } catch (err) {
    return { ok: false, reason: String(err?.message ?? err) };
  }
});

ipcMain.handle('layout:reset-menu', async (event) => {
  if (!fromAnyUi(event)) return { ok: false, reason: '不是本窗口' };
  try { await fs.rm(menuLayoutFile(), { force: true }); return { ok: true }; }
  catch (err) { return { ok: false, reason: String(err?.message ?? err) }; }
});

// —— 中枢：先复用、没有再拉起 ——
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function readRuntime() {
  try { return JSON.parse(await fs.readFile(runtimeFile, 'utf8')); } catch { return null; }
}

function pidAlive(pid) {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

// 2026-11-21（异源复核 #5）：pid 活着 ≠ 中枢活着 —— PID 会被复用，runtime.json 可能是崩溃残留。
// 复用之前先探端口：没人监听就当残留清掉，自己拉一个。
function portListening(port, timeoutMs = 800) {
  return new Promise((resolve) => {
    const s = net.connect({ host: '127.0.0.1', port: Number(port) });
    let done = false;
    const fin = (v) => { if (done) return; done = true; s.destroy(); resolve(v); };
    s.once('connect', () => fin(true));
    s.once('error', () => fin(false));
    setTimeout(() => fin(false), timeoutMs);
  });
}

async function dropRuntime() {
  try { await fs.unlink(runtimeFile); } catch { /* 本来就没有 */ }
}

// 只删「我们刚读到的那一份」：中枢重启会自己重写 runtime.json，
// 万一这中间它换过 token/端口，删掉的就是活着的那个中枢的钥匙。
async function dropRuntimeIfStale(rt) {
  if (!rt) { await dropRuntime(); return; }
  const cur = await readRuntime();
  if (cur && (cur.token !== rt.token || Number(cur.port) !== Number(rt.port))) return;
  await dropRuntime();
}

async function ensureHub() {
  const rt = await readRuntime();
  if (rt?.port && rt?.pid && pidAlive(rt.pid)) {
    if (await portListening(rt.port)) {
      pushStatus(`复用已在跑的中枢 pid=${rt.pid}`);
      hub.lastRuntime = rt;
      return rt;
    }
    pushStatus(`runtime.json 是残留（pid=${rt.pid}、端口 ${rt.port} 没人听），清掉重拉`);
    await dropRuntimeIfStale(rt);
  }
  // 没有就自己拉一个（§2.8 主路径：token 走环境变量）
  const token = randomBytes(24).toString('base64url');
  const port = process.env.HUB_PORT || '8790';
  try {
    hub.child = spawn('node', ['hub/index.js'], {
      cwd: repoRoot,
      // 不要继承壳自己的 DESK_* 环境：那些是给壳自检用的，中枢不该看见
      env: {
        ...process.env,
        HUB_TOKEN: token,
        HUB_PORT: port,
        ELECTRON_RUN_AS_NODE: '',
      },
      stdio: 'ignore',
      windowsHide: true,
    });
    hub.child.on('exit', (code) => {
      hub.child = null;
      if (hub.stopping) return;
      pushStatus(`中枢退出 code=${code}`);
      // 我们自己点的「重启中枢」不算崩溃
      if (hub.manualRestart) { hub.manualRestart = false; scheduleReconnect(); return; }
      // 非预期退出才记崩溃；熔断后不再自动重启（10 分钟 5 次）
      if (noteCrash()) return;
      scheduleReconnect();
    });
  } catch (err) {
    pushStatus(`拉不起中枢：${err?.message ?? err}`);
    throw err;
  }

  for (let i = 0; i < 100; i++) {
    await sleep(100);
    const r = await readRuntime();
    if (r?.port && r?.token) { hub.lastRuntime = r; return r; }
  }
  throw new Error('中枢 10 秒内没写出 runtime.json');
}

// —— WS：主进程持有（§2.8），两个窗口只收数据 ——
function connect(runtime) {
  if (hub.stopping) return;
  hub.state = 'connecting';
  pushStatus(`连 ws://127.0.0.1:${runtime.port}`);

  const ws = new WebSocket(`ws://127.0.0.1:${runtime.port}`, {
    headers: { 'x-hub-token': runtime.token },
  });
  hub.ws = ws;

  ws.on('open', () => {
    hub.retry = 0;
    // 不在这里清零：60 秒阈值会把「活 61 秒再崩」的循环擦掉。
    // 崩溃计数交给 crash-fuse 自己的 10 分钟滚动窗口（超窗自动过期）。
    // 重连后先把还没被 ack 的控制消息按原 rid 补发（中枢按 rid 幂等，§2.2-2）
    for (const frame of pendingCtl.drain()) {
      try { ws.send(frame); } catch { /* 连接又断了，下次再来 */ }
    }
    ws.send(JSON.stringify({ t: 'hello', want: 'snapshot', seqMap: hub.seqMap }));
    // 快照可能早于 TTS 等慢适配器注册，连接后主动再拉一次菜单
    for (const delay of [1000, 2500, 4000, 7000]) { setTimeout(() => { try { ws.send(JSON.stringify({ t: 'menu:refresh' })); } catch { /* 忽略 */ } }, delay); }
  });

  ws.on('message', (raw) => {
    let msg;
    try { msg = JSON.parse(raw.toString()); } catch { return; }

    pendingCtl.done(msg.rid);   // 迟到的 ack 也要把补发队列清掉
    if (acks.onAck(msg)) return;
    if (acksBye.onAck(msg)) { pendingCtl.done(msg.rid); return; }
    if (process.env.DESK_LOG_EVENTS === '1') console.log('[hub] <-', msg.t ?? msg.type, msg.payload?.id ?? '');
    if (msg.t === 'memory') {
      sendBoth('hub:memory', msg.items ?? []);
      return;
    }
    if (msg.t === 'ledger') {
      // V2 #5：目标/授权/推断/浏览器只读态。只读查询的回应，按 rid 回来。
      sendBoth('hub:ledger', msg.view ?? null);
      return;
    }
    if (msg.t === 'chatHistory') {
      sendBoth('hub:chat-history', msg.entries ?? []);
      return;
    }
    if (msg.t === 'snapshot') {
      // §2.5.1：世代变了 → 清 seqMap
      if (hub.startedAt && msg.startedAt !== hub.startedAt) hub.seqMap = {};
      hub.startedAt = msg.startedAt;
      // §2.5.2 步骤 3：以快照里的每源 lastSeq 为基线
      hub.seqMap = { ...(msg.lastSeq ?? {}) };
      hub.state = 'online';
      pushStatus(`快照：${msg.adapters?.length ?? 0} 个适配器`);
      sendBoth('hub:snapshot', msg);
      try {
        const sessions = Object.values(msg.state ?? {}).flatMap((s) => (s.session ?? []).map((r) => r.value));
        mediaSessions.clear();
        for (const s of sessions) if (s?.id) mediaSessions.set(String(s.id), s);
        pushMedia();
      } catch { /* 快照形状变了也不影响壳 */ }
      console.log('[snapshot] menuItems=', (msg.menuItems ?? []).length, 'petals=', (msg.menuMeta?.petals ?? []).length);
      console.log('[snapshot] petalsIds=', (msg.menuMeta?.petals ?? []).map(p => p.id + ':' + (p.accepts ?? []).join('+')).join(' | '));
      console.log('[snapshot] itemPetals=', [...new Set((msg.menuItems ?? []).map(i => i.petal))].join(','));
      console.log('[snapshot] petalsJson=', JSON.stringify(msg.menuMeta?.petals ?? []));
      { const c = {}; for (const it of (msg.menuItems ?? [])) c[it.petal] = (c[it.petal] ?? 0) + 1; console.log('[snapshot] counts=', JSON.stringify(c)); }
      return;
    }

    if (msg.t === 'error') { console.warn('[hub] error', msg); return; }

    if (msg.t === 'menu') {
      sendBoth('hub:menu', msg.menu, msg.menuMeta, msg.menuItems);
      return;
    }
    if (msg.t === 'memos') {
      sendBoth('hub:memos', msg.items ?? []);
      return;
    }
    if (msg.t === 'tts.stop') {
      // 打断：他开口了，正在念的先停（控制消息，不走五类事件）
      sendBoth('hub:tts-stop');
      clearTimeout(applyShellDirective._mouthTimer);
      live2dBroadcast('live2d:speak', false);
      captionsBroadcast(false);
      dialogueBroadcast('dialogue:tts-stop', true);
      return;
    }

    if (msg.type) {
      // 事件：按 seq 对账（§2.5.2）；seq === null 的是投递件，不参与（§2.5.1 补）
      if (typeof msg.seq === 'number') {
        const prev = hub.seqMap[msg.source] ?? 0;
        if (msg.seq <= prev) return;
        if (msg.seq > prev + 1) console.warn(`[hub] ${msg.source} 缺口 ${prev} → ${msg.seq}`);
        hub.seqMap[msg.source] = msg.seq;
      }
      hub.state = 'online';
      // 动作到终态就把「谁发起的」这条记录清掉（原来只 set 不 delete，长跑会一直涨）
      if (msg.type === 'action' && msg.correlationId) {
        const st = msg.payload?.state;
        // 2026-11-27 19:40 决定：code_run 改回打字确认，不弹 UI 确认条。
        // 原因：壳确认条走 gateway.confirm(by='shell')，执行结果只广播 action{done}，
        // 不回灌进对话 → 用户点完确认她答「没收到回执」（A5 真机实测，stdout 其实已落盘 5050）。
        // 打字确认走 brain adapter 的 isConfirmReply → confirmTool，拿 result.replay 原样回灌，
        // 四要素完整。确认条只留给 origin='hub' 的中枢自发起动作（如预测提议落地）。
        const needsUiConfirm = st === 'confirming' && msg.payload?.origin === 'hub';
        if (needsUiConfirm) {
          // 确认条在卡片窗里（主窗的 #card 被 CSS 关掉了）：没有就把卡片窗叫出来
          hubOriginCids.add(msg.correlationId);
          pendingHubConfirm = {
            cid: msg.correlationId,
            label: String(msg.payload?.label ?? '一个动作'),
            confirmDetail: msg.payload?.confirmDetail ?? null,
          };
          showPanel('card');
          pushConfirmAsk(panelWins.get('card'));
        }
        if (['done', 'failed', 'cancelled', 'unknown'].includes(st)) {
          actionOwner.delete(msg.correlationId);
          hubOriginCids.delete(msg.correlationId);
          if (pendingHubConfirm?.cid === msg.correlationId) pendingHubConfirm = null;
        }
      }
      sendBoth('hub:event', msg);

      // 2026-12-04：带 playAudio 的 notice 记进语音回放历史（↑↓ 翻到就重播）
      captureVoiceNotice(msg);
      // 2026-11-21：notice 里带的「让壳去做」指令
      applyShellDirective(msg);
      if (msg.type === 'session' && msg.payload) {
        const p = msg.payload;
        if (p.gone) mediaSessions.delete(String(p.id));
        else if (p.id) mediaSessions.set(String(p.id), p);
        pushMedia();
      }
    }
  });

  ws.on('close', (code) => {
    hub.ws = null;
    // 1008/4001 = 策略拒绝（单壳）。旧壳崩了/挂起时中枢那条连接要等心跳才判死（~30s），
    // 这期间新壳会撞上 1008 —— 以前直接 return、永不重连，只能重启应用（2026-11-21 异源复核 #4）。
    // 现在照样退避重试：旧连接自然消失后，这一轮就能接上。
    if (code === 1008 || code === 4001) {
      hub.state = 'offline';
      pushStatus(`被中枢拒了（${code}）—— 已经有别的壳在跑，稍后重试`);
      clearTimeout(hub.retryTimer);
      hub.retryTimer = setTimeout(() => {
        if (hub.stopping) return;
        ensureHub().then((rt) => connect(rt)).catch(() => scheduleReconnect());
      }, 10_000);
      return;
    }
    hub.state = 'offline';
    // 4003 = 旧版中枢的「token 不对」；新版走 HTTP 401（见下面的 unexpected-response）。
    // 两种都说明手里这份 runtime.json 配不上活着的中枢 —— 清掉再重来。
    if (code === 4003) {
      pushStatus('中枢说 token 不对（4003），清掉 runtime.json 重来');
      dropRuntimeIfStale(runtime).finally(() => scheduleReconnect());
      return;
    }
    // 断线时把还在等 ack 的控制消息立刻解除（不然每条都白等满 5 秒）
    acks.rejectAll('连接断开');
    acksBye.rejectAll('连接断开');   // 退出握手也不用白等满 3s
    pushStatus(`断开 code=${code}`);
    scheduleReconnect();
  });

  // 2026-11-21（异源复核 #5/#7）：token 现在在 HTTP 升级前就验，错 token 拿不到 101，
  // 客户端在 'unexpected-response' 里看到 401/403 —— 这说明手里这份 runtime.json 不是
  // 活着那个中枢写的（PID 被复用、或崩溃残留）。清掉它，下一轮按「没有中枢」重新拉。
  ws.on('unexpected-response', (req, res) => {
    try { res.resume(); } catch { /* 丢掉响应体 */ }
    hub.ws = null;
    hub.state = 'offline';
    pushStatus(`中枢拒绝握手：HTTP ${res.statusCode}`);
    if (res.statusCode === 401 || res.statusCode === 403) {
      dropRuntimeIfStale(runtime).finally(() => scheduleReconnect());
      return;
    }
    scheduleReconnect();
  });

  ws.on('error', (err) => {
    pushStatus(`ws 出错：${err?.message ?? err}`);
  });
}

const crashFuse = makeCrashFuse({ limit: 5, windowMs: 10 * 60 * 1000 });   // 熔断（纯函数，与 test/fuse.test.mjs 同源）
function noteCrash() {
  if (crashFuse.note()) {
    hub.stopping = true;
    pushStatus('中枢反复崩溃（10 分钟内 5 次），已停止自动重启');
    return true;
  }
  return false;
}

function scheduleReconnect() {
  if (hub.stopping) return;
  clearTimeout(hub.retryTimer);
  const base = [1000, 2000, 4000, 8000, 16000, 30000][Math.min(hub.retry, 5)];
  const jitter = base * (0.8 + Math.random() * 0.4); // ±20%，§2.5.7
  hub.retry += 1;
  hub.retryTimer = setTimeout(() => {
    if (hub.stopping) return;
    ensureHub()
      .then((rt) => connect(rt))
      .catch(() => scheduleReconnect());
  }, jitter);
}

async function startHubLink() {
  try {
    const rt = await ensureHub();
    connect(rt);
  } catch (err) {
    hub.state = 'offline';
    pushStatus(String(err?.message ?? err));
    scheduleReconnect();
  }
}

// —— 生命周期 ——
// 睡眠唤醒：屏幕尺寸/DPI 可能变、WS 可能已死 → 重新贴右下角、重建连接、恢复置顶
powerMonitor.on('resume', async () => {
  try {
    if (!win || win.isDestroyed()) return;
    // 2026-11-27 修：唤醒时只重新定位，别动形态、别落盘覆盖。
    // 原来这里强制 layoutMode='collapsed' + saveShellStateNow()，
    // 导致「关之前是聊天气泡/卡片，睡一觉唤醒就被冲成 collapsed」，
    // 重启后自然回不到用户保存的形态——这就是重启丢状态的真凶。
    // 位置仍要重新贴（屏幕尺寸/DPI 可能变），但形态是用户偏好，必须保留。
    cardContentH = 300;
    // 2026-12-01：吸附态唤醒后要留在原边，别被拽回右下角（那也是「重启/唤醒位置不对」的来源）
    if (dockState) placeDockCenter(dockState.side, dockState.phase);
    else placeBottomRight(win);
    win.setAlwaysOnTop(true, 'screen-saver');
    win.setIgnoreMouseEvents(false);   // 唤醒后先恢复可交互，让壳重新判断穿透
    try { win.webContents.send('layout', layoutMode); } catch { /* 忽略 */ }
    saveDotPos();
    console.log('[power] resume：已重新定位（吸附态=', dockState?.side ?? '无', '）、取消穿透（形态保持', layoutMode, '）');
    if (!hub.ws || hub.ws.readyState !== 1) {
      console.log('[power] resume：中枢连接不在，重新连');
      startHubLink().catch(() => {});
    }
  } catch (err) {
    console.log('[power] resume 处理失败：' + (err?.message ?? err));
  }
});

app.whenReady().then(async () => {
  loadScaleState();   // 必须在 createWindow 前：页面启动就会来读权威缩放值
  createWindow();
  await loadPanelPos();
  createPanelWindow('card');
  createPanelWindow('chat');
  if (process.env.PANEL_TEST === '1') setTimeout(() => { const w = showPanel('card'); console.log('[panel-test] shown', !!w, w && w.getBounds()); }, 2500);
  globalShortcut.register('Control+Shift+Q', () => app.quit());
  wireSelectionShortcut();
  // 语音输入：按一下开始录，说完自动停（VAD）；他开口时先停朗读
  // 语音输入默认关：config.voice.enabled=true 才注册快捷键（2026-11-15 他嗓子不舒服，先停）
  const voiceOn = (() => {
    try { return JSON.parse(readFileSync(path.join(repoRoot, 'config', 'hub.json'), 'utf8')).voice?.enabled === true; }
    catch { return false; }
  })();
  if (voiceOn) {
    // F3 按住直接停播（2026-11-26 最终定）。globalShortcut 只有 keydown、拿不到 keyup，
    // 所以用常驻 PowerShell 轮询 GetAsyncKeyState(VK_F3)（f3-reader.js）：
    // 按下 → 发 hub:voice-start，UI 直接停当前语音、清空队列；松开不做事。
    // 不做断点/续播——想回看内容用面板上下翻历史。
    startF3Reader();
  }

  // 全屏游戏里窗口收不到鼠标事件：把圆标搬到鼠标处、强制可点 10 秒
  globalShortcut.register('CommandOrControl+Alt+L', () => {
    try {
      if (!win || win.isDestroyed()) return;
      const p = screen.getCursorScreenPoint();
      const d = layoutDims();
      win.setBounds({ x: Math.round(p.x - d.dot[0]), y: Math.round(p.y - d.dot[1]), width: d.w, height: d.h });
      win.setAlwaysOnTop(true, 'screen-saver');
      win.moveTop();
      win.setIgnoreMouseEvents(false);
      win.webContents.send('debug', 'force-interactive');
      console.log('[hotkey] 圆标已贴到鼠标处，10s 内强制可点');
    } catch (err) {
      console.log('[hotkey] 失败：' + (err?.message ?? err));
    }
  });
  startHubLink();
  startGameScriptPolling();   // 其他面板的两个游戏辅助脚本：开机扫一次 + 每 5s 复查
  debugShot(); // 只在 DESK_SHOT 有值时才动，正式跑没事
});

// —— 自检：把窗口截一张图存到 DESK_SHOT（我看不到屏幕时用）——
async function debugShot() {
  if (process.env.DESK_TEST_RESTART === '1') {
    await sleep(4000);
    restartHub();            // 走和菜单「重启中枢」同一条路
    await sleep(7000);
    console.log('[restarttest] state=', hub.state, 'stopping=', hub.stopping);
  }
  if (process.env.DESK_TEST_CRASH_LOOP === '1') {
    // 自检：真的把中枢杀掉 5 次，走 exit 回调那条路，看熔断会不会生效
    await sleep(3000);
    for (let i = 1; i <= 5; i++) {
      // 等中枢真的起来再杀，否则 kill 打在空气上，崩溃次数累不够
      for (let w = 0; w < 40 && !(hub.child && hub.ws && hub.ws.readyState === 1); w++) await sleep(250);
      hub.retry = 0;
      const alive = !!hub.child;
      try { hub.child?.kill(); } catch { /* 已退 */ }
      await sleep(1500);
      console.log(`[crashtest] 第 ${i} 次杀中枢 (alive=${alive}) → stopping=${hub.stopping}`);
      if (hub.stopping) break;
    }
    console.log('[crashtest] final stopping =', hub.stopping);
  }
  if (process.env.DESK_TEST_FUSE === '1') {
    // 自检：连续记 5 次崩溃，看熔断是否真的把自动重启停掉
    await sleep(2000);
    for (let i = 1; i <= 5; i++) {
      const tripped = noteCrash();
      console.log(`[fusetest] 第 ${i} 次 noteCrash → tripped=${tripped} stopping=${hub.stopping}`);
      if (tripped) break;
    }
  }
  if (process.env.DESK_TEST_ACKPROBE === '1') {
    // 自检：故意让中枢不回 ack，看壳会不会报「中枢无响应」
    await sleep(3000);
    try {
      const r = await win.webContents.executeJavaScript('window.desk.sendControl("memory:list")');
      console.log('[ackprobe] result=', JSON.stringify(r));
      await sleep(400);
      const toast = await win.webContents.executeJavaScript('(document.getElementById("toast")||{}).textContent || ""');
      console.log('[ackprobe] 界面提示 =', JSON.stringify(toast));
    } catch (e) { console.log('[ackprobe] 调用失败', e?.message ?? e); }
    await sleep(2500);
  }
  if (process.env.DESK_TEST_LIVE2D === '1') {
    // 自检：开 Live2D 悬浮窗，等 Pixi+Cubism 加载完，读舞台状态并截图
    await sleep(1200);
    const w = await createLive2DWindow();
    await sleep(Number(process.env.DESK_TEST_LIVE2D_DELAY || 6000));
    try {
      const state = await w.webContents.executeJavaScript(`(function(){
        var c=document.querySelector('#stage canvas');
        return JSON.stringify({
          canvas: !!c,
          w: c ? c.width : 0,
          h: c ? c.height : 0,
          pixi: typeof PIXI !== 'undefined',
          live2d: typeof PIXI !== 'undefined' && !!PIXI.live2d,
          tip: (document.getElementById('tip')||{}).textContent
        });
      })()`);
      console.log('[live2d-test] 状态', state);
      if (process.env.DESK_SHOT) {
        const shot = await w.webContents.capturePage();
        await fs.writeFile(process.env.DESK_SHOT, shot.toPNG());
        console.log('[live2d-test] 已截图', process.env.DESK_SHOT);
      }
    } catch (e) { console.log('[live2d-test] 读状态失败', e?.message ?? e); }
    app.quit();
    return;
  }
  if (process.env.DESK_TEST_DOTSCALE) {
    // 自检：把图标缩放到指定比例，再模拟右键开盘，看图标/缩放会不会被重置
    await sleep(2200);
    try { await win.webContents.executeJavaScript(`window.setDotScale && window.setDotScale(${Number(process.env.DESK_TEST_DOTSCALE)})`); } catch { /* 忽略 */ }
    await sleep(600);
    if (process.env.DESK_TEST_NO_RING !== '1') {
      try {
        await win.webContents.executeJavaScript('(function(){ window.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 90, clientY: 90, button: 2 })); return "sent"; })()');
      } catch (e) { console.log('[dotscale] 右键模拟失败', e?.message ?? e); }
    }
    await sleep(1200);
    try {
      const state = await win.webContents.executeJavaScript('(function(){ return JSON.stringify({ dotimg: document.body.classList.contains("has-dotimg"), scaleVar: getComputedStyle(document.documentElement).getPropertyValue("--dot-scale"), stored: localStorage.getItem("dotScale"), bodyClass: document.body.className }); })()');
      console.log('[dotscale] 状态', state, 'bounds=', JSON.stringify(win.getBounds()));
      // 就地把这一帧存下来（盘开着的时候），别等后面那套
      if (process.env.DESK_SHOT) {
        const shot = await win.webContents.capturePage();
        await fs.writeFile(process.env.DESK_SHOT, shot.toPNG());
        console.log('[dotscale] 已截图', process.env.DESK_SHOT);
      }
      app.quit();
      return;
    } catch (e) { console.log('[dotscale] 读状态失败', e?.message ?? e); }
  }
  if (process.env.DESK_TEST_DOCK === '1') {
    // 自检：四边吸附 → 胶囊 → 点击滑出 → 离开收回。直接调主进程函数验几何，
    // 再走一遍渲染端 drag-end IPC（真实链路），最后截图。
    await sleep(2000);
    const sides = ['left', 'right', 'top', 'bottom'];
    for (const side of sides) {
      dockTo(side);
      await sleep(180);
      const half = dotCenterScreen();
      const wa = workAreaOf(win);
      const onEdge = side === 'left' ? half.x - wa.x
        : side === 'right' ? wa.x + wa.width - half.x
        : side === 'top' ? half.y - wa.y : wa.y + wa.height - half.y;
      console.log('[dock-test]', side, '收纳(胶囊)态圆心离边=', onEdge.toFixed(1), 'phase=', dockState?.phase, 'bounds=', JSON.stringify(win.getBounds()));
      // 胶囊外观截图：left=竖胶囊、top=横胶囊，各拍一张验 CSS 方向
      if (process.env.DESK_SHOT_PILL && (side === 'left' || side === 'top')) {
        const shot = await win.webContents.capturePage();
        const p = process.env.DESK_SHOT_PILL.replace(/\.png$/i, '') + `-${side}.png`;
        await fs.writeFile(p, shot.toPNG());
        console.log('[dock-test] 已截图胶囊', side, '=>', p);
      }
      expandDock();
      await sleep(160);   // glide 5 帧 ×18ms
      const full = dotCenterScreen();
      const fullIn = side === 'left' ? full.x - wa.x
        : side === 'right' ? wa.x + wa.width - full.x
        : side === 'top' ? full.y - wa.y : wa.y + wa.height - full.y;
      console.log('[dock-test]', side, '滑出态圆心离边=', fullIn.toFixed(1), 'phase=', dockState?.phase);
      collapseDock();
      await sleep(220);
    }
    // 真实链路：把圆标拖到左边缘附近，发 drag-end，看是否吸附
    undock();
    const wa = workAreaOf(win);
    const L = layoutDims();
    win.setBounds({ x: Math.round(wa.x + 30 - L.dot[0]), y: Math.round(wa.y + 400 - L.dot[1]), width: L.w, height: L.h });
    await sleep(120);
    try { await win.webContents.executeJavaScript('window.desk.dragEnd()'); } catch { /* 忽略 */ }
    await sleep(300);
    console.log('[dock-test] 真实 drag-end 后 side=', dockState?.side, 'phase=', dockState?.phase, 'center=', JSON.stringify(dotCenterScreen()));
    // 贴边态开盘：中心必须被夹回安全区，否则 700 的盘有一半在屏外
    setLayout('ring');
    await sleep(160);
    const rc = dotCenterScreen();
    const rb = win.getBounds();
    console.log('[dock-test] 开盘后 center=', JSON.stringify(rc), 'bounds=', JSON.stringify(rb), 'dockState=', JSON.stringify(dockState), 'mode=', layoutMode);
    if (process.env.DESK_SHOT) {
      const shot = await win.webContents.capturePage();
      await fs.writeFile(process.env.DESK_SHOT, shot.toPNG());
      console.log('[dock-test] 已截图', process.env.DESK_SHOT);
    }
    app.quit();
    return;
  }
  if (process.env.DESK_TEST_HOVER === '1') {
    // 自检：悬停胶囊 → 自动滑出 → 停留不弹回 → 移开收回。注入光标点走真实 hitPoll 链路。
    await sleep(2000);
    dockTo('left');
    await sleep(220);
    const wa = workAreaOf(win);
    const c = dotCenterScreen();
    const L = layoutDims();
    const dotC = { x: L.dot[0], y: L.dot[1] };
    // 窗口内圆标中心 = dotC；换算成屏幕坐标作为「悬停在胶囊上」的光标点
    const b = win.getBounds();
    hoverPointOverride = { x: b.x + dotC.x, y: b.y + dotC.y };
    await sleep(300);   // hitPoll 60ms ×5
    console.log('[hover-test] 悬停胶囊后 phase=', dockState?.phase, 'center=', JSON.stringify(dotCenterScreen()));
    await sleep(1000);  // 停在原地 1.3s：越过宽限期也不应弹回（靠迟滞带，不靠宽限期）
    console.log('[hover-test] 停留 1.3s 后 phase=', dockState?.phase, 'center=', JSON.stringify(dotCenterScreen()));
    // 移开光标到窗外（远离圆标 > 72px）→ 应快速收回胶囊，量一下耗时
    hoverPointOverride = { x: c.x + 300, y: c.y + 300 };
    const tLeave = Date.now();
    while (dockState?.phase === 'full' && Date.now() - tLeave < 2000) await sleep(20);
    console.log('[hover-test] 移开→收回耗时=', Date.now() - tLeave, 'ms, phase=', dockState?.phase, 'center=', JSON.stringify(dotCenterScreen()));
    hoverPointOverride = null;
    app.quit();
    return;
  }
  if (process.env.DESK_TEST_DRAG_STEPS) {
    // 自检：按步发拖动，打印每一步的 bounds（验上下左右都能动）
    await sleep(2200);
    const steps = String(process.env.DESK_TEST_DRAG_STEPS).split(';').map((s) => s.split(',').map(Number));
    for (const [dx, dy] of steps) {
      try { await win.webContents.executeJavaScript(`window.desk.dragMove(${dx}, ${dy})`); } catch { /* 忽略 */ }
      await sleep(260);
      console.log('[drag-step]', dx, dy, '=>', JSON.stringify(win.getBounds()));
    }
  }
  if (process.env.DESK_TEST_SOUND === '1') {
    await sleep(2500);
    try {
      const js = 'var a=new Audio("../assets/sounds/chun-tap-1.mp3");a.volume=0.01;a.play().then(function(){return "ok"},function(e){return "err:"+e.message});';
      const r = await win.webContents.executeJavaScript(js);
      console.log('[test-sound]', r);
      // 再验一条语音片段（合池里带 voice/ 前缀）
      const js2 = 'var b=new Audio("../assets/sounds/voice/voice-2.wav");b.volume=0.01;b.play().then(function(){return "ok"},function(e){return "err:"+e.message});';
      const r2 = await win.webContents.executeJavaScript(js2);
      console.log('[test-voice]', r2);
    } catch (e) { console.log('[test-sound] 调用失败', e?.message ?? e); }
  }
  if (process.env.DESK_TEST_DRAG === '1') {
    // 自检：模拟一次拖动（走和真拖动同一条 IPC）
    await sleep(2500);
    try { await win.webContents.executeJavaScript('window.desk.dragMove(60, 40)'); } catch { /* 忽略 */ }
    await sleep(1200);
    console.log('[test-drag] pos.json 写了没：', fs.existsSync(posFile()));
  }
  if (!process.env.DESK_SHOT) return;
  await sleep(Number(process.env.DESK_SHOT_DELAY || 1500));   // 要等真数据的话，把 DEAY 调大
  const ring = process.env.DESK_DEBUG_RING;
  if (ring === '1') {
    win?.webContents.send('debug', 'ring');
    await sleep(900);
    // 自检：DESK_RING_SCALE=0.75 看看缩小后的盘与命中区
    if (process.env.DESK_RING_SCALE) {
      try { await win.webContents.executeJavaScript(`window.setRingScale && window.setRingScale(${Number(process.env.DESK_RING_SCALE)})`); } catch { /* 忽略 */ }
      await sleep(500);
    }
  }
  else if (ring === '2') { win?.webContents.send('debug', process.env.DESK_RING_PETAL ? `ring2:${process.env.DESK_RING_PETAL}` : 'ring2'); await sleep(900); }
  else if (ring === '3') { win?.webContents.send('debug', 'act'); await sleep(2200); }
  else if (process.env.DESK_DEBUG_CARD === '1') {
    // 卡片是独立面板窗，截主窗只会拍到圆标
    showPanel('card');
    await sleep(1600);
  }
  else if (process.env.DESK_DEBUG_MEMO === '1' || process.env.DESK_DEBUG_MEMO === '2') {
    win?.webContents.send('debug', process.env.DESK_DEBUG_MEMO === '2' ? 'memo2' : 'memo');
    await sleep(1600);
  } else if (process.env.DESK_DEBUG_VOICE === '1') {
    win?.webContents.send('debug', 'voice');
    await sleep(1200);
  } else if (process.env.DESK_DEBUG_EDITOR === '1') {
    win?.webContents.send('debug', 'editor');
    await sleep(900);
  } else if (process.env.DESK_DEBUG_EDITOR === '2') {
    win?.webContents.send('debug', 'editorsim');
    await sleep(2500);
  } else if (process.env.DESK_DEBUG_LAYOUTCYCLE === '1') {
    win?.webContents.send('debug', 'layoutcycle');
    await sleep(7000);
  } else if (process.env.DESK_DEBUG_MEMORY_PANEL === '1') {
    win?.webContents.send('debug', 'memory');
    await sleep(1800);
    if (process.env.DESK_TEST_MEMORY_WALK === '1') {
      // 自检（V2 #5）：在记忆面板上真实点「改 / 撤」（走查用临时数据目录，不碰他真记忆）
      try {
        const w = panelWins.get('memory');
        const run = w.webContents.executeJavaScript('window.__memWalk()');
        const r = await Promise.race([run, sleep(25000).then(() => ({ error: '走查超时（25s）' }))]);
        console.log('[mem-walk]', JSON.stringify(r));
        if (process.env.DESK_WALK_OUT) await fs.writeFile(process.env.DESK_WALK_OUT, JSON.stringify(r, null, 2), 'utf8');
      } catch (err) {
        console.error('[mem-walk] 失败', err?.message ?? err);
      }
      await sleep(2800);
    }
  } else if (process.env.DESK_DEBUG_CARDCHAT === '1') {
    win?.webContents.send('debug', 'cardchat');
    await sleep(4000);
  } else if (process.env.DESK_DEBUG_AUTOSTART === '1') {
    win?.webContents.send('debug', 'autostart');
    await sleep(2500);
  } else if (process.env.DESK_DEBUG_CHAT === '1') {
    win?.webContents.send('debug', 'chat');
    await sleep(3000);
  } else if (process.env.DESK_DEBUG_HISTORY === '1') {
    // 自检：单独开「看历史」面板窗并截它（主窗的圆标盘遮不住这个面板）
    showPanel('history');
    await sleep(1800);
  } else if (process.env.DESK_DEBUG_LEDGER === '1') {
    // 自检（V2 #5）：开「她的账」面板，截它；DESK_TEST_LEDGER_WALK=1 时顺带跑一遍界面上真实点按的走查
    showPanel('ledger');
    await sleep(2200);
    if (process.env.DESK_TEST_LEDGER_WALK === '1') {
      try {
        const run = (panelWins.get('ledger') ?? win).webContents.executeJavaScript('window.__ledgerWalk()');
        const r = await Promise.race([run, sleep(25000).then(() => ({ error: '走查超时（25s）' }))]);
        console.log('[ledger-walk]', JSON.stringify(r));
        if (process.env.DESK_WALK_OUT) await fs.writeFile(process.env.DESK_WALK_OUT, JSON.stringify(r, null, 2), 'utf8');
      } catch (err) {
        console.error('[ledger-walk] 失败', err?.message ?? err);
      }
      // 等 toast 自己淡掉再截图（flash 活 2.6s）——截图里留着一条黑药丸很难看
      await sleep(2800);
    }
  }

  if (process.env.DESK_ICON_CROP_TEST) {
    // 自检会写 appearance.json —— 先备份，跑完还原，别覆盖真人的图标
    const apBackup = await fs.readFile(appearanceFile(), 'utf8').catch(() => null);
    try {
      cropSource = process.env.DESK_ICON_CROP_TEST;
      openCropWindow();
      await sleep(1600);
      // 端到端：点「用这张」，再核对 appearance.json 和主窗圆标
      await cropWin.webContents.executeJavaScript('document.getElementById("save").click()');
      await sleep(1500);
      const ap = await readAppearance();
      console.log('[crop-save] appearance.dotImage =', ap.dotImage);
      const img = await win.webContents.capturePage();
      await fs.writeFile(process.env.DESK_SHOT, img.toPNG());
      console.log('[shot dot]', process.env.DESK_SHOT);
    } catch (err) {
      console.error('[crop-save] 失败', err?.message ?? err);
    }
    if (apBackup != null) {
      try { await fs.writeFile(appearanceFile(), apBackup, 'utf8'); console.log('[crop-save] appearance.json 已还原'); } catch { /* 忽略 */ }
    }
    app.quit();
    return;
  }

  try {
    const shotWin = process.env.DESK_DEBUG_HISTORY === '1' ? (panelWins.get('history') ?? win)
      : process.env.DESK_DEBUG_LEDGER === '1' ? (panelWins.get('ledger') ?? win)
      : process.env.DESK_DEBUG_MEMORY_PANEL === '1' ? (panelWins.get('memory') ?? win)
      : process.env.DESK_DEBUG_CARD === '1' ? (panelWins.get('card') ?? win)
      : win;
    const img = await shotWin.webContents.capturePage();
    await fs.writeFile(process.env.DESK_SHOT, img.toPNG());
    console.log('[shot]', process.env.DESK_SHOT);
  } catch (err) {
    console.error('[shot] 失败', err?.message ?? err);
  }
  app.quit();
}

app.on('window-all-closed', () => app.quit());


// —— 开机自启：启动文件夹里放个快捷方式（最不改系统注册表的方式）——
function startupLinks() {
  const rel = ['Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup', 'desk-companion.lnk'];
  const list = [path.join(app.getPath('appData'), ...rel)];
  if (process.env.APPDATA) list.push(path.join(process.env.APPDATA, ...rel));
  return [...new Set(list)];
}

function autostartEnabled() {
  return startupLinks().some((p) => { try { return existsSync(p); } catch { return false; } });
}

// 拿她的圆标图生成一个 .ico —— Windows 快捷方式的图标只认 ico/png 之外的资源，
// 不给的话启动项里显示的是 electron.exe 那个原子图标。
// 直接拼 ICO 头 + PNG 数据（Vista 起支持 PNG 压缩的条目），不引第三方库。
async function writeDotIco() {
  try {
    const ap = await readAppearance();
    if (!ap?.dotImage || !existsSync(ap.dotImage)) return null;
    const img = nativeImage.createFromPath(ap.dotImage);
    if (img.isEmpty()) return null;
    const png = img.resize({ width: 256, height: 256, quality: 'best' }).toPNG();
    const header = Buffer.alloc(6);
    header.writeUInt16LE(1, 2);   // type = icon
    header.writeUInt16LE(1, 4);   // 一张图
    const entry = Buffer.alloc(16);
    entry[0] = 0;                 // 256 → 记作 0
    entry[1] = 0;
    entry.writeUInt16LE(1, 4);    // color planes
    entry.writeUInt16LE(32, 6);   // bpp
    entry.writeUInt32LE(png.length, 8);
    entry.writeUInt32LE(22, 12);  // 数据偏移 = 6 + 16
    const out = path.join(app.getPath('userData'), 'desk-companion.ico');
    writeFileSync(out, Buffer.concat([header, entry, png]));
    return out;
  } catch { return null; }
}

ipcMain.handle('autostart:get', () => autostartEnabled());

ipcMain.handle('autostart:set', async (event, on) => {
  if (!fromOurWindow(event)) return { ok: false };
  try {
    if (on) {
      const link = startupLinks()[0];
      const ico = await writeDotIco();
      // 参数写绝对路径，不靠快捷方式的「起始位置」——
      // 那玩意儿被系统或清理工具改掉，electron.exe 就找不到 app 了（2026-11-13 实测）。
      const appArg = /\s/.test(repoRoot) ? `"${repoRoot}"` : repoRoot;
      const ok = electronShell.writeShortcutLink(link, 'create', {
        target: process.execPath,
        args: appArg,
        cwd: repoRoot,
        description: '桌面灵溪',
        ...(ico ? { icon: ico, iconIndex: 0 } : {}),
      });
      return { ok, enabled: !!ok, path: link, icon: ico ?? null };
    }
    for (const link of startupLinks()) rmSync(link, { force: true });
    return { ok: !autostartEnabled(), enabled: autostartEnabled() };
  } catch (err) {
    return { ok: false, enabled: autostartEnabled(), error: String(err?.message ?? err) };
  }
});

// 2026-11-28：退出时把壳自己的窗口和全局热键一次清干净，
// 不让信息卡/媒体/Live2D/快捷输入/圈选/划词条在强退前的几秒里继续露着，
// 也不让旧壳占着 Ctrl+Shift+Q / Ctrl+Alt+L 导致新壳注册失败。
function destroyAllShellWindows() {
  // 2026-12-02：气泡窗（对话框）以前没进这份名单——点退出后它还会亮着，
  // 加上中枢断开的 status bubble 会走 withDialogueVisible 再造一个。这里连它一起收干净。
  const all = [win, ...(panelWins?.values?.() ?? []), mediaWin, live2dWin, quickWin, captionsWin,
    lassoWin, selToolWin, selTransWin, cropWin, ...dialogueWins];
  clearTimeout(createDialogueWindow._t);
  dialogueCreating = null;
  let n = 0;
  for (const w of all) {
    try { if (w && !w.isDestroyed()) { w.destroy(); n += 1; } } catch { /* 已关 */ }
  }
  dialogueWin = null;
  dialogueWins.clear();
  try { globalShortcut.unregisterAll(); } catch { /* 忽略 */ }
  quitLog(`已销毁壳窗口 ${n} 个并注销全局热键`);
}

// 中枢是我们 spawn 的子进程时，用 /T 连它的 python 孙进程一起收（这里不会被 /T 自杀：
// watchdog 是壳的子进程，而中枢是另一个分支）。复用别人的中枢时不碰它的树。
function killOwnedHubTree() {
  const pid = hub.child?.pid;
  if (!pid) return;
  try {
    if (!pidAlive(pid)) return;
    const r = spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { encoding: 'utf8', windowsHide: true });
    quitLog(`中枢进程树回收 pid=${pid} status=${r.status}`);
  } catch (err) {
    quitLog(`中枢进程树回收失败 ${String(err?.message ?? err)}`);
  }
}

app.on('before-quit', async (e) => {
  // 2026-11-26：二次进入也必须 preventDefault，否则第二次直接放行会打断第一次的收尾写盘。
  e.preventDefault();
  if (quitting) { quitLog('before-quit 二次进入，跳过'); return; }
  quitting = true;
  // 退出前同步兜底保存全部状态（异步写会被退出打断，重启就回初始值）
  try { saveAllPanelPosNow(); } catch { /* 忽略 */ }
  try { saveShellStateNow(); } catch { /* 忽略 */ }   // 形态 collapsed/card/chat/ring
  try { saveDotPos(); } catch { /* 忽略 */ }          // 圆标屏幕位置（已改同步写）
  quitLog('before-quit 开始，状态已同步落盘');
  // 退出一开始就派外部 watchdog——脱离本进程，3s 后 OS 层校验身份并强杀，不依赖事件循环。
  // 进程内的 6s 定时器已删：native 卡死时定时器不跑，0 次触发（报告实测）。
  armExternalQuitWatchdog();
  destroyAllShellWindows();
  try { stopF3Reader(); } catch { /* 忽略 */ }        // 收掉 F3 轮询子进程，别留孤儿
  try { loopbackCapture?.stop(); } catch { /* 忽略 */ } // 收掉系统声音 Loopback 采集子进程
  try { asrStreamDaemon?.close(); } catch { /* 忽略 */ } // 收掉真流式 ASR 子进程
  try { asrDaemon?.close(); } catch { /* 忽略 */ }      // 收掉整句常驻 ASR 子进程
  hub.stopping = true;
  clearTimeout(hub.retryTimer);

  const acked = await (async () => {
    if (!hub.ws || hub.ws.readyState !== 1) return false;
    const rid = randomBytes(9).toString('base64url');
    const waiter = acksBye.wait(rid);
    try { hub.ws.send(JSON.stringify({ t: 'bye', rid })); } catch { return false; }
    return !!(await waiter);   // 3s 没 ack 就超时返回 null
  })();

  quitLog(`中枢握手完成 ack=${acked}`);
  console.log('[bye] 中枢 ack =', acked);
  try { hub.ws?.close(1001, 'shell quitting'); } catch { /* 已关 */ }
  if (acked) {
    // 中枢答应了，就让它自己走（onBye 里 50ms 后 shutdown）；最多等 1.5 秒再兜底
    const waitFrom = Date.now();
    await new Promise((resolve) => {
      const timer = setTimeout(resolve, 1500);
      try { hub.child?.once?.('exit', () => { clearTimeout(timer); resolve(); }); } catch { /* 复用别人的中枢，没 child */ }
    });
    console.log('[bye] 等中枢退出用时', Date.now() - waitFrom, 'ms');
  } else {
    console.log('[bye] 3 秒没确认，强制回收中枢');
  }
  // 兜底：还没退就收掉（已退的话 kill 是空操作）。
  // ack=false 时直接 hub.child.kill() 是 TerminateProcess，hub 的 shutdown 不跑，
  // 其 python 孙进程会成孤儿——所以用 /T 连带子进程一起收（只对壳自己 spawn 的中枢）。
  killOwnedHubTree();
  try { hub.child?.kill(); } catch { /* 已退 */ }
  if (!acked) {
    try {
      if (hub.lastRuntime?.pid && pidAlive(hub.lastRuntime.pid)) process.kill(hub.lastRuntime.pid);
    } catch { /* 已退 */ }
  }
  // 状态已在 before-quit 开头同步落盘，末尾直接 SIGKILL 强退，不进 native 优雅退出。
  forceQuitNow('走到末尾');
});

if (process.env.DESK_TEST_QUIT_AFTER) {
  setTimeout(() => { console.log('[test] 到点自动退出'); app.quit(); }, Number(process.env.DESK_TEST_QUIT_AFTER) || 6000);
}

// 被 Ctrl+C 时把穿透切换次数打出来，方便判断有没有来回抖
process.on('SIGINT', () => {
  console.log('passthrough toggles:', passthroughToggles);
  app.quit();
});
