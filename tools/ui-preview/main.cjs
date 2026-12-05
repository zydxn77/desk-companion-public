// 离线预览壳 —— 给「改界面」用的截图台，不连中枢、不碰正在跑的桌面。
//
// 为什么要有它：
//   1) 桌面主窗是 transparent:true，`capturePage()` 在 Win11 上直接报 UnknownVizError，
//      官方那条 DESK_SHOT 自检截图路是废的；
//   2) 起第二个真壳会抢中枢（今天误杀过一次）。
//   所以这里开一个**不透明**窗口，加载同一份 shell/ui/index.html + style.css + app.js，
//   把 preload 换成的假数据喂进去，截完就退。
//
// 用法（在仓库根）：
//   node_modules\electron\dist\electron.exe tools\ui-preview\main.cjs --view card --shot _tmp-shots/card.png
//   ... --view memory --debug memory --size 400x620 --shot _tmp-shots/memory.png
//   ... --view main --debug ring --size 760x760 --shot _tmp-shots/ring.png
//   --theme jade|brass|botanical|ink|night|lacquer|lamp|bamboo   （默认 jade）
const { app, BrowserWindow, ipcMain } = require('electron');
const path = require('node:path');
const fs = require('node:fs/promises');

const args = process.argv.slice(2);
const arg = (n, d) => { const i = args.indexOf(`--${n}`); return i >= 0 && args[i + 1] ? args[i + 1] : d; };

const VIEW = arg('view', 'card');
const SHOT = arg('shot', `_tmp-shots/preview-${VIEW}.png`);
// 注意：参数名不能叫 --debug —— Electron 会把它当成 node 的 --debug 自己吃掉（DEP0062），
// 结果主进程根本不跑。所以这里叫 --dbg。
const DEBUG = arg('dbg', '') || process.env.PREVIEW_DEBUG || '';
const THEME = arg('theme', 'jade');
const SIZE = arg('size', VIEW === 'card' ? '420x620' : VIEW === 'main' ? '760x760' : '400x560')
  .split('x').map((n) => Number(n) || 400);
const WAIT = Number(arg('wait', '900'));

const ROOT = path.resolve(__dirname, '..', '..');

// —— 假数据：形状照中枢真实下发的那套，数值编得好读一点 ——
const metric = (id, label, value, unit, level = 'ok') => ({ value: { id, label, value, unit, level } });
// 八瓣（跟 hub/menu.js 的 DEFAULT_PETALS 对齐），一级盘靠它画扇区
const PETALS = [
  { id: 'online', label: '她在线吗', order: 10 },
  { id: 'voice', label: '语音', order: 20 },
  { id: 'memory', label: '记忆与用量', order: 30 },
  { id: 'game', label: '打游戏模式', order: 40 },
  { id: 'media', label: '表情与看图', order: 50 },
  { id: 'fix', label: '修一修', order: 60 },
  { id: 'self', label: '桌面与媒体', order: 70 },
  { id: 'more', label: '设置与工具', order: 80 },
];
const menuItems = [
  { id: 'brain.current', petal: 'online', label: '当前模型', kind: 'S', metricId: 'brain.model', order: 10 },
  { id: 'qq.status', petal: 'online', label: 'QQ 直连', kind: 'S', metricId: 'qq.state', order: 20 },
  { id: 'tts.demo', petal: 'voice', label: '说一句', kind: 'A', order: 10 },
  { id: 'memory.panel', petal: 'memory', label: '她记得的事', kind: 'L', order: 10 },
  { id: 'tts.unload', petal: 'game', label: '打游戏模式', kind: 'A', order: 10, danger: true },
  { id: 'crop.icon', petal: 'self', label: '换个图标', kind: 'L', order: 10 },
  { id: 'menu.edit', petal: 'more', label: '摆一摆菜单', kind: 'L', order: 10 },
  { id: 'hub.restart', petal: 'more', label: '重启中枢', kind: 'A', order: 20 },
];
const snapshot = {
  t: 'snapshot',
  startedAt: Date.now() - 3600_000,
  state: {
    hub: { metric: [metric('summary', '摘要', '她在线，QQ 小号连着，记忆 23 条。'), metric('replies', '今天她回了', 27, '次'), metric('tokens', '吃掉的 token', 118.4, 'k')], session: [] },
    brain: { metric: [metric('brain', '大脑', 'deepseek-chat'), metric('brain.model', '当前模型', 'deepseek-chat'), metric('balance', '余额', 12.63, '¥', 'warn')], session: [] },
    qq: { metric: [metric('qq', 'QQ 小号', '已接入'), metric('qq.state', 'QQ 直连', '已接入')], session: [] },
    tts: { metric: [metric('tts.state', '语音合成', '待命', undefined, 'off'), metric('tts.model', '语音模型', '坎特蕾拉 待命', undefined, 'off')], session: [] },
    memory: { metric: [metric('memory.facts', '记忆', 23, '条')], session: [] },
  },
  // 盘要的两样：瓣表（menuMeta）+ 项（menuItems）
  menu: {},
  menuMeta: { style: 'radial', itemsPerPetal: 8, layout: { rIn: 118, rOut: 300 }, petals: PETALS },
  menuItems,
  memos: [
    { id: 'm1', text: '17 日还浦发', done: false, due: '' },
    { id: 'm2', text: '把 V2 第一刀切完', done: false, due: '' },
    { id: 'm3', text: '昨天那条没回', done: true, due: '' },
  ],
};
const memoryItems = [
  { id: 'f1', text: '阿锦每月 4 日还交通卡、17 日还浦发', source: 'user', ts: Date.now() - 86400_000 * 3 },
  { id: 'f2', text: '他打游戏时别跑重活，会卡', source: 'user', ts: Date.now() - 86400_000 * 9 },
  { id: 'f3', text: '项目在 I:\\desk-companion，V1 已冻结', source: 'user', ts: Date.now() - 86400_000 * 2 },
  { id: 'f4', text: '他喜欢清宵式短句、技术步骤要给全', source: 'user', ts: Date.now() - 86400_000 * 5 },
  { id: 'f5', text: '生日农历九月廿一，要提前邀客', source: 'user', ts: Date.now() - 86400_000 * 12 },
];
const chatHistory = [
  { role: 'user', text: '提示音还是不用实时合成了', ts: Date.now() - 600_000 },
  { role: 'assistant', text: '好。那就不实时合成了，改成预生成几条。', ts: Date.now() - 590_000 },
  { role: 'user', text: '现在好了，现在是直连QQ吗', ts: Date.now() - 300_000 },
  { role: 'assistant', text: '是直连。但顺手查出两件不该这样的事。', ts: Date.now() - 290_000 },
];

// —— IPC：把 preload 需要的都答上 ——
ipcMain.handle('hub:status', () => ({ state: 'online', detail: '' }));
ipcMain.handle('appearance:get-theme', () => THEME);
ipcMain.handle('appearance:set-theme', () => true);
ipcMain.handle('layout:get-menu', () => ({ containers: null }));
ipcMain.handle('layout:save-menu', () => true);
ipcMain.handle('layout:reset-menu', () => true);
ipcMain.handle('hub:action', () => ({ ok: true }));
ipcMain.handle('hub:control', (_e, msg) => {
  if (msg?.t === 'memory:list') return { items: memoryItems };
  if (msg?.t === 'fetchChatHistory') return { entries: chatHistory };
  return { ok: true };
});
ipcMain.handle('hub:memo', () => ({ ok: true }));
ipcMain.handle('autostart:get', () => ({ on: false }));
ipcMain.handle('chat:pick-image', () => null);
ipcMain.handle('appearance:pick', () => null);
for (const ch of ['passthrough', 'drag-move', 'quit', 'move-to-display', 'layout', 'panel:open', 'panel:close',
  'panel:toggle', 'panel:resize', 'hub:restart', 'diag:copy', 'dot:scale', 'shell:card-height']) {
  ipcMain.on(ch, () => { /* 预览里全是空操作 */ });
}

app.disableHardwareAcceleration();   // 截图台不需要 GPU，省得抢显存

app.whenReady().then(async () => {
  const win = new BrowserWindow({
    width: SIZE[0],
    height: SIZE[1],
    show: false,
    backgroundColor: '#0f1419',        // 关键：不透明，capturePage 才不报 UnknownVizError
    webPreferences: {
      preload: path.join(ROOT, 'shell', 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  await win.loadFile(path.join(ROOT, 'shell', 'ui', 'index.html'), { query: { view: VIEW } });
  await new Promise((r) => setTimeout(r, WAIT));

  // 盘的样式：--menu radial|magic|rune（跟真机一样从 menuMeta.style 下发）
  snapshot.menuMeta = { style: arg('menu', 'radial'), itemsPerPetal: 8, layout: { rIn: 118, rOut: 300 }, petals: PETALS };
  // 假数据进来（顺序跟真中枢差不多：先快照，再便笺/面板内容）
  win.webContents.send('hub:snapshot', snapshot);
  win.webContents.send('hub:memos', snapshot.memos);
  win.webContents.send('appearance:theme', THEME);
  await new Promise((r) => setTimeout(r, 250));
  if (DEBUG) {
    win.webContents.send('debug', DEBUG);
    await new Promise((r) => setTimeout(r, 700));
  }
  // 看空状态：--clearlog 把对话记录清掉再补引导（app.js 的函数是全局的，能直接叫）
  if (args.includes('--clearlog')) {
    await win.webContents.executeJavaScript(
      "document.getElementById('chatLog').innerHTML=''; window.chatEmptyHint ? window.chatEmptyHint() : null; true;",
    ).catch(() => {});
    await new Promise((r) => setTimeout(r, 300));
  }
  // 重画一次再数：验证「退出」不会一轮一轮堆起来（renderCard 每次都跑）
  if (args.includes('--twice')) {
    win.webContents.send('hub:snapshot', snapshot);
    await new Promise((r) => setTimeout(r, 400));
    // 2026-12-04：旧的 .quitbtn/.linkbtn 已删，退出按钮现在是卡头唯一的 #cardExit。
    const n = await win.webContents.executeJavaScript(
      "({ quit: document.querySelectorAll('#cardExit').length, actions: (document.getElementById('cardActions')||{children:[]}).children.length })",
    ).catch(() => null);
    console.log('[twice]', JSON.stringify(n));
  }
  // 右键自检：--rclick off|on|near（off = 圆标外 240px，near = 图标边缘外 6px，on = 正中心）
  // 判据：右键之后 body 有没有进 mode-ring
  const rc = arg('rclick', '');
  if (rc) {
    const dx = rc === 'on' ? 0 : rc === 'near' ? 38 : 240;
    const out = await win.webContents.executeJavaScript(`(() => {
      const c = window.dotCenter ? window.dotCenter() : { x: 0, y: 0 };
      const ev = new MouseEvent('contextmenu', { clientX: c.x + ${dx}, clientY: c.y, bubbles: true, cancelable: true, button: 2 });
      window.dispatchEvent(ev);
      return document.body.classList.contains('mode-ring') ? 'ring' : 'collapsed';
    })()`).catch(() => '');
    console.log('[rclick]', rc, 'dx=' + dx, '→', out);
  }
  // 命中自检：--hit 把每个入口的圆心喂给 ringHit()，再试两个「徽章之间」的点
  if (args.includes('--hit')) {
    const out = await win.webContents.executeJavaScript(`(() => {
      const r = [];
      for (let i = 0; i < 8; i++) r.push(window.ringHitProbe ? window.ringHitProbe(i) : null);
      return JSON.stringify(r);
    })()`).catch(() => '');
    console.log('[hit]', out);
  }
  // 排错用：--rects 打印几个关键元素的位置（谁在那块空框里，一眼看出来）
  if (args.includes('--rects')) {
    const info = await win.webContents.executeJavaScript(`(() => {
      const sel = ['#cardTitle', '#cardHead', '#cardTimeBox', '#soundToggle', '#themeRow', '#themeToggle', '.pane-drag', '#card'];
      const out = {};
      for (const s of sel) {
        const el = document.querySelector(s);
        if (!el) { out[s] = null; continue; }
        const r = el.getBoundingClientRect();
        const cs = getComputedStyle(el);
        out[s] = { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height), display: cs.display, order: cs.order, position: cs.position };
      }
      return out;
    })()`).catch(() => null);
    console.log('[rects]', JSON.stringify(info));
  }
  // 面板类：内容得自己请求一次（真主进程也是这么回的）
  // --empty 用来拍空状态（列表给空数组）
  const EMPTY = args.includes('--empty');
  if (VIEW === 'memory') win.webContents.send('hub:memory', EMPTY ? [] : memoryItems);
  if (VIEW === 'history') win.webContents.send('hub:chat-history', EMPTY ? [] : chatHistory);
  await new Promise((r) => setTimeout(r, 400));

  const img = await win.webContents.capturePage();
  const out = path.resolve(ROOT, SHOT);
  await fs.mkdir(path.dirname(out), { recursive: true });
  await fs.writeFile(out, img.toPNG());
  console.log(`[preview] ${VIEW}${DEBUG ? ` (${DEBUG})` : ''} → ${out}`);
  app.quit();
});
