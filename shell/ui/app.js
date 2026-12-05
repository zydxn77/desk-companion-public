// 壳 · 渲染进程 —— 穿透状态机 + 信息卡 + 径向盘（菜单来自中枢，八瓣骨架在壳里）
//
// 透传规矩（§13.10 / 交接稿 §3.8）：几何命中 + 迟滞 + 只在翻转时发 IPC。
// 菜单规矩（§13.1）：**两份来源** —— 中枢下发（适配器 + 内建）和壳本地（C/L）；
//   中枢不知道「换图/暂停旋转/退出」，壳也不知道工作台有几个动作。
// 数据（§2.3）：快照 + 五类事件；`seq === null` 的是投递件，照收但不对账。

const dot = document.getElementById('dot');
const cardBubble = document.getElementById('cardBubble');  // 圆标右下绿色小泡：点一下开信息卡
const card = document.getElementById('card');
const cardTime = document.getElementById('cardTime');
const cardSummary = document.getElementById('cardSummary');
const cardFoot = document.getElementById('cardFoot');

const ringSvg = document.getElementById('ring');
const ringSectors = document.getElementById('ringSectors');
const ringCenterText = document.getElementById('ringCenterText');
const ringCenterHint = document.getElementById('ringCenterHint');
const toastEl = document.getElementById('toast');

// TTS 动作 correlationId 单调递增：同毫秒多句回话不能撞号（2026-11-28 修）
let ttsSeq = 0;
// 关对话面板时的停麦钩子（2026-11-28 修）：ASR 状态是 initTheme() 的局部变量，
// closeChat() 在模块作用域里够不着——直接引用会抛 ReferenceError，把 × 关闭整条链打断。
// 这里留一个顶层钩子，由 initTheme() 里的 ASR 段注入实现。
let stopAsrOnPanelClose = () => {};
// 麦克风「听我说」是第二条语音链路（识别后直接发给灵溪），关面板也要停。
let stopMicOnPanelClose = () => {};
// 当前自定义图标 data URL：面板头像、聊天头像、后来新增的消息行都要用同一张。
let dotImageUrl = null;
// 设置浮层入口（2026-11-28 修）：「其他」浮层的行回调在模块作用域（buildOtherRows / openPetalActions），
// 原先直接调用 initTheme() 里的局部 openSetOpt/closeOther，一点就 ReferenceError ——
// 「语音引擎 / TTS 音色」（以及权限、主题那两行）看着能点，实际子面板根本不弹。
// 这里留顶层名字，由 initTheme() 注入实现；静态调用点保持不变。
let openSetOpt = () => {};
let closeSetOpt = () => {};
let closeOther = () => {};
let closeTeamVol = () => {};   // 2026-12-01：语音输出/队友音量收进「其他」后，模块作用域也要能收浮层
let backFromSetOpt = () => {};
const memoBar = document.getElementById('memoBar');
const memoText = document.getElementById('memoText');
const memoEditor = document.getElementById('memoEditor');
const memoList = document.getElementById('memoList');
const memoInput = document.getElementById('memoInput');
const memoAdd = document.getElementById('memoAdd');
const memoClose = document.getElementById('memoClose');

const api = window.desk ?? {
  setPassthrough() {}, dragMove() {}, dragEnd() {}, dockExpand() {}, onDockState() {},
  quit() {}, setLayout() {}, onLayout() {},
  getStatus: async () => ({ state: 'offline' }),
  onStatus() {}, onSnapshot() {}, onEvent() {}, onMenu() {}, onMemos() {},
  memoOp: async () => ({ ok: false, reason: 'preload 没挂上' }),
  sendAction: async () => ({ ok: false, reason: 'preload 没挂上' }),
  sendControl: async () => ({ ok: false, reason: 'preload 没挂上' }),
  chatHistory: async () => ({ ok: false, reason: 'preload 没挂上' }),
  onChatHistory() {},
  getTheme: async () => 'cyber',
  setTheme: async () => ({ ok: false }),
  onTheme() {},
  onDebug() {},
};

// —— 界面显示名（2026-12-02）——
// 只改用户看到的称呼；代码标识符 lingxi、人格正本、中枢提示词都不动。
// 存 localStorage：卡片窗和对话框窗同源，改一次全界面跟着变。
const DISPLAY_NAME_KEY = 'displayName';
const DEFAULT_DISPLAY_NAME = '灵溪';
let agentName = (() => {
  try {
    return String(localStorage.getItem(DISPLAY_NAME_KEY) || '').trim().slice(0, 12) || DEFAULT_DISPLAY_NAME;
  } catch { return DEFAULT_DISPLAY_NAME; }
})();
function displayName() { return agentName; }
function applyDisplayName(prev = DEFAULT_DISPLAY_NAME) {
  const n = displayName();
  const cardTitle = document.getElementById('cardTitle');
  if (cardTitle) cardTitle.textContent = n;
  const confirmTitle = document.getElementById('confirmTitle');
  if (confirmTitle && confirmTitle.textContent === prev) confirmTitle.textContent = n;
  const ring = document.getElementById('ringCenterText');
  if (ring && (ring.textContent === prev || !ring.textContent)) ring.textContent = n;
  const input = document.getElementById('nameInput');
  if (input) input.value = n;
}
function setDisplayName(name) {
  const v = String(name ?? '').trim().slice(0, 12);
  if (!v || v === agentName) return false;
  const prev = agentName;
  agentName = v;
  try { localStorage.setItem(DISPLAY_NAME_KEY, v); } catch { /* 禁用存储时只留内存 */ }
  applyDisplayName(prev);
  return true;
}
applyDisplayName();

// 统一缩放控制器：尾部实例化，这里先声明，避免前面的闭包踩 TDZ。
let scale = null;

// 贴边收纳态：half=小胶囊条（CSS 按 side 变竖/横），full/不贴边=原样整圆。
// 几何与命中锚点都在主进程、以窗口中心为准，这里只切外观 class。
api.onDockState?.((s) => {
  // 胶囊态由主进程悬停判定自动滑出整圆（见 main.js startHitPoll）；
  // 这里只切外观 class。click 里的 dockExpand 是兜底，防悬停没触发时点不到。
  dockState = s || null;
  const pill = !!dockState && dockState.phase === 'half';
  const horizontal = pill && (dockState.side === 'top' || dockState.side === 'bottom');
  document.body.classList.toggle('dock-pill', pill);
  document.body.classList.toggle('dock-h', horizontal);
});

api.onPanelMode?.((mode) => {
  if (mode === 'card') openCard();
  else if (mode === 'chat') openChat();
  else if (mode === 'memory') openMemory();
  else if (mode === 'history') openHistory();
  else if (mode === 'ledger') openLedger();
  else if (mode === 'editor') openMenuEditor();
});

const VIEW = new URLSearchParams(location.search).get('view') || 'main';
document.body.dataset.view = VIEW;

// —— VIEW 模块兜底（2026-12-04 按 VIEW 拆分）——
// 圆标盘 / 记忆 / 账本 / 历史 / 菜单编辑器已按 ?view= 拆到 app-<view>.js，
// 由 app-view-loader.js 在本文件之后同步注入。那几个文件用同名 function 声明覆盖下面的兜底；
// 没加载对应模块的视图走这里：面板类转交给主进程开独立窗，几何类保持空操作。
function ringHit() { return null; }
function drawRing() {}
function paintHot() {}
function scheduleRingRedraw() {}
function openRing() {}
function closeRing() {}
function openMemory() { api.panelOpen?.('memory'); }
function closeMemory() {}
function memOpen() { return false; }
function openLedger() { api.panelOpen?.('ledger'); }
function closeLedger() {}
function ledgerOpen() { return false; }
function openHistory() { api.panelOpen?.('history'); }
function closeHistory() {}
function histOpen() { return false; }
function openMenuEditor() { api.panelOpen?.('editor'); }
function editorOpen() { return false; }
// TTS 只能有一个窗出声。中枢一条 hub:event 会被 sendBoth 送到每个窗口 —— 全播就是双份。
// 但「固定让圆标窗播」也不行：用户是在卡片窗点的试听/发送，圆标窗的 AudioContext
// 往往还没被手势解锁，resume() 会失败 → 完全没外放。故改成「最近手势窗租约」：
// 谁最后被用户点/按键，15 秒内就由谁播（它的 AudioContext 是解锁的），其余窗静默；
// 没有人操作过则回落到圆标窗。提示音仍固定只在圆标窗（SOUND_OWNER）出声。
const SOUND_OWNER = VIEW === 'main';
const WINDOW_ID = String(globalThis.crypto?.randomUUID?.() || `${VIEW}-${Date.now()}-${Math.random()}`);
function markVoiceOwner() {
  try {
    localStorage.setItem('voiceOwner', JSON.stringify({ id: WINDOW_ID, view: VIEW, ts: Date.now() }));
  } catch { /* 忽略 */ }
}
window.addEventListener('pointerdown', markVoiceOwner, true);
window.addEventListener('keydown', markVoiceOwner, true);
function shouldPlayVoice() {
  let lease = null;
  try { lease = JSON.parse(localStorage.getItem('voiceOwner') || 'null'); } catch { /* 忽略 */ }
  const fresh = !!lease && Number.isFinite(lease.ts) && Date.now() - lease.ts < 15000;
  if (VIEW === 'main') return !fresh || lease.view === 'main' || lease.id === WINDOW_ID;
  return fresh && lease.id === WINDOW_ID;
}

// —— 皮肤（2026-12-02 用户定：只留赛博 + 雾蓝清新 + 薄荷清新）——
// 只换 body 上的 data-theme，材质与字都写在 style.css 的令牌段里。
// 2026-12-03 23:46：按两张截图新增「蓝灰 / 粉樱」，共五套。
const THEMES = ['cyber', 'mist', 'mint', 'slate', 'blush'];
const THEME_NAME = { cyber: '赛博', mist: '雾蓝清新', mint: '薄荷清新', slate: '蓝灰', blush: '粉樱' };
const DEFAULT_THEME = 'cyber';
// 面板字号：预设档位用于「其他」清单，滑块走 100%–150% 连续步进 5%（与主进程一致）。
// 2026-12-03 12:16 起作用于全体面板；标题栏快捷按钮仍只挂在留白多的几个面板上，信息卡用滑块入口。
const PANEL_FONT_LEVELS = [1, 1.15, 1.3, 1.5];
const PANEL_FONT_NAME = { 1: '标准', 1.15: '大', 1.3: '更大', 1.5: '最大' };
const PANEL_FONT_MIN = 1;
const PANEL_FONT_MAX = 1.5;
const PANEL_FONT_STEP = 0.05;
let panelFontZoom = 1;
// 列表行高（2026-12-03 18:20）：选项浮层 / 语音输出 / 备忘列表的一行高度。
// 取代原来 flex:1 自动均分——用户自己定一行多高，24–56px 步进 2px，默认 32px。
const ROW_HEIGHT_MIN = 24;
const ROW_HEIGHT_MAX = 56;
const ROW_HEIGHT_STEP = 2;
const DEFAULT_ROW_HEIGHT = 32;
const ROW_HEIGHT_LEVELS = [28, 32, 38, 46, 56];
let listRowHeight = DEFAULT_ROW_HEIGHT;

function applyTheme(name) {
  const t = THEMES.includes(name) ? name : DEFAULT_THEME;
  document.body.dataset.theme = t;
  // 主题值现在显示在「其他」浮层里（themeCycle 行已并入），刷新浮层即可
  updateOtherEditor();
  // 盘开着就重画：刻度圈/图框是形状层，不是 CSS 能换的
  if (typeof ringOpen !== 'undefined' && ringOpen) {
    try { drawRing(); } catch { /* 盘没画好就算了 */ }
  }
  return t;
}

// 子面板标题栏右侧操作区：把字号滑块 / 置顶 / 关闭收成一组，
// 不再被 header 的 space-between 拉得到处都是（2026-12-03 截图反馈）。
function headActions(head) {
  let box = head.querySelector('.head-actions');
  if (!box) {
    box = document.createElement('div');
    box.className = 'head-actions';
    const closer = head.querySelector('#chatClose');
    if (closer) {
      head.insertBefore(box, closer);
      box.appendChild(closer);
    } else {
      head.appendChild(box);
    }
  }
  return box;
}
// 新控件插在「关闭」前，保持 字号 / 置顶 / 关闭 的顺序。
function addHeadAction(head, el) {
  const box = headActions(head);
  const closer = box.querySelector('#chatClose');
  if (closer) box.insertBefore(el, closer);
  else box.appendChild(el);
}

// 子面板标题栏的字号小滑块：拖动即时 100%–150%/5%，滚轮同样生效。
// 信息卡里的滑块是主入口，这里只留快捷微调；两处共用同一个 panelFontZoom 真源。
function mountPanelFontSteps() {
  if (!PANEL_FONT_STEP_VIEWS.includes(VIEW)) return;
  const headers = document.querySelectorAll('#chat .chat-head, #memory header, #history header, #ledger header, #editor header');
  for (const head of headers) {
    if (head.querySelector('.panel-font-step')) continue;
    const wrap = document.createElement('span');
    wrap.className = 'panel-font-step';
    wrap.title = '面板字号：拖动或滚轮调节（100%–150%，作用于全部面板）';
    const range = document.createElement('input');
    range.type = 'range';
    range.className = 'panel-font-range';
    range.min = '100';
    range.max = '150';
    range.step = '5';
    range.setAttribute('aria-label', '面板字号（%）');
    range.title = '拖动或滚轮调节，上滚放大';
    const val = document.createElement('span');
    val.className = 'panel-font-val';
    wrap.append(range, val);
    // 别让滑块点击被 header 当拖拽，也别把滚轮交给外层缩放。
    for (const type of ['pointerdown', 'mousedown', 'click']) wrap.addEventListener(type, (e) => e.stopPropagation());
    range.addEventListener('input', (e) => previewPanelFont(Number(e.target.value) / 100));
    range.addEventListener('change', (e) => {
      commitPanelFont(Number(e.target.value) / 100);
      flash(`面板字号：${Math.round(panelFontZoom * 100)}%（全体面板）`, 'ok');
    });
    wrap.addEventListener('wheel', (e) => stepPanelFontByWheel(e, Number(range.value) / 100, range), { passive: false });
    addHeadAction(head, wrap);
  }
  paintPanelFontSteps();
}
function paintPanelFontSteps() {
  const pct = Math.round(panelFontZoom * 100);
  for (const wrap of document.querySelectorAll('.panel-font-step')) {
    const range = wrap.querySelector('.panel-font-range');
    const val = wrap.querySelector('.panel-font-val');
    if (range && document.activeElement !== range) range.value = String(pct);
    if (val) val.textContent = `${pct}%`;
    wrap.classList.toggle('maxed', panelFontZoom >= PANEL_FONT_MAX - 0.001);
  }
  refreshPanelFontRow();
}
// 只决定「标题栏 +10% 小按钮」挂哪些面板；缩放本身作用于全部 panelWins，和这里无关。
const PANEL_FONT_STEP_VIEWS = ['chat', 'memory', 'history', 'ledger', 'editor'];

// —— 面板置顶按钮（2026-12-03 23:16）——
// 所有面板右上角都是可点按钮；信息卡按用户要求只留一枚图钉（.pin-only，无文字），
// 点一下切换 alwaysOnTop，开启态靠图标高亮 + 斜置表达。状态按 kind 存主进程。
let panelTopOn = false;
function paintPanelTopBtn() {
  for (const b of document.querySelectorAll('.panel-top-btn')) {
    const pinOnly = b.classList.contains('pin-only');
    // 带文字的按钮只改文字节点，别用 textContent 把图钉 SVG 抹掉；纯图钉按钮没有文字节点。
    if (!pinOnly) {
      const label = b.querySelector('.top-label') ?? b;
      setTextIfChanged(label, panelTopOn ? '已置顶' : '置顶');
    }
    b.classList.toggle('on', panelTopOn);
    setAttrIfChanged(b, 'aria-pressed', panelTopOn ? 'true' : 'false');
    setAttrIfChanged(b, 'title', panelTopOn
      ? (pinOnly ? '已置顶：点一下取消（切回普通层级）' : '取消置顶：切回普通层级，会被其它窗口盖住')
      : '置顶：让这个面板压在其它窗口上面');
  }
}
function togglePanelTop() {
  api.setPanelTop?.(!panelTopOn).then((r) => {
    if (r && r.ok) { panelTopOn = !!r.on; paintPanelTopBtn(); }
  }).catch(() => flash('置顶没切成', 'warn'));
}
function mountPanelTopBtn() {
  // 其它子面板动态挂按钮；信息卡用 HTML 里预置的纯图钉按钮。
  const heads = document.querySelectorAll('#chat .chat-head, #memory header, #history header, #ledger header, #editor header');
  for (const head of heads) {
    if (head.querySelector('.panel-top-btn')) continue;
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'panel-top-btn';
    b.addEventListener('click', (e) => { e.stopPropagation(); togglePanelTop(); });
    addHeadAction(head, b);
  }
  const cardBtn = document.getElementById('cardTopBtn');
  if (cardBtn && !cardBtn.dataset.bound) {
    cardBtn.dataset.bound = '1';
    cardBtn.addEventListener('click', (e) => { e.stopPropagation(); togglePanelTop(); });
  }
  paintPanelTopBtn();
}

function clampPanelFont(v) {
  const n = Number(v);
  if (!Number.isFinite(n)) return PANEL_FONT_MIN;
  const clamped = Math.max(PANEL_FONT_MIN, Math.min(PANEL_FONT_MAX, n));
  const snapped = Math.round((clamped - PANEL_FONT_MIN) / PANEL_FONT_STEP) * PANEL_FONT_STEP + PANEL_FONT_MIN;
  return Number(snapped.toFixed(2));
}
function panelFontLabel(z) {
  const pct = Math.round(clampPanelFont(z) * 100);
  if (pct <= 100) return '标准';
  if (pct >= 150) return '最大';
  if (pct >= 130) return '更大';
  if (pct >= 115) return '大';
  return '自定义';
}
// 2026-12-03 19:50：字号/行高入口从信息卡收进「其他」清单，读数也改到那里的内嵌滑块。
// 拖动中的滑块不回写 value，免得和手指抢；值没变就不碰 DOM（防悬停闪烁）。
function paintOtherRange(key, raw, text) {
  for (const input of document.querySelectorAll(`#otherList .range-input[data-range="${key}"]`)) {
    const v = String(raw);
    if (document.activeElement !== input && input.value !== v) input.value = v;
    setAttrIfChanged(input, 'aria-valuetext', text);
  }
  for (const val of document.querySelectorAll(`#otherList .range-val[data-range="${key}"]`)) {
    setTextIfChanged(val, text);
  }
}
function paintOtherRanges() {
  const pct = Math.round(panelFontZoom * 100);
  paintOtherRange('panelFont', pct, `${pct}%`);
  paintOtherRange('rowHeight', listRowHeight, `${listRowHeight}px`);
}
function refreshPanelFontRow() {
  const pct = Math.round(panelFontZoom * 100);
  paintOtherRange('panelFont', pct, `${pct}%`);
}
// 只读应用：主进程广播/开机读档走这里，不再回写，避免广播环。
// 2026-12-03 21:00：字号只放大文字 —— 写 CSS 变量让全体 font-size 乘倍率，
// 不再靠 setZoomFactor 缩放整窗；窗口尺寸、按钮间距都不受字号影响。
function applyPanelFontValue(z) {
  panelFontZoom = clampPanelFont(z);
  document.documentElement.style.setProperty('--panel-font-scale', String(panelFontZoom));
  paintPanelFontSteps();
  try { updateOtherEditor(); } catch { /* 初始化早期还没建清单 */ }
}
// 拖动中的实时预览：只让渲染缩放跟上手指，主进程不写盘、不 setBounds。
// 之前拖动每一步都走 commit（读盘+写盘+所有面板 resize），窗口反复重绘就一闪一闪。
function previewPanelFont(z) {
  applyPanelFontValue(z);
  api.previewPanelFont?.(panelFontZoom).catch?.(() => {});
}
// 松手/滚轮/按钮/预设才落盘 + 同步窗口尺寸：change 一定会到，不再用会丢值的防抖。
// 之前用 120ms 防抖，若 change 没到（拖出窗口、面板被收起）就会丢值，表现成「拉到最大没实装」。
function commitPanelFont(z) {
  applyPanelFontValue(z);
  api.setPanelFont?.(panelFontZoom)
    .then((r) => { if (r && r.ok === false) flash('字号没存上：请完全重启后再试', 'warn'); })
    .catch(() => flash('字号没存上', 'warn'));
}
function stepPanelFontByWheel(e, base = panelFontZoom, input = null) {
  if (!e) return;
  e.preventDefault();
  e.stopPropagation();
  const dir = Number(e.deltaY) < 0 ? 1 : -1;
  const next = clampPanelFont(Number(base) + dir * PANEL_FONT_STEP);
  // 焦点可能正停在滑块上（paintOtherRange 会跳过聚焦中的 input），这里直接把触发滚动的那条同步掉。
  if (input) input.value = String(Math.round(next * 100));
  commitPanelFont(next);
}

function clampRowHeight(v) {
  const n = Number(v);
  if (!Number.isFinite(n)) return DEFAULT_ROW_HEIGHT;
  const c = Math.max(ROW_HEIGHT_MIN, Math.min(ROW_HEIGHT_MAX, n));
  return Math.round((c - ROW_HEIGHT_MIN) / ROW_HEIGHT_STEP) * ROW_HEIGHT_STEP + ROW_HEIGHT_MIN;
}
function rowHeightLabel(h) {
  const n = clampRowHeight(h);
  if (n <= 28) return '紧凑';
  if (n <= 32) return '标准';
  if (n <= 38) return '宽松';
  if (n <= 46) return '很大';
  return '最大';
}
// 行高变大时字也跟着长，别只剩空行：32px 行高对应 12.5px 字，
// 每多 2px 行高约加 0.36px 字，范围 11.5–16.5px。面板字号再乘一层 --panel-font-scale。
function rowFontForHeight(h) {
  const px = 12.5 + (clampRowHeight(h) - 32) * 0.18;
  return Math.round(Math.max(11.5, Math.min(16.5, px)) * 10) / 10;
}
function refreshRowHeightRow() {
  paintOtherRange('rowHeight', listRowHeight, `${listRowHeight}px`);
}
// 只读应用：主进程广播 / 开机读档走这里，不回写，避免广播环。
function applyRowHeightValue(h) {
  listRowHeight = clampRowHeight(h);
  document.documentElement.style.setProperty('--list-row-h', `${listRowHeight}px`);
  document.documentElement.style.setProperty('--list-row-font', `${rowFontForHeight(listRowHeight)}px`);
  refreshRowHeightRow();
  try { updateOtherEditor(); } catch { /* 初始化早期还没建清单 */ }
}
function previewRowHeight(h) {
  applyRowHeightValue(h);
  api.previewRowHeight?.(listRowHeight)?.catch?.(() => {});
}
function commitRowHeight(h) {
  applyRowHeightValue(h);
  api.setRowHeight?.(listRowHeight)
    .then((r) => { if (r && r.ok === false) flash('行高没存上：请完全重启后再试', 'warn'); })
    .catch(() => flash('行高没存上', 'warn'));
}
function stepRowHeightByWheel(e, base = listRowHeight, input = null) {
  if (!e) return;
  e.preventDefault();
  e.stopPropagation();
  const dir = Number(e.deltaY) < 0 ? 1 : -1;
  const next = clampRowHeight(Number(base) + dir * ROW_HEIGHT_STEP);
  if (input) input.value = String(next);
  commitRowHeight(next);
}

function initTheme() {
  applyTheme(DEFAULT_THEME);
  api.getTheme?.().then((t) => applyTheme(String(t))).catch(() => {});
  api.onTheme?.((t) => applyTheme(String(t)));

  // 2026-12-03 21:00：面板字号。渲染层写 --panel-font-scale 让文字变大（窗口不动）；
  // 广播让一个面板改档、其它面板同步刷新。
  api.getPanelFont?.().then((z) => applyPanelFontValue(z)).catch(() => {});
  api.onPanelFont?.((z) => applyPanelFontValue(z));
  mountPanelFontSteps();

  // 2026-12-03：列表行高。先按默认画一帧，再读档；广播让一个面板改档、其它面板同步。
  applyRowHeightValue(DEFAULT_ROW_HEIGHT);
  api.getRowHeight?.().then((h) => applyRowHeightValue(h)).catch(() => {});
  api.onRowHeight?.((h) => applyRowHeightValue(h));

  // 2026-12-03：面板置顶按钮。主进程按窗口 sender 判 kind，这里只读回状态画按钮。
  mountPanelTopBtn();
  api.getPanelTop?.().then((r) => { panelTopOn = !!(r && r.on); paintPanelTopBtn(); }).catch(() => {});

  // 兼容通道：外部（调试/旧链路）仍可要求展开「其他」；日常右键已改成只开信息卡。
  // 这条信号由主窗经主进程转过来（卡片窗是独立 window，跨窗发不到）。
  api.onShowOther?.(() => {
    closeSetOpt();
    showOtherMainView();
    updateOtherEditor();
    document.getElementById('otherEditor')?.classList.add('on');
  });

  // 信息卡上的「输出」：打开设备浮层由下方统一的设置行接线处理（data-setting="audioOut"）
  document.getElementById('audioOutClose')?.addEventListener('click', (e) => {
    e.stopPropagation();
    document.getElementById('audioOutEditor')?.classList.remove('on');
  });
  document.getElementById('audioOutTest')?.addEventListener('click', async (e) => {
    e.stopPropagation();
    // 试听：用当前选中的设备念一句固定口令，并读回放音端的真实 setSinkId 回执。
    // 点按钮的是卡片窗，真正出声的是圆标窗，所以回执走 localStorage 时间戳跨窗传递。
    const probeAt = Date.now();
    lastSinkResult = null;
    try { localStorage.setItem('voiceProbeAt', String(probeAt)); localStorage.removeItem('voiceProbeResult'); } catch { /* 忽略 */ }
    const clearProbe = () => { try { localStorage.removeItem('voiceProbeAt'); } catch { /* 忽略 */ } };
    const finish = (s) => {
      clearProbe();
      if (!s) { flash('没收到播放回执：确认圆标窗开着、TTS 真的播了', 'bad'); return; }
      if (s.default) { flash('✓ 当前是系统默认：声音从电脑扬声器出来', 'ok'); return; }
      if (s.ok) { flash(`✓ 语音已进「${voiceSinkLabel || s.want || '所选设备'}」，看对应电平`, 'ok'); return; }
      flash(`✗ 没切到「${voiceSinkLabel || s.want || '所选设备'}」：${s.err || '设备没切过去'}。现在走系统默认，所以哪个通道都听得到`, 'bad');
    };
    const poll = () => {
      let s = null;
      try {
        const raw = localStorage.getItem('voiceProbeResult');
        const got = raw ? JSON.parse(raw) : null;
        if (got && Number(got.ts) >= probeAt) s = got;
      } catch { /* 等下一次 */ }
      if (s) { finish(s); return; }
      if (Date.now() - probeAt > 9000) { finish(null); return; }
      setTimeout(poll, 200);
    };
    try {
      const r = await api.sendAction?.('tts.speak', { text: '测试语音输出，能听到吗' }, `probe-${probeAt}`);
      if (r && r.ok === false) { clearProbe(); flash('合成没成功：' + (r.error || '未知'), 'bad'); return; }
      setTimeout(poll, 200);
    } catch {
      clearProbe();
      flash('试听失败', 'bad');
    }
  });

  // —— 设置：语音输出走专门浮层，「其他」走六项浮层，可选项再展开通用选项浮层 ——
  const setOptEditor = document.getElementById('setOptEditor');
  const setOptTitle = document.getElementById('setOptTitle');
  const setOptList = document.getElementById('setOptList');
  const otherEditor = document.getElementById('otherEditor');

  let setOptFromOther = false;   // 选项浮层是不是从「其他」里点进来的（右键要退回那里）

  closeSetOpt = () => {
    setOptEditor?.classList.remove('on');
  };
  closeOther = () => {
    otherEditor?.classList.remove('on');
  };
  function closeAudioOut() {
    document.getElementById('audioOutEditor')?.classList.remove('on');
  }
  function closeDialogueEditor() {
    const ed = document.getElementById('dialogueEditor');
    if (!ed || !ed.classList.contains('on')) return;
    ed.classList.remove('on');
    // 面板收起 → 桌面上的示例气泡也收掉。
    api.dialoguePreviewStop?.();
  }
  closeTeamVol = () => {
    document.getElementById('teamVolEditor')?.classList.remove('on');
  };
  // 右键退回菜单：选项浮层从「其他」进来的退回「其他」，其余浮层退回信息卡。
  // 划了词要复制时别收面板（跟全局右键同一条规矩）。
  backFromSetOpt = () => {
    closeSetOpt();
    if (setOptFromOther) {
      setOptFromOther = false;
      updateOtherEditor();
      otherEditor?.classList.add('on');
    }
  };
  for (const [id, back] of [
    ['setOptEditor', backFromSetOpt],
    ['otherEditor', () => { closeSetOpt(); otherBack(); }],
    // 2026-12-01：语音输出从「其他」一级清单点进来，右键退回「其他」
    ['audioOutEditor', () => { closeSetOpt(); closeAudioOut(); updateOtherEditor(); otherEditor?.classList.add('on'); }],
    // 对话框外观从「其他」一级清单点进来，右键退回「其他」
    ['dialogueEditor', () => { closeSetOpt(); closeDialogueEditor(); updateOtherEditor(); otherEditor?.classList.add('on'); }],
    // 名字浮层从「其他」一级清单点进来，右键退回「其他」
    ['nameEditor', () => { closeSetOpt(); closeNameEditor(); updateOtherEditor(); otherEditor?.classList.add('on'); }],
    // 队友音量入口仍在信息卡设置行（#teamVolBtn），右键收掉浮层就回到信息卡，别跳「其他」
    ['teamVolEditor', () => { closeSetOpt(); closeTeamVol(); }],
    // 添加音色向导：右键收掉向导，底下的音色列表/其他清单原样留着
    ['voiceAddEditor', () => { closeVoiceAdd(); }],
  ]) {
    document.getElementById(id)?.addEventListener('contextmenu', (e) => {
      if (!e.currentTarget.classList.contains('on')) return;
      // 输入栏右键留给系统原生菜单（复制/粘贴），不当成「返回上一步」。
      if (e.target instanceof Element && e.target.closest('input, textarea')) return;
      e.preventDefault();
      e.stopPropagation();
      if (hasTextSelection()) return;
      back();
    });
  }
  document.getElementById('setOptClose')?.addEventListener('click', (e) => {
    e.stopPropagation(); closeSetOpt();
  });
  document.getElementById('otherClose')?.addEventListener('click', (e) => {
    e.stopPropagation(); closeOther();
  });
  document.getElementById('dialogueEditorClose')?.addEventListener('click', (e) => {
    e.stopPropagation(); closeDialogueEditor();
  });

  // 「其他」浮层：七行状态 + 六瓣菜单合成一张连续清单（见 buildOtherRows）。
  // DOM 只建一次；菜单变了才按新花瓣重建，值由 updateOtherEditor 刷。
  buildOtherRows();
  updateOtherEditor();

  // 输入框下方三个切换按钮
  document.getElementById('mediaBtn')?.addEventListener('click', (e) => {
    e.stopPropagation();
    mediaPanelOpen = !mediaPanelOpen;
    // 用 hide 不用 off：off 会把「以后自动弹」的偏好永久关掉（2026-11-25 复核修）
    api.mediaPanel?.(mediaPanelOpen ? 'show' : 'hide')?.catch?.(() => {
      mediaPanelOpen = !mediaPanelOpen;   // 调用失败就回滚状态
    });
    updateToggleRow();
  });
  document.getElementById('raidCompanionBtn')?.addEventListener('click', (e) => {
    e.stopPropagation();
    const raw = String(view.metrics.get('raid.companion')?.value ?? '').trim();
    const on = raw && !['关', 'off', '0', 'false'].includes(raw);
    sendRaidMode(on ? 'off' : 'on');
  });
  document.getElementById('playCompanionBtn')?.addEventListener('click', (e) => {
    e.stopPropagation();
    const raw = String(view.metrics.get('play.companion')?.value ?? '').trim();
    const on = raw && !['关', 'off', '0', 'false'].includes(raw);
    sendPlayMode(on ? 'off' : 'on');
  });
  // 2026-12-06：大脑模型按钮已删，切换入口移到信息卡「大脑 / 模型」格（见 cardGrid 点击委托）。
  // 2026-11-27：完全权限开关。开要确认一次（中枢动作 danger:!on），关不用。
  document.getElementById('fullAccessBtn')?.addEventListener('click', (e) => {
    e.stopPropagation(); toggleFullAccess();
  });

  // 每个设置行的选项定义：{ label, on?, danger?, run() }
  // on 由刷新函数同步到按钮高亮；run 执行后收起浮层（状态回写靠既有 metric/主题回调）
  function optionsFor(setting) {
    if (setting === 'raid') {
      const m = view.metrics.get('raid.companion');
      const raw = String(m?.value ?? '').trim();
      const on = raw && !['关', 'off', '0', 'false'].includes(raw);
      return [
        { label: '开 · 盯着游戏画面自动喊', on: !!on, run: () => sendRaidMode('on') },
        { label: '关 · 不自言自语', on: !on, run: () => sendRaidMode('off') },
      ];
    }
    if (setting === 'files') {
      const v = String(view.metrics.get('files.mode')?.value ?? '').trim();
      const machine = v === '整机' || v === 'machine';
      return [
        { label: '工作区 · 只能改项目内', on: !machine, run: () => sendFilesMode('workspace') },
        { label: '整机 · 工作区外也能改', on: machine, danger: true, run: () => sendFilesMode('machine') },
      ];
    }
    if (setting === 'theme') {
      const cur = document.body.dataset.theme;
      return THEMES.map((t) => ({
        label: THEME_NAME[t] ?? t, on: t === cur,
        run: () => { applyTheme(t); api.setTheme?.(t); },
      }));
    }
    if (setting === 'panelFont') {
      return PANEL_FONT_LEVELS.map((z) => ({
        label: `${PANEL_FONT_NAME[z] ?? z} · ${Math.round(z * 100)}%`, on: z === panelFontZoom,
        run: () => commitPanelFont(z),   // 预设仍可点；滑块能落在任意 5% 步进值
      }));
    }
    if (setting === 'rowHeight') {
      return ROW_HEIGHT_LEVELS.map((h) => ({
        label: `${rowHeightLabel(h)} · ${h}px`, on: h === listRowHeight,
        run: () => commitRowHeight(h),   // 预设仍可点；滑块能落在任意 2px 步进值
      }));
    }
    if (setting === 'qqGroup') {
      // 2026-12-03：群白名单写入。默认只增不删；写入走 danger 动作 → 信息卡确认条。
      const raw = String(view.metrics.get('qq.groups')?.value ?? '').trim();
      const groups = raw && raw !== '无' ? raw.split(/[、,，\s]+/).filter(Boolean) : [];
      const opts = groups.length
        ? [{ groupTitle: '当前放行的群' }, ...groups.map((g) => ({ label: g, on: true, run: () => {} }))]
        : [{ label: '当前没加群', on: true, run: () => {} }];
      opts.push({ groupTitle: '— 添加 —' });
      opts.push({
        label: '＋ 把群号加进白名单（要确认）', danger: true,
        run: () => {
          // 2026-12-05 修：Electron 下原生 prompt 不弹窗，点了像没反应（浮层还先关了）。
          // 改主题化输入框，跟别的危险动作一套皮肤；取到群号后再走确认条。
          askInput('要放行哪个 QQ 群？填 5–12 位群号（不是私聊号）：', {
            title: '加群白名单', placeholder: '例如 123456789', okText: '下一步',
          }).then((id) => {
            if (id == null) return;   // 取消输入
            if (!/^\d{5,12}$/.test(id)) { flash('群号不对：要 5–12 位数字', 'bad'); return; }
            sendDangerAction('hub/qqAllowGroup', { groupId: id }, `把群 ${id} 加进白名单`);
          });
        },
      });
      return opts;
    }
    if (setting === 'media') {
      return [{ label: '打开播放面板', run: () => api.mediaPanel?.('show').catch(() => {}) }];
    }
    // 2026-12-03：本地游戏辅助脚本。启动会让脚本自己弹一次 UAC；
    // 停止是提权 taskkill（不带 /F，脚本能写回设置/还原窗口），也弹一次 UAC。
    if (setting === 'yaoye' || setting === 'keyflood') {
      const running = String(view.metrics.get(`gameScript.${setting}`)?.value ?? '') === '运行中';
      const call = (op) => {
        const p = op === 'stop' ? api.gameScriptStop?.(setting) : api.gameScriptStart?.(setting);
        Promise.resolve(p).then((r) => {
          if (!r) { flash('这条通道没接上，重启灵溪再试', 'bad'); return; }
          if (!r.ok) {
            flash(r.already ? (op === 'stop' ? '当前没在运行' : '已经在运行了') : `操作失败：${r.reason ?? '未知'}`, 'bad');
            return;
          }
          flash(`${r.label ?? setting}：${op === 'stop' ? '已请求关闭' : '已发出启动'}（UAC 弹窗请确认）`, 'ok');
          // 进程起来/退出有延迟，稍后拉一次权威状态刷新行值。
          setTimeout(() => api.gameScriptList?.().catch(() => {}), op === 'stop' ? 2200 : 3000);
        }).catch(() => flash('请求发不出去', 'bad'));
      };
      return running
        ? [{ label: '运行中 · 点此关闭（弹 UAC）', on: true, danger: true, run: () => call('stop') }]
        : [{ label: '未运行 · 点此启动（脚本会弹 UAC）', on: true, run: () => call('start') }];
    }
    // 2026-11-25：大脑模型预设 / QQ 通路 / TTS 音色 —— 候选由中枢广播的指标带过来，
    // 不在前端硬编码（配置里加预设、GSVI 加音色，界面自动跟上）。
    if (setting === 'brain') {
      let presets = [];
      try { presets = JSON.parse(String(view.metrics.get('brain.presets')?.value ?? '[]')); } catch { presets = []; }
      if (!Array.isArray(presets) || !presets.length) return [{ label: '模型列表读取中…', on: true, run: () => {} }];
      const cur = String(view.metrics.get('brain.preset')?.value ?? '').trim();
      return presets.map((p) => ({
        label: `${p.label ?? p.id}${p.model ? ` · ${p.model}` : ''}`,
        on: p.id === cur,
        run: () => sendBrainPreset(p.id),
      }));
    }
    if (setting === 'qqRoute') {
      const raw = String(view.metrics.get('qq.route')?.value ?? '').trim();
      const direct = /直连/.test(raw);
      return [
        { label: '直连中枢 · NapCat 直接连过来', on: direct, danger: true, run: () => sendQqRoute('direct') },
        { label: 'AstrBot 中转 · 走 AstrBot 桥', on: !direct, danger: true, run: () => sendQqRoute('astrbot') },
      ];
    }
    if (setting === 'ttsEngine') {
      const cur = String(view.metrics.get('voice.engine')?.value ?? '').trim();
      // 2026-11-26：Genie 已归档，不再提供切换入口（配置里 genie.enabled=false）
      return [
        { label: 'GSVI · 原音色（显存）', on: /GSVI/.test(cur), run: () => sendTtsEngine('gsvi') },
      ];
    }
    if (setting === 'voiceTone') {
      let voices = [];
      try { voices = JSON.parse(String(view.metrics.get('voice.voices')?.value ?? '[]')); } catch { voices = []; }
      const cur = String(view.metrics.get('voice.tone')?.value ?? '').trim();
      // 按中枢给的 group（模型版本/来源）分组：换组时插一条不可点的组标题。
      // 中枢已排好序，这里只管分段，不再自己猜版本。
      const opts = [];
      if (!Array.isArray(voices) || !voices.length) {
        opts.push({ label: '音色列表读取中…（不影响添加）', on: true, run: () => {} });
      } else {
        let lastGroup = null;
        for (const v of voices) {
          const g = String(v.group ?? '').trim();
          if (g && g !== lastGroup) { opts.push({ groupTitle: g }); lastGroup = g; }
          const label = v.label ?? v.id;
          const id = String(v.id ?? '').trim();
          // 2026-12-04：所有音色都可删（含底模/自训/社区），都走危险动作确认条。
          // 中枢会把删掉的条目留底到 voices.removed.json。
          opts.push({
            label,
            on: label === cur,
            del: id,
            run: () => sendVoiceTone(id === 'reference' ? '' : id),
          });
        }
      }
      // 2026-12-03：添加入口不能跟着列表一起消失（中枢还没连上也要能加）。
      opts.push({ groupTitle: '— 自定义 —' });
      opts.push({
        label: '＋ 添加音色（选本地权重）',
        run: () => openVoiceAddWizard(),
      });
      return opts;
    }
    return [];
  }

  // 2026-12-03 12:27 添加音色两步向导：先弹窗起名字/逐字稿，再按格式逐个选文件。
  // 旧的一次多选入口保留在 preload/main（api.pickVoiceFiles），这里不再直接用。
  let voiceAddDraft = null;
  function closeVoiceAdd() { document.getElementById('voiceAddEditor')?.classList.remove('on'); }
  function showVoiceAddStep(step) {
    const s1 = document.getElementById('voiceAddStep1');
    const s2 = document.getElementById('voiceAddStep2');
    if (s1) s1.hidden = step !== 1;
    if (s2) s2.hidden = step !== 2;
    const title = document.getElementById('voiceAddTitle');
    if (title) title.textContent = `添加音色 · ${step}/2`;
  }
  function openVoiceAddWizard() {
    voiceAddDraft = { label: '', promptText: '', gpt: '', sovits: '', wav: '' };
    const name = document.getElementById('voiceAddName');
    const prompt = document.getElementById('voiceAddPrompt');
    if (name) name.value = '';
    if (prompt) prompt.value = '';
    for (const id of ['vaGptPath', 'vaSovitsPath', 'vaWavPath']) {
      const el = document.getElementById(id);
      if (el) el.textContent = '未选';
    }
    const ok = document.getElementById('voiceAddOk');
    if (ok) ok.disabled = true;
    showVoiceAddStep(1);
    document.getElementById('voiceAddEditor')?.classList.add('on');
    setTimeout(() => name?.focus(), 0);
  }
  async function pickVoiceOne(kind) {
    const r = await api.pickVoiceFile?.(kind);
    if (!r?.ok) {
      if (!r?.canceled) flash(`选文件没成：${r?.reason ?? '主进程没接上'}`, 'bad');
      return;
    }
    if (!r.path) return;
    if (!voiceAddDraft) voiceAddDraft = { label: '', promptText: '', gpt: '', sovits: '', wav: '' };
    voiceAddDraft[kind] = r.path;
    const id = { gpt: 'vaGptPath', sovits: 'vaSovitsPath', wav: 'vaWavPath' }[kind];
    const el = id && document.getElementById(id);
    if (el) el.textContent = r.path.split(/[\\/]/).pop() || r.path;
    const ok = document.getElementById('voiceAddOk');
    if (ok) ok.disabled = !(voiceAddDraft.gpt && voiceAddDraft.sovits && voiceAddDraft.wav);
  }
  async function submitVoiceAdd() {
    const d = voiceAddDraft;
    if (!d?.label || !d.gpt || !d.sovits || !d.wav) return;
    // 2026-12-03 13:47：逐字稿挪到第 2 步，提交时才从 textarea 读（第 1 步已无此框）。
    d.promptText = String(document.getElementById('voiceAddPrompt')?.value ?? '').trim().slice(0, 200);
    const id = `custom-${Date.now().toString(36)}`;
    flash('正在添加音色…');
    const cid = crypto.randomUUID?.() ?? `addvoice-${Date.now()}`;
    try {
      const r = await api.sendAction?.('hub/addVoice', {
        id, label: d.label, group: 'V2 · 自定义导入',
        gpt: d.gpt, sovits: d.sovits,
        reference: { wav: d.wav, promptText: d.promptText },
      }, cid);
      if (!r?.ok) { flash(`添加失败：${r?.reason ?? r?.error ?? '中枢没连上'}`, 'bad'); return; }
      closeVoiceAdd();
      flash(`音色「${r.label ?? d.label}」已添加并切过去`, 'ok');
    } catch (e) {
      flash(`添加音色发不出去：${e?.message ?? e}`, 'bad');
    }
  }
  document.getElementById('voiceAddClose')?.addEventListener('click', (e) => { e.stopPropagation(); closeVoiceAdd(); });
  document.getElementById('voiceAddNext')?.addEventListener('click', (e) => {
    e.stopPropagation();
    const label = String(document.getElementById('voiceAddName')?.value ?? '').trim().slice(0, 24);
    if (!label) { flash('先给这个音色起个名字', 'warn'); return; }
    if (!voiceAddDraft) voiceAddDraft = { label: '', promptText: '', gpt: '', sovits: '', wav: '' };
    voiceAddDraft.label = label;
    // 逐字稿已移到第 2 步，这里不再读；提交时统一取。
    showVoiceAddStep(2);
  });
  document.getElementById('voiceAddPrev')?.addEventListener('click', (e) => { e.stopPropagation(); showVoiceAddStep(1); });
  for (const b of document.querySelectorAll('#voiceAddEditor [data-pick]')) {
    b.addEventListener('click', (e) => { e.stopPropagation(); pickVoiceOne(b.dataset.pick); });
  }
  document.getElementById('voiceAddOk')?.addEventListener('click', (e) => { e.stopPropagation(); submitVoiceAdd(); });

  function sendRaidMode(mode) {
    const cid = crypto.randomUUID?.() ?? `raid-${Date.now()}`;
    api.sendAction?.('hub/raidCompanion', { mode }, cid)
      .then((r) => { if (!r?.ok) flash(`陪玩开关没成：${r?.reason ?? r?.error ?? '中枢没连上'}`, 'bad'); })
      .catch(() => flash('陪玩开关发不出去', 'bad'));
  }
  function sendPlayMode(mode) {
    const cid = crypto.randomUUID?.() ?? `play-${Date.now()}`;
    api.sendAction?.('hub/playCompanion', { mode }, cid)
      .then((r) => { if (!r?.ok) flash(`解说陪玩没成：${r?.reason ?? r?.error ?? '中枢没连上'}`, 'bad'); })
      .catch(() => flash('解说陪玩发不出去', 'bad'));
  }
  // 2026-11-25 复核修：danger 动作必须登记 pendingAction。
  // applyActionEvent 只认登记过的 cid —— 不登记的话中枢虽然进了 confirming，
  // 壳既不画确认条也不设 confirmCid，60 秒后被中枢自己取消（文件权限 / QQ 通路就是这么坏的）。
  function sendDangerAction(actionId, payload, label) {
    const cid = crypto.randomUUID?.() ?? `a-${Date.now()}`;
    pendingAction = { cid, label };
    confirmCid = null;
    api.sendAction?.(actionId, payload ?? {}, cid)
      .then((r) => { if (!r?.ok) { pendingAction = null; flash(`发不出去：${r?.reason ?? '中枢没连上'}`, 'bad'); } })
      .catch(() => { pendingAction = null; flash('发不出去', 'bad'); });
    flash(`已发出：${label}`);
  }
  function sendFilesMode(mode) {
    // 危险动作：中枢会排一次确认，确认条由壳渲染（见 sendDangerAction）
    sendDangerAction('hub/filesMode', { mode }, mode === 'machine' ? '切到整机权限' : '切回工作区权限');
  }
  // 显存/内存按钮：开着→恢复（非危险）；关着→让出显存（危险，走确认条）。
  // 2026-12-03 修：原来走 workbench.game_on/off，必须先开大肥鱼工作台 + 启用 workbench
  // 适配器；本机两者都没有，中枢白名单里没这条动作，点了直接「没有适配器声明动作」。
  // 改走语音适配器一直在线的 tts.unloadModel / tts.loadModel —— 它们本来就是
  // 「落游戏态 + 关/拉 9882」的本地实现，效果一样，不依赖工作台。
  document.getElementById('gameModeBtn')?.addEventListener('click', (e) => {
    e.stopPropagation();
    if (gameModeOn()) {
      const cid = crypto.randomUUID?.() ?? `game-off-${Date.now()}`;
      api.sendAction?.('tts.loadModel', {}, cid)
        .then((r) => {
          if (!r?.ok) { flash(`恢复失败：${r?.reason ?? r?.error ?? '中枢没连上'}`, 'bad'); return; }
          flash('正在拉起语音程序，显存/内存占用会恢复', 'ok');
        })
        .catch(() => flash('恢复请求发不出去', 'bad'));
    } else {
      sendDangerAction('tts.unloadModel', {}, '让出显存（打游戏模式）');
    }
  });
  function sendBrainPreset(preset) {
    const cid = crypto.randomUUID?.() ?? `brain-${Date.now()}`;
    api.sendAction?.('hub/switchBrain', { preset }, cid)
      .then((r) => { if (!r?.ok) flash(`换模型没成：${r?.reason ?? r?.error ?? '中枢没连上'}`, 'bad'); })
      .catch(() => flash('换模型发不出去', 'bad'));
  }
  function sendQqRoute(route) {
    // 危险动作：中枢会排一次确认（切通路要重启 NapCat，QQ 会短暂掉线）
    sendDangerAction('hub/switchQqRoute', { route }, route === 'direct' ? '切到直连' : '切到 AstrBot 中转');
  }
  function sendVoiceTone(voice) {
    const cid = crypto.randomUUID?.() ?? `voice-${Date.now()}`;
    api.sendAction?.('hub/switchVoice', { voice }, cid)
      .then((r) => { if (!r?.ok) flash(`换音色没成：${r?.reason ?? r?.error ?? '中枢没连上'}`, 'bad'); })
      .catch(() => flash('换音色发不出去', 'bad'));
  }
  function sendTtsEngine(provider) {
    const cid = crypto.randomUUID?.() ?? `engine-${Date.now()}`;
    api.sendAction?.('hub/switchTtsProvider', { provider }, cid)
      .then((r) => { if (!r?.ok) flash(`换语音引擎没成：${r?.reason ?? r?.error ?? '中枢没连上'}`, 'bad'); })
      .catch(() => flash('换语音引擎发不出去', 'bad'));
  }

  openSetOpt = (setting, title, fromOther = false) => {
    if (!setOptEditor || !setOptList) return;
    setOptFromOther = !!fromOther;
    const opts = optionsFor(setting);
    if (!opts.length) return;
    setOptTitle.textContent = title;
    setOptList.textContent = '';
    for (const o of opts) {
      // 分组小标题（音色浮层用）：纯展示，不可点，不占「当前项」高亮。
      if (o.groupTitle) {
        const g = document.createElement('div');
        g.className = 'opt-group';
        g.textContent = o.groupTitle;
        setOptList.appendChild(g);
        continue;
      }
      const b = document.createElement('button');
      b.type = 'button';
      b.textContent = o.label + (o.danger ? ' ⚠' : '');
      if (o.on) b.classList.add('on');
      b.addEventListener('click', (e) => {
        e.stopPropagation();
        closeSetOpt();
        o.run();
      });
      // 2026-12-03 音色：自定义音色右侧挂「删」，不可逆 → 走危险动作确认条，确认后才真删。
      if (o.del) {
        const row = document.createElement('div');
        row.className = 'opt-row';
        const del = document.createElement('button');
        del.type = 'button';
        del.className = 'opt-del';
        del.textContent = '删';
        del.title = `删除音色「${o.label}」：权重和参考音一起删，条目留底可手工恢复，需要确认`;
        del.addEventListener('click', (e) => {
          e.stopPropagation();
          closeSetOpt();
          sendDangerAction('hub/deleteVoice', { id: o.del }, `删除音色「${o.label}」（权重一起删）`);
        });
        row.append(b, del);
        setOptList.appendChild(row);
      } else {
        setOptList.appendChild(b);
      }
    }
    setOptEditor.classList.add('on');
  };

  document.getElementById('cardSettings')?.addEventListener('click', (e) => {
    const row = e.target.closest('.cell.setting[data-setting]');
    if (!row) return;
    const s = row.dataset.setting;
    e.stopPropagation();
    if (s === 'audioOut') { closeOther(); closeTeamVol(); openAudioOutEditor(); return; }
    if (s === 'dialogue') { closeOther(); closeSetOpt(); closeAudioOut(); openDialogueEditor(); return; }
    if (s === 'teamVol') { closeOther(); closeSetOpt(); closeAudioOut(); openTeamVolEditor(); return; }
    if (s === 'other') { closeSetOpt(); closeTeamVol(); showOtherMainView(); updateOtherEditor(); otherEditor?.classList.add('on'); return; }
  });

  // —— F3：按住直接停止播报 ——
  // 2026-11-26 他最终定的样式：不做断点、不续播。按住 F3 就停当前语音并清空队列；
  // 想回看之前说过什么，用面板的上下翻历史。不弹打字栏、不录音。
  api.onVoiceStart?.(() => stopSpeaking());
  api.onTtsStop?.(() => stopSpeaking());

  // —— ① P1（2026-11-28）：音频输入会话 ——
  // 显式 start/stop，不常驻、不偷录；F3 仍是「停播」语义，绝不在这里自动开麦。
  // 逐帧 PCM 交给订阅者（将来 P2 的确认闸门 / 拉流、P4 的流式 ASR 都接这条）。
  // 真机验收：控制台 LingxiAudio.start() → 采 60s → LingxiAudio.stats() → LingxiAudio.stop()
  let audioInput = null;
  let audioOff = null;
  const audioSubs = new Set();
  function startAudioCapture() {
    if (audioInput?.state === 'running') return Promise.resolve(false);
    const AS = window.AudioSource;
    if (!AS?.createMicrophoneSource) return Promise.resolve(false);
    audioInput = AS.createMicrophoneSource({
      onError: (msg) => { try { flash(`音频采集：${msg}`, 'warn'); } catch { /* UI 没就绪 */ } },
    });
    audioOff = audioInput.onPCM((frame) => {
      for (const cb of audioSubs) { try { cb(frame); } catch { /* 订阅者自己负责 */ } }
    });
    return audioInput.start().then((ok) => {
      if (ok) try { flash('开始采集（16k/mono PCM）', 'ok'); } catch { /* UI 没就绪 */ }
      return ok;
    });
  }
  async function stopAudioCapture() {
    audioOff?.(); audioOff = null;
    const s = audioInput; audioInput = null;
    return s ? s.stop() : true;
  }
  window.LingxiAudio = Object.freeze({
    start: startAudioCapture,
    stop: stopAudioCapture,
    stats: () => audioInput?.stats?.() ?? null,
    onPCM(cb) {
      if (typeof cb !== 'function') return () => {};
      audioSubs.add(cb);
      return () => audioSubs.delete(cb);
    },
  });
  // —— 语音转文字（2026-11-28）——
  // 点一下开麦，再点一下停并转写；结果只填输入框，不自动发送。
  // 不碰 F3（它是停播）、不常驻监听；60 秒上限，关对话面板自动收尾。
  const asrBtn = document.getElementById('asrBtn');
  const micBtn = document.getElementById('chatMicBtn');
  let asrRecording = false, asrBusy = false, asrOff = null, asrFrames = [];
  let micRecording = false, micBusy = false, micOff = null, micFrames = [];
  const ASR_MAX_FRAMES = 240;   // 16k / 4096 samples 一帧 ≈ 60s
  // 两条语音链路共用同一个麦克风，任何一条在录音/识别时另一条都必须按不动。
  function paintMicBtn() {
    if (!micBtn) return;
    micBtn.classList.toggle('recording', micRecording);
    micBtn.disabled = asrBusy || asrRecording || micBusy;
    const label = micBtn.querySelector('.mic-label');
    if (label) label.textContent = micBusy ? '识别中…' : micRecording ? '停止并发送' : '听我说';
  }
  function paintAsrBtn() {
    if (!asrBtn) return;
    asrBtn.classList.toggle('recording', asrRecording);
    asrBtn.disabled = asrBusy || micBusy || micRecording;
    asrBtn.textContent = asrBusy ? '转写中…' : asrRecording ? '停止录音' : '转文字';
    paintMicBtn();
  }
  async function toggleVoiceToText() {
    if (asrBusy || micBusy || micRecording || !asrBtn) return;
    if (asrRecording) {
      asrRecording = false;
      asrOff?.(); asrOff = null;
      const frames = asrFrames; asrFrames = [];
      await stopAudioCapture();
      paintAsrBtn();
      if (!frames.length) { flash('没采到声音', 'warn'); return; }
      asrBusy = true; paintAsrBtn();
      try {
        const PW = window.PcmWav;
        if (!PW) throw new Error('WAV 编码器没加载');
        const audio = PW.toBase64(PW.encodeWav(frames));
        const r = await api.transcribeAudio?.(audio, 'wav');
        if (!r?.ok) throw new Error(r?.reason ?? '转写失败');
        if (!r.text) { flash('没听清，再说一遍', 'warn'); return; }
        const input = document.getElementById('chatInput');
        if (!input) throw new Error('输入框不在');
        input.value = (input.value ? input.value + ' ' : '') + r.text;
        input.focus();
        input.setSelectionRange(input.value.length, input.value.length);
        flash('已转成文字，确认后发送', 'ok');
      } catch (err) {
        flash(`语音转文字失败：${String(err?.message ?? err)}`, 'warn');
      } finally {
        asrBusy = false; paintAsrBtn();
      }
      return;
    }
    asrFrames = [];
    const ok = await startAudioCapture();
    if (!ok) { flash('开麦失败，检查麦克风权限', 'warn'); return; }
    asrOff = LingxiAudio.onPCM((frame) => {
      if (asrFrames.length < ASR_MAX_FRAMES) asrFrames.push(frame.pcm);
    });
    asrRecording = true; paintAsrBtn();
    flash('正在听…再点一次结束（最多 60 秒）', 'ok');
  }
  asrBtn?.addEventListener('click', (e) => { e.stopPropagation(); toggleVoiceToText(); });
  // 暴露给顶层 closeChat()：关面板即停麦，不把局部变量泄漏到模块作用域。
  stopAsrOnPanelClose = () => { if (asrRecording && !asrBusy) toggleVoiceToText(); };

  // —— 麦克风「听我说」（2026-12-02）——
  // 和「转文字」不同的只有最后一步：识别完直接 sendVoiceText 交给灵溪思考/回答，
  // 不用再按发送。显式开麦、再点结束，60 秒上限，同样不常驻监听。
  function cancelMicRecording() {
    if (!micRecording) return;
    micRecording = false;
    micOff?.(); micOff = null;
    micFrames = [];
    void stopAudioCapture();
    paintAsrBtn();
  }
  async function toggleSpeakToLingxi() {
    if (micBusy || asrBusy || asrRecording || !micBtn) return;
    if (micRecording) {
      micRecording = false;
      micOff?.(); micOff = null;
      const frames = micFrames; micFrames = [];
      await stopAudioCapture();
      paintAsrBtn();
      if (!frames.length) { flash('没采到声音', 'warn'); return; }
      micBusy = true; paintAsrBtn();
      try {
        const PW = window.PcmWav;
        if (!PW) throw new Error('WAV 编码器没加载');
        const audio = PW.toBase64(PW.encodeWav(frames));
        const r = await api.transcribeAudio?.(audio, 'wav');
        if (!r?.ok) throw new Error(r?.reason ?? '转写失败');
        if (!r.text) { flash('没听清，再说一遍', 'warn'); return; }
        if (sendVoiceText(r.text)) flash('灵溪听到了，正在想…', 'ok');
        else flash('灵溪这边没接上，话没发出去', 'warn');
      } catch (err) {
        flash(`听我说失败：${String(err?.message ?? err)}`, 'warn');
      } finally {
        micBusy = false; paintAsrBtn();
      }
      return;
    }
    micFrames = [];
    const ok = await startAudioCapture();
    if (!ok) { flash('开麦失败，检查麦克风权限', 'warn'); return; }
    micOff = LingxiAudio.onPCM((frame) => {
      if (micFrames.length < ASR_MAX_FRAMES) micFrames.push(frame.pcm);
    });
    micRecording = true; paintAsrBtn();
    flash('在听你说的…再点一次发给灵溪（最多 60 秒）', 'ok');
  }
  micBtn?.addEventListener('click', (e) => { e.stopPropagation(); toggleSpeakToLingxi(); });
  stopMicOnPanelClose = () => { if (micRecording && !micBusy) cancelMicRecording(); };

  // —— 唤醒词（2026-12-05）——
  // 喊一声「灵溪」→ 停播 + 亮起 + 自动开麦进倾听态 → VAD 断句 → 转文字填框（不自动发送）。
  // 默认关闭（config.voice.wakeWord.enabled），明确打开才常驻采麦；配置改了下次启动生效。
  // 常驻期只做本地判定：静音不攒帧、有声才送本机 asr:transcribe，音频不落盘不上传。
  // 不碰 F3（硬停）和 asrBtn/micBtn 的原语义 —— 它们是显式按钮，唤醒只是多一个入口。
  const WK = window.WakeWord;
  const VAD = window.Vad;
  const PW = window.PcmWav;
  let wakeCfg = null;
  let wakeDetector = null;
  let wakeSource = null;        // 独立麦克风会话（不占 LingxiAudio 的 audioInput）
  let wakeFrameOff = null;
  let wakeFrames = [];
  let wakeLastVoiceAt = 0;
  let wakeBusy = false;         // 正在送转写，别叠第二份
  let wakeVad = null;           // 倾听态断句
  let wakeVadOff = null;
  let wakeListenTimer = null;   // 倾听态超时兜底
  let wakeResumeTimer = null;   // 收尾后恢复唤醒监听
  let wakeArmed = true;
  const WAKE_FRAME_MS = 256;    // 16k / 4096 samples 一帧

  function wakeLog(msg) { try { console.log('[wake]', msg); } catch {} }

  // 攒的一段有声 PCM → 本机转写 → 喂判定器（feedOnce 用时长当二次确认）
  async function wakeFlushSegment() {
    if (wakeBusy || !wakeFrames.length) return;
    const frames = wakeFrames; wakeFrames = [];
    const durationMs = frames.length * WAKE_FRAME_MS;
    if (durationMs < 600) return;   // 太短（咳嗽/按键）不值得送
    wakeBusy = true;
    try {
      if (!PW) throw new Error('PcmWav 没加载');
      const audio = PW.toBase64(PW.encodeWav(frames));
      const r = await api.transcribeAudio?.(audio, 'wav');
      const text = r?.ok ? String(r.text || '') : '';
      wakeLog(`识别="${text}" 时长=${durationMs}ms`);
      if (text && wakeDetector) wakeDetector.feedOnce(text, durationMs);
    } catch (err) {
      wakeLog('转写失败 ' + (err?.message ?? err));
    } finally {
      wakeBusy = false;
    }
  }

  // 倾听态：VAD 断句 → 自动结束录音（复用转文字链路，结果填框不自动发）
  function disarmWakeVad() {
    wakeVadOff?.(); wakeVadOff = null;
    try { wakeVad?.end?.(); } catch {}
    wakeVad = null;
  }
  function armWakeVad() {
    disarmWakeVad();
    if (!VAD) return;
    wakeVad = VAD.createVad({
      silenceMs: 700,
      minSpeechMs: 250,
      onUtterance: () => {
        wakeLog('VAD 断句，收尾转写');
        disarmWakeVad();
        clearTimeout(wakeListenTimer);
        if (asrRecording) void toggleVoiceToText();   // 停录音 → 转写填框
        scheduleWakeResume(900);
      },
    });
    wakeVadOff = LingxiAudio.onPCM((frame) => { if (wakeVad) wakeVad.feed(frame.pcm); });
  }

  // 唤醒命中：停播（F3 同款硬停）+ 亮起 + 自动开麦 + 超时兜底
  async function wakeOnHit(e) {
    wakeLog('命中 ' + e.word);
    stopSpeaking();                                  // 她正在说的话立刻停
    try { api.setPassthrough?.(false); } catch {}     // 取消穿透，让她能点
    flash('灵溪在听，你说…', 'ok');
    wakeDetector?.setArmed(false);                   // 倾听期不再检测唤醒词
    await stopWakeListening();                       // 先真正让出麦克风，再开倾听会话
    if (!asrRecording && !asrBusy && !micRecording && !micBusy) void toggleVoiceToText();
    armWakeVad();
    clearTimeout(wakeListenTimer);
    wakeListenTimer = setTimeout(() => {
      wakeLog('倾听超时，退回待机');
      disarmWakeVad();
      if (asrRecording) void toggleVoiceToText();
      scheduleWakeResume(900);
    }, wakeCfg?.listenMs || 30000);
  }

  async function stopWakeListening() {
    wakeFrameOff?.(); wakeFrameOff = null;
    const s = wakeSource; wakeSource = null;
    wakeFrames = [];
    try { await s?.stop?.(); } catch {}
  }
  function scheduleWakeResume(delay = 900) {
    clearTimeout(wakeResumeTimer);
    wakeResumeTimer = setTimeout(() => {
      wakeDetector?.reset();       // 清冷却，允许下一次唤醒
      wakeDetector?.setArmed(true);
      void startWakeListening();
    }, delay);
  }
  async function startWakeListening() {
    if (!wakeCfg?.enabled || !wakeArmed || !wakeDetector || wakeSource) return false;
    if (!window.AudioSource?.createMicrophoneSource) { wakeLog('AudioSource 没加载'); return false; }
    wakeFrames = []; wakeLastVoiceAt = Date.now();
    wakeSource = window.AudioSource.createMicrophoneSource({
      onError: (msg) => wakeLog('采集：' + msg),
    });
    const ok = await wakeSource.start();
    if (!ok) { wakeSource = null; flash('唤醒词开麦失败，检查麦克风权限', 'warn'); return false; }
    wakeFrameOff = wakeSource.onPCM((frame) => {
      if (wakeBusy || !wakeDetector?.armed) return;
      const rms = VAD?.rms?.(frame.pcm) ?? 0;
      const t = Date.now();
      if (rms >= (wakeCfg.silenceRms || 120)) {
        if (!wakeFrames.length) wakeLastVoiceAt = t;
        wakeFrames.push(frame.pcm);
        if (wakeFrames.length * WAKE_FRAME_MS >= (wakeCfg.maxWaitMs || 6000)) void wakeFlushSegment();
      } else if (wakeFrames.length && t - wakeLastVoiceAt >= 500) {
        void wakeFlushSegment();   // 静音 500ms = 一句说完，送检
      }
    });
    wakeLog('唤醒监听已开（词=' + (wakeCfg.words || []).join('/') + '）');
    return true;
  }

  // 启动：配置打开才常驻采麦；关面板时收尾，避免关了还在听
  (async () => {
    try {
      const cfg = await api.getWakeConfig?.();
      if (!cfg?.ok || !cfg.enabled) { wakeLog('未启用（voice.wakeWord.enabled=false）'); return; }
      wakeCfg = cfg;
      wakeDetector = WK?.createWakeWord?.({
        words: cfg.words,
        confirmMs: cfg.confirmMs,
        cooldownMs: cfg.cooldownMs,
        onWake: wakeOnHit,
      });
      if (!wakeDetector) { wakeLog('WakeWord 模块没加载'); return; }
      await startWakeListening();
    } catch (err) { wakeLog('启动失败 ' + (err?.message ?? err)); }
  })();
  const prevStopAsr = stopAsrOnPanelClose;
  stopAsrOnPanelClose = () => {
    try { prevStopAsr?.(); } catch {}
    if (!wakeSource) return;   // 只在「唤醒监听态」收尾；倾听态由 VAD/超时负责
    void stopWakeListening();
  };
}

const R = 32;
const EXIT = R + 14;   // 放大一点，避免边界抖动
const DRAG_IDLE_MS = 1500;
const CLICK_SLOP = 4;

// 径向盘几何：**全部来自中枢下发的 menuMeta**（没有就用 taxonomy 的兜底）
// 瓣数不限（壳按 360/N 分角），半径和每瓣上限同样可调 —— §13.1 的「预留字段」
const TAX = window.Taxonomy ?? {
  fallbackStyle: 'radial',
  fallbackItemsPerPetal: 8,
  fallbackLayout: { rIn: 118, rOut: 300 },
  fallbackPetals: [{ id: 'more', label: '更多', order: 10 }],
};

let PETALS = TAX.fallbackPetals.slice();
let R_IN = TAX.fallbackLayout.rIn;
let R_OUT = TAX.fallbackLayout.rOut;
let ITEMS_CAP = TAX.fallbackItemsPerPetal;
let MENU_STYLE = TAX.fallbackStyle;
let NODES = TAX.fallbackNodes; // 星座/树用；radial/magic 忽略
let STEP = 360 / PETALS.length;
let START_DEG = -90 - STEP / 2;

// 用户自己摆的布局（壳本地 userData）；有它就用它，没有就用中枢下发的
let userContainers = null;
let META = null;

function refreshContainers() {
  const boxes = (userContainers && userContainers.length)
    ? userContainers
    : (META?.containers?.length
        ? META.containers
        : ((META?.petals ?? []).length
            ? META.petals.map((p) => ({ ...p, accepts: [p.id] }))
            : TAX.fallbackPetals.map((p) => ({ ...p, accepts: [p.id] }))));
  PETALS = boxes
    .map((c) => ({ id: c.id, label: c.label ?? c.id, order: c.order ?? 100, accepts: c.accepts ?? [c.id] }))
    .sort((a, b) => a.order - b.order);
  STEP = 360 / PETALS.length;
  START_DEG = -90 - STEP / 2;
}

// 盘画在 SVG 里，viewBox 跟着窗口走：窗口多大，坐标系就多大（图标长大时窗口会变大）
let CX = 350;
let CY = 350;

function syncViewBox() {
  const w = Math.max(240, window.innerWidth || 700);
  const h = Math.max(240, window.innerHeight || 700);
  ringSvg.setAttribute('viewBox', `0 0 ${w} ${h}`);
  CX = w / 2;
  CY = h / 2;
}

// 盘与图标**解耦**（2026-11-12 他明确）：盘永远按中枢下发的半径画，图标自己放大、浮在盘心上面。
// 所以这里只把半径复位成本配置值，不跟 DOT_SCALE 联动。
function refreshRingRadii() {
  R_IN = META?.layout?.rIn ?? TAX.fallbackLayout.rIn;
  R_OUT = META?.layout?.rOut ?? TAX.fallbackLayout.rOut;
}

// 2026-12-02：换图标统一入口 —— 信息卡头像与「其他 → 桌面 → 换图标」共用，
// 都落 appearance:pick（选图 → 裁剪 → 写 appearance.json → 推 dot-image 实时换圆标/头像）。
function pickIcon() {
  api.pickIcon?.().then((r) => {
    if (r?.crop) { flash('在裁剪窗里摆好，点「用这张」'); return; }
    if (r?.ok) flash('图标换好了', 'ok');
    else if (!r?.canceled) flash('没换成', 'bad');
  }).catch(() => flash('没换成', 'bad'));
}
// 信息卡头像 = 桌面图标缩略图，点一下就走同一条换图标链路。
document.getElementById('cardAvatar')?.addEventListener('click', (e) => {
  e.stopPropagation();
  pickIcon();
});
document.getElementById('cardAvatar')?.addEventListener('keydown', (e) => {
  if (e.key !== 'Enter' && e.key !== ' ') return;
  e.preventDefault();
  e.stopPropagation();
  pickIcon();
});
// 「跟他说」头部头像 = 同一张桌面图标缩略图，点击也走同一条换图标链路。
document.getElementById('chatPeerAvatar')?.addEventListener('click', (e) => {
  e.stopPropagation();
  pickIcon();
});
document.getElementById('chatPeerAvatar')?.addEventListener('keydown', (e) => {
  if (e.key !== 'Enter' && e.key !== ' ') return;
  e.preventDefault();
  e.stopPropagation();
  pickIcon();
});

// 壳本地菜单（kind 只能是 C 或 L，§13.1）
// 2026-11-24 整理：按用途重排归属，删掉重复/不需要的项（项的处理函数都保留，只是盘上不显示了）
// 开机自启这一项要显示当前状态，所以单独拎出来当对象引用（标签会变）
const AUTOSTART_ITEM = { id: 'local.autostart', petal: 'desktop', label: '开机自启', kind: 'L', order: 35 };
// 播放面板开关：关掉之后不再自动弹，得从这儿重新打开（2026-11-18 他要求）
const MEDIA_PANEL_ITEM = { id: 'local.mediaPanel', petal: 'voice', label: '播放面板', kind: 'L', order: 20 };
const LOCAL_MENU = {
  // 2026-11-24：「跟她聊」瓣（含「跟她说话」）从盘上撤掉；聊天走 QQ/托盘入口，处理器保留
  // 桌面：开机自启 / 换图标（2026-11-24：「摆菜单」从盘上撤掉，编辑器入口保留在别处）
  desktop: [
    AUTOSTART_ITEM,
    // 借鉴 NagaAgent 悬浮球四态切换：复用灵溪现有 collapsed/card/chat/ring，点一下切下一态。
    { id: 'local.cycleMode', petal: 'desktop', label: '切换形态', kind: 'L', order: 34 },
    { id: 'local.pickIcon', petal: 'desktop', label: '换图标', kind: 'L', order: 36 },
    // 2026-11-24：Live2D 角色悬浮窗开关（独立窗口，不占径向盘格子的显示由 taxonomy 控制）
    { id: 'local.live2d', petal: 'desktop', label: '角色形象', kind: 'L', order: 37 },
  ],
  voice: [
    MEDIA_PANEL_ITEM,
    // 2026-11-28：游戏语音字幕（独立悬浮窗，采 VoiceMeeter 队友声音 → 断句转文字）
    { id: 'local.captions', petal: 'voice', label: '游戏语音字幕', kind: 'L', order: 21 },
    // 2026-12-01：对话框（独立悬浮窗，她说话时文字打字机式显示）
    { id: 'local.dialogue', petal: 'voice', label: '对话框', kind: 'L', order: 22 },
  ],
  fix: [
    // 9 项第 7 项最小版：只读 health.json 的运行状态大脑（独立面板，不碰 8790）
    { id: 'local.brain', petal: 'fix', label: '运行状态星图', kind: 'L', order: 10 },
    // 打开当天中枢日志 data/logs/hub-日期.jsonl；路径在主进程算，打不开就退回日志目录
    { id: 'local.log', petal: 'fix', label: '日志', kind: 'L', order: 15 },
    // 只抽本次运行（startedAt == 当前中枢世代）的日志，写到 本次日志.jsonl 再打开
    { id: 'local.sessionLog', petal: 'fix', label: '本次日志', kind: 'L', order: 16 },
    // 词库放在 data/dict/*.txt，改完点一下热重载，不用重启中枢
    { id: 'local.filterReload', petal: 'fix', label: '重载词库', kind: 'L', order: 17 },
    { id: 'local.restartHub', petal: 'fix', label: '重启中枢', kind: 'L', order: 20, danger: true },
    { id: 'local.quit', petal: 'fix', label: '退出', kind: 'L', order: 90, danger: true },
  ],
  memory: [
    { id: 'local.history', petal: 'memory', label: '看历史', kind: 'L', order: 15 },
    // V2 #5：目标 / 授权 / 只读开关都在这一张「账本」里
    { id: 'local.ledger', petal: 'memory', label: '她的账', kind: 'L', order: 16 },
  ],
};

function applyMenuMeta(meta) {
  if (!meta) return;
  META = meta;
  if (typeof meta.style === 'string') MENU_STYLE = meta.style;
  if (Number.isFinite(meta.layout?.rIn)) R_IN = meta.layout.rIn;
  if (Number.isFinite(meta.layout?.rOut)) R_OUT = meta.layout.rOut;
  NODES = Array.isArray(meta.layout?.nodes) ? meta.layout.nodes : null;
  if (Number.isInteger(meta.itemsPerPetal) && meta.itemsPerPetal > 0) ITEMS_CAP = meta.itemsPerPetal;
  refreshContainers();
}

const view = {
  metrics: new Map(),
  sessions: new Map(),
  hubState: 'connecting',
  lastTs: 0,
  lastNotice: '',
  memos: [],
  items: [],        // 平铺的入口清单（带类别），分组由壳按容器算
};

let mode = 'collapsed';
let dockState = null;   // { side, phase } —— 贴边收纳态（小胶囊），主进程同步过来
let interactive = false;
let cardOpen = false;
let dragging = false;
let dragAcc = { x: 0, y: 0 };
let dragRaf = 0;
let dragFrom = null;
let idleTimer = null;
let downAt = null;
let moved = false;

// 径向盘状态
let hubMenu = {};
let ringOpen = false;
let ringLevel = 1;
let ringPetal = null;
let hotIndex = -1;
let ringSlots = [];   // 最近一次 drawRing 的槽位（悬停换瓣只改 class，不重建 DOM）

// 动作状态（§2.5.5）：只记「这一发」的 correlationId，别的不管
let pendingAction = null;   // { cid, label }
let confirmCid = null;      // 正在等确认的那一发
// 2026-11-25：中枢自己发起的待确认动作（预测提议落地）。它没有「发出这一发的窗口」，
// 所以不能挂在 pendingAction 上（那条链只认壳自己发的）。确认条借卡片里那条 fixbar。
let hubConfirm = null;      // { cid, label }
let toastTimer = null;

// —— 音效：搬了 dsh-whale-desk 的提示音 + AstrBot 早就合成好的语音片段 ——
// 2026-11-13：两套池子合并。提示音按事件挑，主动发声在「语音片段 ∪ 提示音」里乱挑
// （他说「已经合成的提示音可以和主动发声一起随机」）。
// 放不出来（文件缺、被静音策略挡）就退回 WebAudio 合成音，不至于哑掉。
const SOUND_PACKS = {
  // 完成 / 保存 / 确认 / 提醒 / 点按 / 开关 / 花费 / 问
  // 2026-11-14：加了 4 号（Qwen3-TTS「椿」新生成的，1.0–2.0s），并把引用了不存在的文件的
  // 名字清掉了 —— 那些名字一直只是「挑到就放不出来、退回合成音」，看着像有素材其实没有。
  ok: ['chun-done-1', 'chun-done-2', 'chun-done-3', 'chun-done-4', 'ajin-done'],
  saved: ['chun-saved-2', 'chun-saved-3', 'chun-saved-4'],
  approval: ['chun-approval-1', 'chun-approval-2', 'chun-approval-3', 'chun-approval-4'],
  alarm: ['chun-alarm-1', 'chun-alarm-2', 'chun-alarm-3', 'chun-alarm-4'],
  tap: ['chun-tap-1', 'chun-tap-2', 'chun-tap-3', 'chun-tap-4'],
  toggle: ['chun-toggle-1', 'chun-toggle-2', 'chun-toggle-3'],
  cost: ['cost-default'],
  ask: ['chun-ask-1'],
  bad: ['chun-bad-1'],
  task: ['chun-task-1'],
};
// 她以前的真语音（Edge 音色，来自 I:\dafeiyu\astrbot\data\temp\edge_tts_*.wav）
const VOICE_FILES = [
  'voice-1.wav', 'voice-2.wav', 'voice-3.wav', 'voice-4.wav', 'voice-5.wav',
  'voice-6.wav', 'voice-7.wav', 'voice-8.wav', 'voice-9.wav', 'voice-10.wav',
];
let soundMuted = localStorage.getItem('sounds') === 'off';
let lastClip = '';

// —— 灵溪静音：把音量乘 0，不是禁止播放 ——
// 老的 soundMuted 只在 playSound / beep 里 return，TTS 说话照旧出声，而且切换时正在播的
// 声音停不下来。现在所有出声点统一走 mutedVolume()：静音 = 音量 0，播放流程仍然照常
// （队列、voiceEnd、onended 都正常走），切回来时已排程的声音也能立刻恢复。
function mutedVolume(v) {
  return soundMuted ? 0 : (Number.isFinite(v) ? v : 0.85);
}
/** 给 Audio 贴上基准音量，切换静音时才能还原到原值 */
function tagAudioVolume(a, v) {
  if (!a) return a;
  const base = Number.isFinite(v) ? v : 0.85;
  try { a.__baseVolume = base; a.volume = mutedVolume(base); } catch { /* 老浏览器 */ }
  return a;
}
/** 静音态改动后立即作用到正在播/已预加载的声音 + Web Audio 引擎的总闸 */
function refreshAudioVolumes() {
  const factor = soundMuted ? 0 : 1;
  try { gaplessEngine?.setMasterGain?.(factor); } catch { /* 引擎还没起来 */ }
  for (const a of [voiceActive, currentAudio, preloadedChunk?.audio]) {
    if (a && typeof a.__baseVolume === 'number') {
      try { a.volume = mutedVolume(a.__baseVolume); } catch { /* 已释放 */ }
    }
  }
}

// —— 语音输出设备 ——
// 只让「灵溪说话」走选定设备（如 VoiceMeeter Input → 游戏语音），提示音/beep 仍走系统默认。
// 用浏览器标准 setSinkId()；失败自动回退默认，绝不会因为选错设备就没声音。
let voiceSinkId = localStorage.getItem('voiceSinkId') || '';
let voiceSinkLabel = localStorage.getItem('voiceSinkLabel') || '';
// 队友语音后端：cable（默认，纯驱动不拉 VM）/ vm（老方案，Banana B1 总线，兼容保留）。
// 只有显式存成 'vm' 才走 VM；老用户没这个键 → 默认 cable，但只有真装了 VB-CABLE 才会成功接通。
const TEAM_BACKEND_KEY = 'teamBackend';
let teamBackend = localStorage.getItem(TEAM_BACKEND_KEY) === 'vm' ? 'vm' : 'cable';
// 本地监听开关：CABLE 队友模式开启时置 true，让 TTS 双路输出（队友 + 自己）。
// null = 不启用双路；'' = 启用且走系统默认（Realtek）。
// 2026-12-04：持久化 + 跨窗同步。原来只是内存变量，关队友只在点按钮那个窗把它置 false，
// 真正出声的「最近手势窗」可能还是 true（或反过来）→ 声音跑错路、本地听不到。
let teamMonitorOn = localStorage.getItem('teamMonitor') === 'on';
function setTeamMonitor(on) {
  teamMonitorOn = !!on;
  try { localStorage.setItem('teamMonitor', teamMonitorOn ? 'on' : 'off'); } catch { /* 忽略 */ }
}
let audioOutList = [];

// 对话框外观：默认截图款「02 横向长条」+ 跟随当前主题；值来自对话框窗上报，主程序「其他」里改完再下发。
let dialoguePrefs = { style: 'b3', color: '#45e6f5', font: 22, scale: 100, followTheme: true, toastInBubble: true, statusInBubble: true };
let dialogueOn = false;

let sinkWarnAt = 0;
// 最近一次改道结果，给「试听一句」读回用：到底进没进虚拟声卡，一眼看清
let lastSinkResult = null;
// 试听是在卡片窗点的，真正出声的是圆标窗（SOUND_OWNER）。回执写 localStorage 带时间戳，
// 卡片窗按时间读回；普通播报也会记，但不影响 UI，只有 10 秒内的试听才认。
function recordSinkResult(r) {
  lastSinkResult = r;
  try {
    const probeAt = Number(localStorage.getItem('voiceProbeAt') || 0);
    if (probeAt && Date.now() - probeAt < 10000) {
      localStorage.setItem('voiceProbeResult', JSON.stringify({ ts: Date.now(), ...r }));
    }
  } catch { /* localStorage 被禁用时只留内存 */ }
}
function warnSink(err) {
  // 以前这里静默回退，结果「有声音但没进虚拟声卡」查半天。失败必须让用户看见。
  const now = Date.now();
  if (now - sinkWarnAt < 8000) return;   // 同一轮只提示一次，别刷屏
  sinkWarnAt = now;
  const why = err?.name === 'NotFoundError' ? '设备不在了（重开一次设备选择）'
    : err?.name === 'NotAllowedError' ? '系统没给切换输出设备的权限'
    : (err?.message || err?.name || '未知错误');
  flash(`语音没切到虚拟声卡：${why}（现在走系统默认）`, 'bad');
}
async function applyVoiceSink(a) {
  // 2026-12-04：实时读，别用本窗加载时的旧值（关队友后另一窗可能还指着虚拟声卡）
  const wantSink = localStorage.getItem('voiceSinkId') || '';
  voiceSinkId = wantSink;
  if (!wantSink || typeof a.setSinkId !== 'function') {
    recordSinkResult({ ok: false, err: '没选设备或浏览器不支持', want: wantSink, got: '' });
    return;
  }
  try {
    await a.setSinkId(wantSink);
    // 读回确认：setSinkId 成功但设备没变，也要当成失败
    const got = a.sinkId;
    const result = { ok: got === wantSink, want: wantSink, got };
    recordSinkResult(result);
    if (!result.ok) warnSink(new Error('切换后设备没变'));
  } catch (err) {
    recordSinkResult({ ok: false, err: err?.message || err?.name || String(err), want: wantSink, got: '' });
    warnSink(err);   // 设备不在/被拔：回退系统默认（不静默，弹提示）
  }
}

function refreshAudioOutBtn() {
  const b = document.getElementById('audioOutBtn');
  if (b) {
    setTextIfChanged(b.querySelector('.v'), voiceSinkId ? (voiceSinkLabel || '虚拟声卡').slice(0, 14) : '系统默认');
    b.classList.toggle('on', !!voiceSinkId);
  }
  document.querySelectorAll('#audioOutList button').forEach((el) => {
    el.classList.toggle('on', el.dataset.id === voiceSinkId);
  });
}

// —— 对话框外观（从气泡工具条收进「其他」） ——
function pushDialoguePrefs(patch) {
  dialoguePrefs = { ...dialoguePrefs, ...(patch || {}) };
  // 跟随主题时下发的是哨兵值 auto，具体色由气泡窗按当前主题算；
  // 面板上的取色器仍显示实际色（themeColor），别把 auto 当颜色发出去后丢失跟随。
  const out = dialoguePrefs.followTheme === false ? dialoguePrefs : { ...dialoguePrefs, color: 'auto' };
  api.dialoguePrefsSet?.(out);
  updateOtherEditor();
}
// 预览在桌面上那个真实气泡窗里（面板打开时弹出示例）：改设置走 pushDialoguePrefs →
// 主进程 dialogue:prefs-set → 气泡窗重画，所见即所得。这里只需要同步面板控件本身。
function syncDialogueControls() {
  const styleEl = document.getElementById('dlgStyle');
  const colorEl = document.getElementById('dlgColor');
  const fontEl = document.getElementById('dlgFont');
  const fontVal = document.getElementById('dlgFontValue');
  const scaleEl = document.getElementById('dlgScale');
  const scaleVal = document.getElementById('dlgScaleValue');
  if (styleEl) styleEl.value = dialoguePrefs.style || 'b3';
  document.querySelectorAll('#dlgStyleList button').forEach((b) => {
    b.classList.toggle('on', b.dataset.style === (dialoguePrefs.style || 'b3'));
  });
  if (colorEl) colorEl.value = dialoguePrefs.followTheme === false
    ? (dialoguePrefs.color || '#45e6f5')
    : (dialoguePrefs.themeColor || '#45e6f5');
  if (fontEl) fontEl.value = dialoguePrefs.font || 22;
  if (fontVal) fontVal.textContent = String(dialoguePrefs.font || 22);
  const rawS = Number(dialoguePrefs.scale);
  const scaleNum = Number.isFinite(rawS) ? rawS : 100;
  if (scaleEl) scaleEl.value = scaleNum;
  if (scaleVal) scaleVal.textContent = `${scaleNum}%`;
  document.getElementById('dlgThemeBtn')?.classList.toggle('on', dialoguePrefs.followTheme !== false);
  const toastBtn = document.getElementById('dlgToastBtn');
  if (toastBtn) {
    const on = dialoguePrefs.toastInBubble !== false;
    toastBtn.classList.toggle('on', on);
    toastBtn.textContent = `操作提示：${on ? '开' : '关'}`;
  }
  const statusBtn = document.getElementById('dlgStatusBtn');
  if (statusBtn) {
    const on = dialoguePrefs.statusInBubble !== false;
    statusBtn.classList.toggle('on', on);
    statusBtn.textContent = `系统提示：${on ? '开' : '关'}`;
  }
}
function openDialogueEditor() {
  const ed = document.getElementById('dialogueEditor');
  if (!ed) return;
  ed.classList.add('on');
  syncDialogueControls();
  applyDialogueBtn(dialogueOn);
  // 弹出真实气泡窗显示示例：预览发生在桌面上，不在面板里塞小窗。
  // 先推当前权威偏好，免得气泡窗读自己旧 localStorage 显示成上一次的值。
  const out = dialoguePrefs.followTheme === false ? dialoguePrefs : { ...dialoguePrefs, color: 'auto' };
  api.dialoguePrefsSet?.(out);
  api.dialoguePreviewStart?.();
}

// —— 界面显示名浮层（2026-12-02）——
// 只写 localStorage 的显示称呼；人格正本、代码标识符、中枢提示词一律不动。
function closeNameEditor() {
  document.getElementById('nameEditor')?.classList.remove('on');
}
function openNameEditor() {
  const ed = document.getElementById('nameEditor');
  if (!ed) return;
  const input = document.getElementById('nameInput');
  if (input) { input.value = displayName(); }
  ed.classList.add('on');
  input?.focus();
  input?.select();
}
function commitName() {
  const input = document.getElementById('nameInput');
  const v = String(input?.value ?? '').trim();
  if (!v) { flash('名字不能空', 'bad'); return; }
  if (setDisplayName(v)) {
    updateOtherEditor();
    flash(`改好了：${displayName()}`);
  }
  closeNameEditor();
}
document.getElementById('nameSave')?.addEventListener('click', (e) => { e.stopPropagation(); commitName(); });
document.getElementById('nameInput')?.addEventListener('keydown', (e) => {
  // IME 安全：中文/日文拼音选字时 Enter 不提交（keyCode 229 兼容 Safari 事件顺序问题）
  if (e.key === 'Enter' && !e.isComposing && e.keyCode !== 229) { e.preventDefault(); commitName(); }
  else if (e.key === 'Escape') { e.stopPropagation(); closeNameEditor(); }
});
document.getElementById('nameEditorClose')?.addEventListener('click', (e) => {
  e.stopPropagation(); closeNameEditor();
});

document.getElementById('dlgStyle')?.addEventListener('change', (e) => {
  pushDialoguePrefs({ style: e.target.value });
});
document.querySelectorAll('#dlgStyleList button').forEach((btn) => {
  btn.addEventListener('click', (e) => {
    e.stopPropagation();
    const s = btn.dataset.style;
    const sel = document.getElementById('dlgStyle');
    if (sel) sel.value = s;
    document.querySelectorAll('#dlgStyleList button').forEach((b) => b.classList.toggle('on', b === btn));
    pushDialoguePrefs({ style: s });
  });
});
document.getElementById('dlgColor')?.addEventListener('input', (e) => {
  // 手动选色即退出「跟随主题」
  pushDialoguePrefs({ color: e.target.value, themeColor: e.target.value, followTheme: false });
});
document.getElementById('dlgThemeBtn')?.addEventListener('click', (e) => {
  e.stopPropagation();
  pushDialoguePrefs({ color: 'auto', followTheme: true });
  document.getElementById('dlgThemeBtn')?.classList.add('on');
  flash('气泡颜色：跟随当前主题', 'ok');
});
document.getElementById('dlgFont')?.addEventListener('input', (e) => {
  const v = Number(e.target.value) || 22;
  const out = document.getElementById('dlgFontValue');
  if (out) out.textContent = String(v);
  pushDialoguePrefs({ font: v });
});
document.getElementById('dlgScale')?.addEventListener('input', (e) => {
  const raw = Number(e.target.value);
  const v = Number.isFinite(raw) ? raw : 100;
  const out = document.getElementById('dlgScaleValue');
  if (out) out.textContent = `${v}%`;
  pushDialoguePrefs({ scale: v });
});
// 滑块和数值都吃滚轮：上滚增大，下滚减小；stopPropagation 避免触发圆标缩放。
for (const id of ['dlgFont', 'dlgScale']) {
  const el = document.getElementById(id);
  el?.addEventListener('wheel', (e) => {
    e.preventDefault();
    e.stopPropagation();
    const step = Number(el.step) > 0 ? Number(el.step) : 1;
    const min = Number(el.min), max = Number(el.max);
    const dir = Number(e.deltaY) < 0 ? 1 : -1;
    const cur = Number(el.value);
    const v = Math.max(min, Math.min(max, (Number.isFinite(cur) ? cur : min) + dir * step));
    el.value = String(v);
    el.dispatchEvent(new Event('input', { bubbles: true }));
  }, { passive: false });
}
for (const [labelId, rangeId] of [['dlgFontValue', 'dlgFont'], ['dlgScaleValue', 'dlgScale']]) {
  document.getElementById(labelId)?.addEventListener('wheel', (e) => {
    const r = document.getElementById(rangeId);
    if (!r) return;
    e.preventDefault(); e.stopPropagation();
    const step = Number(r.step) > 0 ? Number(r.step) : 1;
    const dir = Number(e.deltaY) < 0 ? 1 : -1;
    const cur = Number(r.value);
    const v = Math.max(Number(r.min), Math.min(Number(r.max), (Number.isFinite(cur) ? cur : Number(r.min)) + dir * step));
    r.value = String(v);
    r.dispatchEvent(new Event('input', { bubbles: true }));
  }, { passive: false });
}
document.getElementById('dlgToastBtn')?.addEventListener('click', (e) => {
  e.stopPropagation();
  const on = dialoguePrefs.toastInBubble === false;
  pushDialoguePrefs({ toastInBubble: on });
  flash(`操作提示：${on ? '开' : '关'}`);
});
document.getElementById('dlgStatusBtn')?.addEventListener('click', (e) => {
  e.stopPropagation();
  const on = dialoguePrefs.statusInBubble === false;
  pushDialoguePrefs({ statusInBubble: on });
  flash(`系统提示：${on ? '开' : '关'}`);
});
document.getElementById('dlgToggleBtn')?.addEventListener('click', (e) => {
  e.stopPropagation();
  window.desk?.dialogueToggle?.();
  flash('对话框：开 / 关');
});
document.getElementById('dlgResetBtn')?.addEventListener('click', (e) => {
  e.stopPropagation();
  pushDialoguePrefs({ style: 'b3', color: 'auto', font: 22, scale: 100, followTheme: true, toastInBubble: true, statusInBubble: true });
  syncDialogueControls();
  flash('已恢复默认：横向长条 · 跟随主题 · 22px · 100% · 两种提示开', 'ok');
});
// 对话框窗打开时上报现状，浮层里显示的就是实际值。
function absorbDialoguePrefs(p) {
  if (!p || !p.style) return;
  // 气泡窗上报的 color 是「实际色」；跟随主题时本地仍存 auto，实际色放 themeColor 给取色器显示。
  const follow = p.followTheme !== false;
  dialoguePrefs = {
    ...dialoguePrefs, ...p,
    color: follow ? 'auto' : p.color,
    themeColor: p.color && p.color !== 'auto' ? p.color : (p.themeColor || dialoguePrefs.themeColor),
  };
  updateOtherEditor();
  if (document.getElementById('dialogueEditor')?.classList.contains('on')) syncDialogueControls();
}
api.onDialoguePrefs?.((p) => absorbDialoguePrefs(p));
// 主程序才是设置的权威副本：面板刚打开、气泡窗还没开过时也要读到上次改的值。
api.dialoguePrefsGet?.().then(absorbDialoguePrefs).catch(() => {});

async function openAudioOutEditor() {
  const ed = document.getElementById('audioOutEditor');
  if (!ed) return;
  ed.classList.add('on');
  const list = document.getElementById('audioOutList');
  list.innerHTML = '';
  try {
    const devices = await navigator.mediaDevices.enumerateDevices();
    // Default / Communications 是系统默认项的别名，不是独立通道；列出来会让试听看着「选哪个都一样」。
    audioOutList = devices.filter((d) => d.kind === 'audiooutput'
      && !/^(default|communications)\b/i.test(String(d.label || '')));
  } catch {
    audioOutList = [];
  }
  const opts = [
    { id: '', label: '系统默认（跟电脑声音一起）' },
    ...audioOutList.map((d) => ({
      id: d.deviceId,
      label: d.label || (d.deviceId === 'default' ? '系统默认' : '输出设备'),
    })),
  ];
  for (const o of opts) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.dataset.id = o.id;
    btn.textContent = o.label;
    btn.title = o.label;
    btn.addEventListener('click', () => {
      voiceSinkId = o.id;
      voiceSinkLabel = o.id ? o.label : '';
      localStorage.setItem('voiceSinkId', voiceSinkId);
      localStorage.setItem('voiceSinkLabel', voiceSinkLabel);
      // 无缝引擎的 AudioContext 已切过旧设备，标记失效让下一块重新切
      try { gaplessEngine?.invalidateSink(); } catch { /* 忽略 */ }
      refreshAudioOutBtn();
      list.querySelectorAll('button').forEach((el) => el.classList.toggle('on', el === btn));
      flash(voiceSinkId ? `语音改走：${voiceSinkLabel}` : '语音回到系统默认', 'ok');
    });
    list.appendChild(btn);
  }
  refreshAudioOutBtn();
}
refreshAudioOutBtn();

// —— 2026-12-01：队友音量条 ——
// 只调「队友听到的音量」，不碰本地监听，所以你自己听到的不变。两种后端实现不同：
//   CABLE 模式：写 localStorage(teamVolDb)，由 voice-gapless 的 getTeamGain() 转成线性增益乘在队友那一路。
//   VM 模式：调 VoiceMeeter 的 B1 推子（Bus[1].Gain，浮点 dB），vm_route.py 走 getf/setf。
const TEAM_VOL_KEY = 'teamVolDb';
const TEAM_VOL_GAIN = 'Bus[1].Gain';
function clampTeamDb(v) {
  const n = Number(v);
  if (!Number.isFinite(n)) return 0;
  return Math.max(-12, Math.min(12, Math.round(n * 2) / 2));
}
function teamVolDb() { return clampTeamDb(localStorage.getItem(TEAM_VOL_KEY)); }
function setTeamVolDb(db) {
  const v = clampTeamDb(db);
  localStorage.setItem(TEAM_VOL_KEY, String(v));
  refreshTeamVolBtn();
  return v;
}
// 快照要用原始 dB（VM 推子可能是 5.7 或 -30），不能经过滑块的 ±12/0.5 限幅。
async function readTeamBusGainRaw() {
  try {
    const r = await api.vmRoute?.('getf', [TEAM_VOL_GAIN]);
    if (r?.ok && typeof r.values?.[TEAM_VOL_GAIN] === 'number') return Math.round(r.values[TEAM_VOL_GAIN] * 100) / 100;
  } catch { /* VM 没开 */ }
  return null;
}
let teamVolWriteChain = Promise.resolve();  // 防抖写与 change 立即写串行，别让先发的写因后发的改值读回失败
function queueTeamVolWrite(v) {
  const run = async () => {
    try { const r = await api.vmRoute?.('setf', { [TEAM_VOL_GAIN]: v }); return !!r?.ok; }
    catch { return false; }
  };
  teamVolWriteChain = teamVolWriteChain.then(run, run);
  return teamVolWriteChain;
}
async function writeTeamBusGain(db, { persist = true } = {}) {
  const v = clampTeamDb(db);
  // CABLE 模式：队友音量纯软件实现（引擎 getTeamGain 读 teamVolDb），不碰 VM。
  if (teamBackend !== 'vm') {
    if (persist) setTeamVolDb(v);
    return true;
  }
  const ok = await queueTeamVolWrite(v);
  if (ok && persist) setTeamVolDb(v);
  return ok;
}
function fmtTeamDb(v) { return `${v >= 0 ? '+' : ''}${v.toFixed(1)} dB`; }
function refreshTeamVolBtn() {
  const v = teamVolDb();
  const b = document.getElementById('teamVolBtn');
  if (b) {
    setTextIfChanged(b.querySelector('.v'), fmtTeamDb(v));
    b.classList.toggle('on', v !== 0);
  }
  for (const id of ['teamVolRange', 'cardVolRange']) {
    const range = document.getElementById(id);
    if (range && document.activeElement !== range) range.value = String(v);
  }
  for (const id of ['teamVolValue', 'cardVolValue']) {
    setTextIfChanged(document.getElementById(id), fmtTeamDb(v));
  }
}
async function openTeamVolEditor() {
  document.getElementById('teamVolEditor')?.classList.add('on');
  refreshTeamVolBtn();
  // 只在从没保存过偏好时才拿 VM 当前推子当初值。
  // 否则「关队友 → 推子还原」会把 VM 推子变成 0，再打开浮层就把用户存过的偏好冲掉了。
  if (localStorage.getItem(TEAM_VOL_KEY) == null) {
    const cur = await readTeamBusGainRaw();
    if (cur != null) setTeamVolDb(clampTeamDb(cur));
    refreshTeamVolBtn();
  }
}
let teamVolTimer = null;
function slideTeamVol(db) {
  const v = setTeamVolDb(db);
  refreshTeamVolBtn();
  clearTimeout(teamVolTimer);
  teamVolTimer = setTimeout(() => { teamVolTimer = null; writeTeamBusGain(v, { persist: false }); }, 350);
}
function commitTeamVol() {
  clearTimeout(teamVolTimer); teamVolTimer = null;
  // 两个滑块（设置行 / 详细浮层）共用同一个 localStorage 真源，不再依赖某一个 DOM 的值。
  const v = setTeamVolDb(teamVolDb());
  writeTeamBusGain(v, { persist: false }).then((ok) => {
    flash(ok ? `队友音量：${fmtTeamDb(v)}` : 'VoiceMeeter 没连上：音量先记下，下次开队友时生效', ok ? 'ok' : 'warn');
  });
}
document.getElementById('teamVolClose')?.addEventListener('click', (e) => { e.stopPropagation(); closeTeamVol(); });
document.getElementById('teamVolRange')?.addEventListener('input', (e) => slideTeamVol(e.target.value));
document.getElementById('teamVolRange')?.addEventListener('change', commitTeamVol);
// 鼠标滚轮直接调队友音量：上滚 +0.5dB，下滚 -0.5dB。
// 必须 preventDefault（否则页面跟着滚）；stopPropagation 避免触发外层圆标/盘的滚轮缩放。
// 2026-12-02：抽成共用函数 —— 信息卡的滑块本体只有 5px 高，光瞄轨道很难滚，
// 整行（标签/读数/滑块周围的空白）都要能滚轮调，不然用户以为「滚轮没用」。
function stepTeamVolByWheel(e, r) {
  if (!r) return;
  e.preventDefault();
  e.stopPropagation();
  const step = Number(r.step) > 0 ? Number(r.step) : 0.5;
  const dir = Number(e.deltaY) < 0 ? 1 : -1;
  const next = clampTeamDb(Number(r.value) + dir * step);
  r.value = String(next);
  slideTeamVol(next);
}
document.getElementById('teamVolRange')?.addEventListener('wheel', (e) => stepTeamVolByWheel(e, e.currentTarget), { passive: false });
// 信息卡设置行里的滑块（设计稿同款）：和详细浮层共用同一条写入链。
// 它在 #teamVolBtn 里面，必须拦住点击/滚轮冒泡，否则会被当成「打开详细设置」。
const cardVolRange = document.getElementById('cardVolRange');
for (const type of ['pointerdown', 'mousedown', 'click', 'wheel']) {
  cardVolRange?.addEventListener(type, (e) => e.stopPropagation());
}
cardVolRange?.addEventListener('input', (e) => slideTeamVol(e.target.value));
cardVolRange?.addEventListener('change', commitTeamVol);
cardVolRange?.addEventListener('wheel', (e) => stepTeamVolByWheel(e, e.currentTarget), { passive: false });
// 行内非滑块区域（文字、数值、空白）同样吃滚轮；滑块自己的 handler 已 stopPropagation，不会重复步进。
document.getElementById('teamVolBtn')?.addEventListener('wheel', (e) => stepTeamVolByWheel(e, cardVolRange), { passive: false });

// —— 2026-12-03：显存/内存游戏模式按钮 ——
// 真相源优先看语音适配器：tts.state='已卸下' 说明游戏态已落盘、9882 已关。
// workbench.game 只作为开了大肥鱼工作台时的补充（两条源任一为开就算开），
// 这样本机没工作台时按钮也能正确显示「已让出」。
function gameModeOn() {
  const wb = String(view.metrics.get('workbench.game')?.value ?? '').trim();
  if (wb === '开着' || /^(on|true|1)$/i.test(wb) || /已让出/.test(wb)) return true;
  return String(view.metrics.get('tts.state')?.value ?? '').trim() === '已卸下';
}
function refreshGameModeBtn() {
  const b = document.getElementById('gameModeBtn');
  if (!b) return;
  const on = gameModeOn();          // true = 已让出显存
  // 2026-12-04 二次反馈：用户不要激活态，两态都用默认外观（跟「队友」未开时一样）。
  // 不再加 .on / .warn，也不加竖条；状态只靠文字和 title 表达。
  setAttrIfChanged(b, 'data-state', on ? 'free' : 'held');
  setAttrIfChanged(b, 'aria-pressed', on ? 'false' : 'true');
  // 用户要按钮叫「VRM清理」；已让出时保留状态说明，点一下装回。
  setTextIfChanged(b, on ? 'VRM·已让出' : 'VRM清理');
  setAttrIfChanged(b, 'title', on
    ? '当前：已让出显存，语音模型已卸下。点一下装回语音、恢复占用'
    : '当前：语音占着显存。点一下让出显存（VRM清理）');
}

for (const [id, delta] of [['teamVolMinus', -1], ['teamVolPlus', 1]]) {
  document.getElementById(id)?.addEventListener('click', () => {
    const r = document.getElementById('teamVolRange');
    if (!r) return;
    r.value = String(clampTeamDb(Number(r.value) + delta));
    commitTeamVol();
  });
}
document.getElementById('teamVolReset')?.addEventListener('click', () => {
  const r = document.getElementById('teamVolRange');
  if (r) r.value = '0';
  commitTeamVol();
});
refreshTeamVolBtn();
refreshGameModeBtn();

// 面板字号 / 列表行高的滑块接线已随入口一起搬进「其他」清单（见 buildOtherRows）。

// 2026-12-01 反转：TTS 走 AUX、游戏声走 VAIO。
// 重启后若还停在队友模式，把语音输出纠正到本版本该用的 TTS 设备：
//   标准版 →「Voicemeeter Input」(VAIO)；Banana/Potato →「Voicemeeter AUX Input」。
// 版本来源：优先 detect；VM 没开时退回上次快照的 vmEdition；两者都没有就不纠正
//（否则会把 Banana 的 AUX 误判成 basic 的 VAIO，TTS 落回 VAIO 被字幕转成文字）。
// 只纠正「还停在虚拟声卡别名」的情况，不覆盖用户特意选的物理设备。
async function selfHealTeamSink() {
  try {
    // 只有主窗持有队友模式真源；面板窗也跑这份 app.js，别让它们拿旧 localStorage 覆盖镜像。
    if (VIEW !== 'main') return;
    if (localStorage.getItem('teamMode') !== 'on') return;
    const TM = window.TeamMode;
    if (!TM?.pickTeamSink) return;
    // CABLE 后端：重启后重新枚举设备把 TTS 切回 CABLE Input + 开双路，全程不碰 VM。
    if (teamBackend !== 'vm') {
      const seq = teamSeq;
      const alive = () => seq === teamSeq && teamModeOn && localStorage.getItem('teamMode') === 'on';
      const devices = await navigator.mediaDevices.enumerateDevices();
      if (!alive()) return;
      const sink = TM.pickCableSink?.(devices) || { id: '', label: '' };
      if (sink.id) {
        setTeamMonitor(true);
        setVoiceSink(sink.id, sink.label || 'CABLE Input');
        await writeTeamBusGain(teamVolDb(), { persist: false });   // CABLE 模式只记偏好，不写 VM
      }
      return;
    }
    const seq = teamSeq;   // 捕获入口代次：await 期间若队友被关/被代说顶掉，这次纠正整体作废
    const alive = () => seq === teamSeq && teamModeOn && localStorage.getItem('teamMode') === 'on';
    let edition = '';
    let vmUp = false;
    try { const d = await api.vmRoute?.('detect'); if (d?.ok && d.edition) { edition = d.edition; vmUp = true; } } catch { /* VM 没开 */ }
    if (!alive()) return;   // detect 期间被关掉：别再重放路由/改设备
    if (!edition) edition = teamSnapshot()?.vmEdition || '';
    if (!edition) return;   // 不知道版本就不猜，避免纠正错设备
    // VM 在跑就重放本版本路由 + 字幕总线：VM 重启过会丢 B1/B2，队友模式显示开但实际不工作。
    // 这段独立于下面的设备纠正，不能被它的早退跳过；只写发送位，不动用户在 VM 里调的推子。
    if (vmUp) {
      const R = TM.routesFor?.(edition);
      if (R?.ROUTE_ON && alive()) { try { await api.vmRoute?.('set', R.ROUTE_ON); } catch { /* VM 没运行 */ } }
      // 写完再验一次：关队友会把 B1/B2 还原、字幕撤销改道，这里绝不能把它们重新点亮。
      if (R?.captionBus && alive()) { try { api.captionUseBus?.(R.captionBus); } catch { /* 老壳没这个口 */ } }
    }
    if (!alive()) return;
    const devices = await navigator.mediaDevices.enumerateDevices();
    if (!alive()) return;
    const sink = TM.pickTeamSink(devices, edition);
    const physical = voiceSinkId && !/voicemeeter|aux/i.test(voiceSinkLabel || '');
    if (sink.id && sink.id !== voiceSinkId && !physical) {
      setVoiceSink(sink.id, sink.label || (edition === 'basic' ? 'Voicemeeter Input' : 'Voicemeeter AUX Input'));
      flash(`队友模式：语音输出已自动切到「${sink.label || '虚拟声卡'}」`, 'ok');
    }
    if (alive()) await writeTeamBusGain(teamVolDb(), { persist: false });  // 重启后仍在队友模式：补回偏好音量
  } catch { /* 设备列表拿不到就保持原样，UI 上手动选也能修 */ }
}
setTimeout(selfHealTeamSink, 1500);

// —— 语音播放 / 打断 ——
// TTS 与提示音都从这里放；他开口（或按住 F3）时直接停。
// 2026-11-25 流式播报：逐句送来的语音排队播，不再互相打断。
// 2026-11-26 最终定：F3 只做硬停，不做断点/续播；要回看内容用面板上下翻历史。
//   状态机在 voice-queue.js（纯逻辑、可单测），这里只管 Audio / DOM / 定时器。
let currentAudio = null;
let voiceActive = null;
let voiceEndTimer = null;
// 2026-11-27：切输出设备是异步的，起播要等它完成；打断时自增让在途起播作废，避免旧块被切回来。
// 注意：gen 只在打断时自增，drainVoice 只读不自增——否则预加载块的 gen 永远匹配不上。
let voicePlayGen = 0;
// 2026-11-27 句中停顿根治（第二版）：
//   第一版「预加载下一块」没解决——对比页整段单 Audio 流畅、程序逐块顿是铁证，
//   gap 在「每块 new Audio + onended 接力」本身，不在解码。改用 Web Audio 采样级排程：
//   一个 AudioContext，每块 decode 成 AudioBuffer，start(when) 精确排在上一块结束时刻。
//   旧队列路径保留作回退（新引擎任一环节失败就退回它），保证绝不哑。
let preloadedChunk = null;   // { rel, audio, gen } —— 仅旧回退路径用
const vq = window.VoiceQueue.createVoiceQueue();

// 无缝播放引擎：注入 AudioContext 构造、wav 读取、设备 id、播完回调。
// window.desk.readVoiceWav 由主进程按白名单只读 voice-dyn/*.wav（file:// 下 fetch 被 CORS 拦）。
let gaplessEngine = null;
let gaplessActive = false;   // 本轮代说是否在用新引擎（用则跳过旧队列，避免双份声音）
let gaplessFallback = false; // 本轮是否因新引擎失败而整轮回退旧路径
if (window.VoiceGapless?.createGapless && typeof window.desk?.readVoiceWav === 'function') {
  try {
    gaplessEngine = window.VoiceGapless.createGapless({
      createCtx: () => (window.AudioContext || window.webkitAudioContext),
      readWav: (rel) => window.desk.readVoiceWav(rel),
      // 2026-12-04：出声前实时读 localStorage，不用窗口加载时的内存快照。
      // 真正出声的是「最近手势窗」，它可能是刚打开、从没点过队友按钮的面板窗；
      // 若用它的旧 voiceSinkId/teamMonitorOn，关队友后仍往 CABLE 虚拟声卡送、本地监听也没开 → 没声音。
      getSinkId: () => localStorage.getItem('voiceSinkId') || '',
      // CABLE 队友模式：主路送 CABLE Input（队友），第二路走系统默认（本地听到）。
      // 普通模式/VM 模式 → 返回 null → 引擎不排第二路，行为不变。
      getMonitorSinkId: () => (localStorage.getItem('teamMonitor') === 'on' ? '' : null),
      // CABLE 模式队友音量走软件增益；VM 模式仍走 Bus[1].Gain 推子，引擎侧 getTeamGain 只在 cable 时生效。
      getTeamGain: () => (localStorage.getItem('teamMonitor') === 'on' && teamBackend === 'cable' ? Math.pow(10, teamVolDb() / 20) : 1),
      onWarn: (msg) => warnSink(new Error(msg)),
      onSinkResult: (r) => recordSinkResult(r),
      onEnd: () => { try { window.desk?.voiceEnd?.(); } catch { /* 老壳没有这个口 */ } },
    });
    console.log('[gapless] engine ready (Web Audio 无缝播放)');
  } catch { gaplessEngine = null; console.log('[gapless] engine init failed, 用旧逐块播放'); }
}

/** 造一个立刻开始加载的 Audio（preload=auto + load，不等 play 才加载） */
function makeVoiceAudio(rel, volume) {
  const a = new Audio(`../assets/sounds/${rel}`);
  tagAudioVolume(a, volume ?? 0.85);
  a.preload = 'auto';
  a.load();
  return a;
}

/** 丢弃预加载块（打断或用完） */
function dropPreloaded() {
  if (preloadedChunk) {
    try { preloadedChunk.audio.pause(); preloadedChunk.audio.src = ''; } catch { /* 已释放 */ }
    preloadedChunk = null;
  }
}

/** 后台预加载队列下一项：load + 提前切设备，播完即可无缝接上 */
function preloadNext() {
  const next = vq.peek();
  const gen = voicePlayGen;
  if (!next || gen !== voicePlayGen) { dropPreloaded(); return; }
  if (preloadedChunk && preloadedChunk.rel === next.rel && preloadedChunk.gen === gen) return;
  dropPreloaded();
  const a = makeVoiceAudio(next.rel, next.volume);
  preloadedChunk = { rel: next.rel, audio: a, gen };
  try { applyVoiceSink(a); } catch { /* 切设备失败会自动回退系统默认 */ }
}

/** 直接打断：停当前 Audio、清空队列，不存断点、不续播。 */
function stopSpeaking() {
  voicePlayGen++;
  dropPreloaded();
  try { gaplessEngine?.stop(); } catch { /* 引擎没起来 */ }
  gaplessActive = false;
  gaplessFallback = false;   // 新一轮重新尝试无缝引擎
  try {
    clearTimeout(voiceEndTimer);
    if (voiceActive) {
      voiceActive.pause();
      voiceActive.currentTime = 0;
      voiceActive = null;
    }
    if (currentAudio) {
      currentAudio.pause();
      currentAudio.currentTime = 0;
      currentAudio = null;
    }
  } catch { /* 已停 */ }
  vq.clear();
}

/**
 * 流式播报的一块：优先走 Web Audio 无缝引擎；任一环节失败则整轮回退旧的逐块 Audio 队列。
 * 一旦本轮选定引擎就不再混用，避免同一句两块走两条路导致乱序/双份。
 */
function playVoice(rel, volume = 0.85, force = false) {
  // 中枢把 TTS notice 广播给所有 UI 窗：只让「最近手势窗」或默认圆标窗播一份，
  // 既避免双份出声，又保证用户刚点过的那个窗 AudioContext 已解锁、外放有声音。
  // force = 历史回放（主进程只把音频送给主窗一份，绕开租约判断）。
  if (!force && !shouldPlayVoice()) return;
  clearTimeout(voiceEndTimer);
  // 上一轮已彻底播完（队列空 + 无活动）→ 新一轮重新尝试无缝引擎
  if (gaplessFallback && !voiceActive && vq.isEmpty()) gaplessFallback = false;
  // 本轮已经回退：继续走旧队列
  if (gaplessFallback) {
    vq.enqueue({ rel, volume });
    if (!voiceActive) drainVoice();
    return;
  }
  if (gaplessEngine) {
    gaplessActive = true;
    gaplessEngine.schedule(rel, volume).then((ok) => {
      if (ok) return;
      // 首块就失败：整轮回退旧路径，把已受理的块也停掉重来
      console.log('[gapless] 读/解码失败，回退旧逐块播放', rel);
      try { gaplessEngine.stop(); } catch { /* 忽略 */ }
      gaplessActive = false;
      gaplessFallback = true;
      vq.enqueue({ rel, volume });
      if (!voiceActive) drainVoice();
    }).catch(() => {
      gaplessActive = false;
      gaplessFallback = true;
      vq.enqueue({ rel, volume });
      if (!voiceActive) drainVoice();
    });
    return;
  }
  // 没有引擎（老壳/无接口）：旧路径
  vq.enqueue({ rel, volume });
  if (!voiceActive) drainVoice();
}
function drainVoice() {
  const item = vq.take();
  if (!item) {
    voiceActive = null;
    // 句间可能有合成空档：留 500ms 再看有没有下一句，别急着把状态收成 idle
    clearTimeout(voiceEndTimer);
    voiceEndTimer = setTimeout(() => {
      if (voiceActive || !vq.isEmpty()) return;
      try { window.desk?.voiceEnd?.(); } catch { /* 老壳没有这个口 */ }
    }, 500);
    return;
  }
  clearTimeout(voiceEndTimer);
  const gen = voicePlayGen;   // 只读；打断时 stopSpeaking 会自增
  // 命中预加载块（已 load + 已切设备）直接用，避免重新解码的 gap；否则现造一个。
  let a = null;
  try {
    if (preloadedChunk && preloadedChunk.rel === item.rel && preloadedChunk.gen === gen) {
      a = preloadedChunk.audio;
      preloadedChunk = null;   // 接管
    } else {
      dropPreloaded();
      a = makeVoiceAudio(item.rel, item.volume);
    }
    voiceActive = a;   // 同步占位：连续入队时 playVoice 看见非空，不会重复起播
  } catch {
    voiceActive = null;
    vq.endCurrent();
    beep('ok');
    drainVoice();
    return;
  }
  // 当前块起播后，立刻预加载下一块——它会在当前块播放期间完成 load + 切设备
  preloadNext();
  (async () => {
    try {
      await applyVoiceSink(a);   // 确保设备已切好（预加载时已切过则这里几乎瞬时）
      if (gen !== voicePlayGen) return;   // 期间被打断：这一块作废，别再出声
      a.onended = () => {
        if (voiceActive === a) voiceActive = null;
        vq.endCurrent();
        drainVoice();
      };
      await a.play();
    } catch {
      if (gen !== voicePlayGen) return;
      voiceActive = null;
      vq.endCurrent();
      beep('ok');
      drainVoice();
    }
  })();
}

function playFile(rel, fallbackKind, volume = 0.55) {
  if (!SOUND_OWNER) return null;
  try {
    // 2026-11-26：提示音不再掐语音队列。播报期间弹个提示音（合成失败 beep、通知等）
    // 原来会把正在念的长句连队列一起清掉，听着就是「话说一半没了」。
    // 语音的打断只由「他开口 / 按停止」显式触发；提示音自己叠一条短音不影响。
    if (currentAudio) {
      currentAudio.pause();
      currentAudio.currentTime = 0;
      currentAudio = null;
    }
    const a = new Audio(`../assets/sounds/${rel}`);
    tagAudioVolume(a, volume);
    // 只有 TTS 语音（voice-dyn/）走选定输出设备；提示音、老录音片段都不改道。
    if (rel.startsWith('voice-dyn/')) applyVoiceSink(a);
    a.onended = () => {
      if (currentAudio === a) currentAudio = null;
      // 她自己的语音放完了 → 通知中枢收状态；音效不报（免得把「在说话」提前收掉）
      if (rel.startsWith('voice-dyn/')) { try { window.desk?.voiceEnd?.(); } catch { /* 老壳没有这个口 */ } }
    };
    currentAudio = a;
    a.play().catch(() => beep(fallbackKind));
    return a;
  } catch {
    beep(fallbackKind);
    return null;
  }
}

// 随机挑一条，且不跟上一遍重复（池子只有一条时允许重复）
function pickClip(list) {
  if (!list || !list.length) return '';
  let name = list[Math.floor(Math.random() * list.length)];
  if (list.length > 1 && name === lastClip) {
    name = list[(list.indexOf(name) + 1) % list.length];
  }
  lastClip = name;
  return name;
}

function playSound(kind = 'ok') {
  // 静音不是禁止：照常走播放链路，只是音量为 0（播放完成回调、状态机都不受影响）。
  if (!SOUND_OWNER) return;
  const pack = SOUND_PACKS[kind];
  if (!pack || !pack.length) return beep(kind);
  const name = pickClip(pack.map((n) => `${n}.mp3`));
  if (name) playFile(name, kind);
}

// 主动发声：语音片段与提示音合池随机（他说要"一起随机"）
function playVoiceRandom() {
  // 同上：静音只压音量，不跳过这一发。
  if (!SOUND_OWNER) return;
  const chimes = Object.values(SOUND_PACKS).flat().map((n) => `${n}.mp3`);
  const pool = [...VOICE_FILES.map((f) => `voice/${f}`), ...chimes];
  const name = pickClip(pool);
  if (name) playFile(name, 'tap');
}
// —— 兜底的合成音（片段放不出来时用）——
// ok = 上行两音；bad = 下行两音；alarm = 三声提醒
let audioCtx = null;
function beep(kind = 'ok') {
  // 同上：静音时仍排程，只是把峰值压到 0.0001（exponentialRamp 不接受 0）。
  if (!SOUND_OWNER) return;
  const peak = soundMuted ? 0.0001 : 0.11;
  try {
    audioCtx = audioCtx ?? new (window.AudioContext || window.webkitAudioContext)();
    const t0 = audioCtx.currentTime;
    const seq = kind === 'bad' ? [[392, 0], [311, 0.13]]
      : kind === 'alarm' ? [[659, 0], [880, 0.15], [659, 0.3]]
        : [[523, 0], [784, 0.1]];
    for (const [freq, at] of seq) {
      const o = audioCtx.createOscillator();
      const g = audioCtx.createGain();
      o.type = 'sine';
      o.frequency.value = freq;
      g.gain.setValueAtTime(0.0001, t0 + at);
      g.gain.exponentialRampToValueAtTime(peak, t0 + at + 0.02);
      g.gain.exponentialRampToValueAtTime(0.0001, t0 + at + 0.22);
      o.connect(g);
      g.connect(audioCtx.destination);
      o.start(t0 + at);
      o.stop(t0 + at + 0.26);
    }
  } catch { /* 放不出来就算了 */ }
}
function flash(text, kind = '') {
  // 面板内 toast 转发到气泡窗：由「对话框 → 操作提示」开关控制，默认开。
  // 中枢状态提示（pushStatus）走另一条路，不受这个开关影响。
  if (dialoguePrefs.toastInBubble !== false) {
    try { api.toastBubble?.(text, kind); } catch { /* 老壳没这个口也不影响本地 toast */ }
  }
  if (!toastEl) return;
  toastEl.textContent = text;
  toastEl.className = `on ${kind}`;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { toastEl.className = kind; }, 2600);
}

function dotCenter() {
  const r = dot.getBoundingClientRect();
  return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
}

function inRect(rect, x, y, pad) {
  return x >= rect.left - pad && x <= rect.right + pad && y >= rect.top - pad && y <= rect.bottom + pad;
}

// 贴边收纳的胶囊几何：竖胶囊（贴左/右）14×70、横胶囊（贴上/下）70×14，都按 DOT_SCALE 缩放。
// 命中给一圈容差，细条才好点。普通态仍是整圆 EXIT 半径。
const PILL_SHORT = 7;   // 胶囊短边半宽
const PILL_LONG = 35;   // 胶囊长边半高
const PILL_PAD = 12;    // 命中容差（px，随缩放）
function isPill() {
  return !!dockState && dockState.phase === 'half' && mode === 'collapsed';
}
// 唯一的「点在圆标/胶囊上」判定 —— 穿透、悬停、拖动、点击全走这里，别再各写一份半径。
function onDotAt(x, y) {
  const c = dotCenter();
  const s = DOT_SCALE;
  if (isPill()) {
    const vertical = dockState.side === 'left' || dockState.side === 'right';
    const dx = Math.abs(x - c.x);
    const dy = Math.abs(y - c.y);
    const hw = (vertical ? PILL_SHORT : PILL_LONG) * s + PILL_PAD;
    const hh = (vertical ? PILL_LONG : PILL_SHORT) * s + PILL_PAD;
    return dx <= hw && dy <= hh;
  }
  return Math.hypot(x - c.x, y - c.y) <= EXIT * s;
}

// —— 几何命中 ——
function onBubbleAt(x, y) {
  if (!cardBubble || getComputedStyle(cardBubble).display === 'none') return false;
  return inRect(cardBubble.getBoundingClientRect(), x, y, 3);
}
// 蓝泡泡 / 对话栏缩略：窗口穿透时也要放行鼠标，否则点不到
function onDotQuickAt(x, y) {
  for (const id of ['dotQuick', 'selToolBubble']) {
    const box = document.getElementById(id);
    if (!box || getComputedStyle(box).display === 'none') continue;
    if (inRect(box.getBoundingClientRect(), x, y, 3)) return true;
  }
  return false;
}

function hitTest(x, y) {
  if (confirmOpen) return true;   // 主题化确认框盖住整个窗：必须全窗可点，否则按钮点不到
  if (chatOpen() || memOpen() || editorOpen()) return true; // 面板盖住整个窗，全部可点
  if (onBubbleAt(x, y)) return true;   // 右下绿色小泡必须能点到（窗口穿透要放行）
  if (onDotQuickAt(x, y)) return true; // 图标下方两个缩略开关同理
  if (mode === 'ring') {
    const c = dotCenter();
    const r = Math.hypot(x - c.x, y - c.y);
    // 盘缩小后，窗里多出来的空白要还回去（不然点桌面还是被它吃掉）
    const outer = (interactive ? R_OUT + 8 : R_OUT + 4) * RING_SCALE;
    return r <= outer;
  }
  if (onDotAt(x, y)) return true;
  if (mode === 'card' && cardOpen && inRect(card.getBoundingClientRect(), x, y, interactive ? 8 : 4)) return true;
  return false;
}

// 关穿透要留宽限期：关盘 / 拖完停住时光标还在圆标上，人再按一次右键，
// 那一下如果窗口已经回到穿透就落到下层窗口了（没有任何事件能救）。
const PASSIVE_GRACE_MS = 300;
let passiveTimer = null;

function setInteractive(next) {
  if (next) {
    clearTimeout(passiveTimer);
    passiveTimer = null;
    if (interactive) return;
    interactive = true;
    api.setPassthrough(false);
    renderStatus();
    return;
  }
  if (!interactive || passiveTimer) return;
  passiveTimer = setTimeout(() => {
    passiveTimer = null;
    if (dragging || !interactive) return;
    interactive = false;
    api.setPassthrough(true);
    renderStatus();
  }, PASSIVE_GRACE_MS);
}

function renderStatus() {
  // 2026-12-03：在线状态只由头像右下角绿点 + body 的 hub-* class 表达。
  dot.classList.toggle('offline', view.hubState !== 'online');
  // 绿泡只显示中枢状态：换色靠 class，文字徽标只改内容（不闪、不循环动画）
  document.body.classList.toggle('hub-offline', view.hubState === 'offline');
  document.body.classList.toggle('hub-connecting', view.hubState === 'connecting');
  setTextIfChanged(document.getElementById('hubBadge'),
    ({ online: '中枢在线', connecting: '中枢连接中', offline: '中枢断开' })[view.hubState] ?? '中枢状态');
}

function setMode(next) {
  if (mode === next) return;
  mode = next;
  // 只换 mode-* 这一个类：直接用 className 赋值会把 has-dotimg / side-right 一起清掉
  // （2026-11-12 的「右键之后图标变回去」就是这么来的：自定义图被抹成「溪」字）
  const rest = document.body.className.replace(/\bmode-[a-z]+\b/g, '').trim();
  document.body.className = `${rest} mode-${next}`.trim();
  api.setLayout(next);
}

// —— 信息卡 ——
// 2026-11-25 重排：桌面权限/今日会话收进「其他」浮层，状态网格只留五项
const CELLS = ['brain.model', 'voice.impl', 'voice.model', 'qq', 'wallet', 'last'];
const LEVEL_CLASS = { ok: 'ok', warn: 'warn', bad: 'bad', off: 'off', busy: 'warn', unk: 'off' };

// 2026-12-03 17:27：幂等写 DOM。中枢快照约 1.5s 推一次，renderCard 每次都无条件
// 给 60+ 个节点赋 textContent/className，哪怕值没变——浏览器仍会删旧文本节点再建新节点，
// 鼠标停在卡片上时正好撞上重建，看着就是「闪一下」。统一走这里，值没变就不碰 DOM。
function setTextIfChanged(el, text) {
  if (!el) return;
  const v = text == null ? '' : String(text);
  if (el.textContent !== v) el.textContent = v;
}
function setAttrIfChanged(el, name, value) {
  if (!el) return;
  const v = value == null ? '' : String(value);
  if (el.getAttribute(name) !== v) el.setAttribute(name, v);
}

function fmt(m) {
  if (!m) return '—';
  const { value, unit } = m;
  const num = typeof value === 'number' ? value : String(value);
  if (!unit) return String(num);
  if (unit === '¥') return `¥${num}`;
  // 中文单位前留个空格（「37 次」），符号单位不留（「65%」）
  return /[^\x00-\x7F]/.test(unit) ? `${num} ${unit}` : `${num}${unit}`;
}

// 2026-11-25：信息面板「副本陪玩」按钮 —— 状态从 raid.companion 指标读（中枢广播）。
function updateRaidCompanionBtn() {
  const btn = document.getElementById('raidCompanionBtn');
  if (!btn) return;
  const m = view.metrics.get('raid.companion');
  const raw = String(m?.value ?? '').trim();
  const on = raw && !['关', 'off', '0', 'false'].includes(raw);
  // 现在是输入框下方的胶囊按钮（.tgl），不是 cell 行，直接写按钮文字
  setTextIfChanged(btn, on ? `陪玩·${raw}` : '陪玩·关');
  btn.classList.toggle('on', !!on);
  setAttrIfChanged(btn, 'title', on
    ? `副本陪玩中：${raw}（点一下关掉）`
    : '开关副本陪玩：开时读当前游戏、自动看图喊机制（只读屏幕+说话，不碰键鼠）');
}

// 2026-12-05：信息面板「解说陪玩」按钮 —— 状态从 play.companion 指标读（中枢广播）。
function updatePlayCompanionBtn() {
  const btn = document.getElementById('playCompanionBtn');
  if (!btn) return;
  const m = view.metrics.get('play.companion');
  const raw = String(m?.value ?? '').trim();
  const on = raw && !['关', 'off', '0', 'false'].includes(raw);
  setTextIfChanged(btn, on ? `解说·${raw}` : '解说·关');
  btn.classList.toggle('on', !!on);
  setAttrIfChanged(btn, 'title', on
    ? `解说陪玩中：${raw}（点一下关掉）`
    : '开关解说陪玩：开箱即用、不录档案，画面明显变化时说一句短评（30 秒间隔、每天 20 次上限；只读屏幕+说话）');
}
// 2026-11-27：信息面板「完全权限」按钮。状态从 fullAccess 指标读（中枢广播）。
function updateFullAccessBtn() {
  const btn = document.getElementById('fullAccessBtn');
  if (!btn) return;
  const raw = String(view.metrics.get('fullAccess')?.value ?? '').trim();
  const on = raw === '全' || raw === 'on' || raw === 'true';
  setTextIfChanged(btn, on ? '权限·全' : '权限·严');
  btn.classList.toggle('on', !!on);
  btn.classList.toggle('warn', !!on);
  setAttrIfChanged(btn, 'title', on
    ? '完全权限中：不再逐次确认、不再要观察授权；硬规则仍生效、动作全程留痕（点一下关掉）'
    : '完全权限：开时不再逐次确认、不再要观察授权；deny/三档/群聊隔离/记忆改写锁定仍生效');
}
function toggleFullAccess() {
  const cid = crypto.randomUUID?.() ?? `fullaccess-${Date.now()}`;
  const raw = String(view.metrics.get('fullAccess')?.value ?? '').trim();
  const on = raw === '全' || raw === 'on' || raw === 'true';
  const label = on ? '关闭完全权限' : '开启完全权限';
  // 2026-11-28 修：开权限要确认一次（中枢 danger:!on）。必须像 sendDangerAction
  // 那样登记 pendingAction —— 否则 applyActionEvent 的 `if (!pendingAction...) return`
  // 会把 confirming 事件吞掉：中枢在等确认，壳上却没条没提示，60 秒后自动取消。
  // 关权限不 danger，中枢直接执行，登记了也会在 done 分支正常清掉。
  pendingAction = { cid, label };
  confirmCid = null;
  api.sendAction?.('hub/fullAccess', {}, cid)
    .then((r) => { if (!r?.ok) { pendingAction = null; flash(`权限开关没成：${r?.reason ?? r?.error ?? '中枢没连上'}`, 'bad'); } })
    .catch(() => { pendingAction = null; flash('权限开关发不出去', 'bad'); });
  flash(`已发出：${label}`);
}

// 2026-11-25 重排：切换按钮 + 「其他」浮层六项，当前值都跟指标刷新
// 2026-12-06：大脑模型入口改到信息卡「大脑 / 模型」格，按钮与 brainPresetLabel 已删。
let mediaPanelOpen = false;   // 播放面板开合状态（IPC 没有回读，按钮自己记）
function updateToggleRow() {
  const media = document.getElementById('mediaBtn');
  if (media) {
    setTextIfChanged(media, mediaPanelOpen ? '▶ 播放中' : '▶ 播放');
    media.classList.toggle('on', !!mediaPanelOpen);
  }
  updateOtherEditor();
}
  // 2026-11-28 用户看着截图定的合并：同类只占一行，功能不丢。
// QQ通路→QQ 花瓣（二级里有「切通路」）；语音引擎→声音 花瓣；TTS 音色 2026-12-03 提到「其他」一级。
// 2026-12-02 权限合一：这行「权限」与信息卡 fullAccessBtn 是同一个开关——
// 都读 fullAccess 指标、都走 toggleFullAccess()。文件权限（工作区/整机）单独一行，功能不丢。
const OTHER_ROWS = [
  { key: 'permission', label: '权限', action: 'fullAccess' },
  { key: 'files', label: '文件权限', setting: 'files' },
  { key: 'replies', label: '今日会话' },
  // 2026-12-03：QQ 群白名单，写入走危险动作确认条。
  { key: 'qqGroup', label: '群白名单', setting: 'qqGroup' },
  { key: 'theme', label: '主题', setting: 'theme' },
  // 2026-12-03 12:27：音色从「声音」二级提到「其他」一级，点开就是音色列表 + 两步添加向导。
  { key: 'voiceTone', label: '音色', setting: 'voiceTone' },
  // 2026-12-03：面板字号。作用于全体面板（含信息卡）；主桌面圆标与覆盖层不动。
  { key: 'panelFont', label: '面板字号', setting: 'panelFont' },
  // 2026-12-03：列表行高。选项浮层 / 语音输出 / 备忘列表的一行高度，用户自己定。
  { key: 'rowHeight', label: '列表行高', setting: 'rowHeight' },
  // 2026-12-02：界面显示名可改。只改显示称呼，代码标识符 lingxi / 人格正本不动。
  { key: 'agentName', label: '名字', setting: 'agentName' },
  // 2026-12-01：按用户要求收进来——语音输出设备（原来在设置行）、重启中枢软重置
  { key: 'audioOut', label: '语音输出', setting: 'audioOut' },
  // 2026-12-01：气泡上的样式/颜色/字号工具条收进来，气泡只留拖拽 + Esc
  { key: 'dialogue', label: '对话框', setting: 'dialogue' },
  // 2026-12-03 16:00：用户自己的两个本地游戏辅助脚本，启停走壳的本地 IPC（不进中枢能力）。
  { key: 'yaoye', label: '摇曳窗口', setting: 'yaoye' },
  { key: 'keyflood', label: '按键连发', setting: 'keyflood' },
  { key: 'restartHub', label: '重启中枢', action: 'restartHub' },
];
// 高频 metric 事件不都跟「其他」浮层有关：只有这些指标变了才需要重刷七行值。
// 状态项指标（item.metricId）另由 otherItemMetricIds 在菜单/布局变化时收集，别在这写第二份清单。
const OTHER_METRIC_KEYS = new Set([
  'fullAccess', 'desktop', 'qq.today', 'replies', 'memory.facts',
  'voice.engine', 'voice.tone', 'qq.route', 'files.mode', 'qq.groups',
  'gameScript.yaoye', 'gameScript.keyflood',
]);
let otherItemMetricIds = new Set();
function otherMetricTouched(id) {
  return OTHER_METRIC_KEYS.has(id) || otherItemMetricIds.has(id);
}
function otherValue(key) {
  if (key === 'agentName') return displayName();
  // 2026-12-02 权限合一：和信息卡「权限·全/严」按钮同一真相源、显示同一档位。
  // 中枢 fullAccess 指标的值就是「全」/「严」，别再做桌面/文件两级拼串。
  if (key === 'permission') {
    const raw = String(view.metrics.get('fullAccess')?.value ?? '').trim();
    return raw === '全' || raw === 'on' || raw === 'true' ? '全' : (raw || '严');
  }
  // 今日会话：QQ 今天的消息数（中枢真实计数），没有就退回会话数，再没有显「—」
  if (key === 'replies') {
    const today = view.metrics.get('qq.today');
    if (today && today.value != null) return fmt({ value: today.value, unit: '次' });
    return view.sessions.size ? `${view.sessions.size} 次` : fmt(view.metrics.get('replies') ?? view.metrics.get('memory.facts'));
  }
  if (key === 'ttsEngine') return String(view.metrics.get('voice.engine')?.value ?? '—');
  if (key === 'voiceTone') return String(view.metrics.get('voice.tone')?.value ?? '—');
  if (key === 'qqRoute') return String(view.metrics.get('qq.route')?.value ?? '—');
  if (key === 'qqGroup') return String(view.metrics.get('qq.groups')?.value ?? '—');
  if (key === 'files') {
    const v = String(view.metrics.get('files.mode')?.value ?? '').trim();
    return v === '整机' || v === 'machine' ? '整机' : '工作区';
  }
  if (key === 'theme') return THEME_NAME[document.body.dataset.theme] ?? document.body.dataset.theme ?? '—';
  if (key === 'panelFont') return `${panelFontLabel(panelFontZoom)} · ${Math.round(panelFontZoom * 100)}%`;
  if (key === 'rowHeight') return `${rowHeightLabel(listRowHeight)} · ${listRowHeight}px`;
  if (key === 'audioOut') return voiceSinkId ? (voiceSinkLabel || '虚拟声卡').slice(0, 14) : '系统默认';
  if (key === 'dialogue') {
    const d = dialoguePrefs || {};
    const name = { b5: '漫画泡', b1: '方框', b3: '长条', b03: '角线', b04: '云朵' }[d.style] || '长条';
    return `${name} · ${d.followTheme === false ? '自定色' : '主题色'} · ${d.font || 22}px`;
  }
  if (key === 'yaoye') return String(view.metrics.get('gameScript.yaoye')?.value ?? '未运行');
  if (key === 'keyflood') return String(view.metrics.get('gameScript.keyflood')?.value ?? '未运行');
  if (key === 'restartHub') return '›';
  return '—';
}
// 「其他」是一张连续清单：三行状态 + 六瓣菜单按功能交错排序，不再有「菜单」分组标题。
// 菜单真相源仍是 PETALS + mergedItems()，这里只换呈现位置，不另建一份菜单清单。
// 顺序表用 status:key / petal:label 匹配；花瓣被改名或新增时落到末尾，按原 order 排，不会丢项。
const OTHER_ROW_ORDER = [
  'status:permission', 'status:files', 'petal:QQ', 'status:qqGroup', 'petal:声音',
  'status:replies', 'petal:她的能力', 'petal:记忆与账',
  'petal:桌面', 'status:theme', 'status:voiceTone', 'status:panelFont', 'status:rowHeight', 'status:agentName', 'status:audioOut', 'status:dialogue',
  'status:yaoye', 'status:keyflood', 'status:restartHub', 'petal:设置与修复',
];
const otherRowRank = (kind, key) => {
  const i = OTHER_ROW_ORDER.indexOf(`${kind}:${key}`);
  return i < 0 ? OTHER_ROW_ORDER.length + (kind === 'petal' ? 1 : 0) : i;
};
// 2026-12-04：「其他」15 项全平铺太长。常用 5 项单独一行常驻平铺，其余按类归纳。
// 2026-12-04 复核：分组不再做成抽屉——分类头只是标签，组内项一次平铺可见，点选即生效。
// 只是呈现分组 —— OTHER_ROWS / PETALS 一项不删，权限、音色等真源都不变。
const OTHER_FREQUENT = ['permission', 'voiceTone', 'panelFont', 'rowHeight', 'theme'];
const OTHER_GROUPS = [
  { id: 'look', label: '外观与名字', match: (r) => r.kind === 'status' && r.key === 'agentName' },
  { id: 'sound', label: '声音与对话', match: (r) => r.kind === 'status' && (r.key === 'audioOut' || r.key === 'dialogue') },
  { id: 'tools', label: '小工具', match: (r) => r.kind === 'status' && (r.key === 'yaoye' || r.key === 'keyflood') },
  { id: 'system', label: '系统与 QQ', match: (r) => r.kind === 'status' && ['files', 'qqGroup', 'replies', 'restartHub'].includes(r.key) },
  { id: 'menus', label: '她的菜单', match: (r) => r.kind === 'petal' },
];
let otherRowsKey = '';
let activePetalId = null;
let activeOtherGroup = '';   // 当前打开的「其他」分类二级面板 id（空=主视图）
let petalActionKey = '';
const petalItemsKey = (items) => items.map((i) => `${i.id}:${i.label}:${i.kind ?? ''}:${i.metricId ?? ''}:${i.danger ? 1 : 0}`).join('|');
// 2026-12-03 19:50：面板字号 / 列表行高的主入口收进「其他」清单，滑块直接嵌在行右侧。
// 滑块自己的按住/点击/滚轮都拦冒泡：拖滑块不会误开预设浮层；点左半边仍可展开预设档位。
function mountOtherRange(btn, v, key) {
  btn.classList.add('range-row');
  const isFont = key === 'panelFont';
  const range = document.createElement('input');
  range.type = 'range';
  range.className = 'range-input';
  range.dataset.range = key;
  range.min = isFont ? '100' : '24';
  range.max = isFont ? '150' : '56';
  range.step = isFont ? '5' : '2';
  range.setAttribute('aria-label', isFont ? '面板字号（%）' : '列表行高（px）');
  range.title = isFont ? '拖动或滚轮调节，上滚放大（全体面板）' : '拖动或滚轮调节，上滚增高（选项 / 语音输出 / 备忘 / 其他清单）';
  const val = document.createElement('span');
  val.className = 'range-val';
  val.dataset.range = key;
  v.append(range, val);
  for (const type of ['pointerdown', 'mousedown', 'click']) {
    range.addEventListener(type, (e) => e.stopPropagation());
  }
  range.addEventListener('input', (e) => {
    if (isFont) previewPanelFont(Number(e.target.value) / 100);
    else previewRowHeight(Number(e.target.value));
  });
  range.addEventListener('change', (e) => {
    if (isFont) {
      commitPanelFont(Number(e.target.value) / 100);
      flash(`面板字号：${Math.round(panelFontZoom * 100)}%（全体面板）`, 'ok');
    } else {
      commitRowHeight(Number(e.target.value));
      flash(`列表行高：${listRowHeight}px · 字号 ${rowFontForHeight(listRowHeight)}px`, 'ok');
    }
  });
  const onWheel = (e) => {
    if (isFont) stepPanelFontByWheel(e, Number(range.value) / 100, range);
    else stepRowHeightByWheel(e, Number(range.value), range);
  };
  range.addEventListener('wheel', onWheel, { passive: false });
  btn.addEventListener('wheel', onWheel, { passive: false });
}
// 所有「其他」行（状态项 + 她的菜单花瓣），主视图常用项与二级面板共用同一份清单。
function allOtherRows() {
  return [
    ...OTHER_ROWS.map((r) => ({ kind: 'status', key: r.key, label: r.label, order: 0, row: r, rank: otherRowRank('status', r.key) })),
    ...PETALS.map((p) => ({ kind: 'petal', key: p.id, label: p.label, order: p.order ?? 100, petal: p, rank: otherRowRank('petal', p.label) })),
  ].sort((a, b) => a.rank - b.rank || a.order - b.order);
}
// 建一行的 DOM（提到模块级：主视图常用项 / 二级面板组内项都用它，逻辑不变）。
function makeOtherRow(entry) {
    const btn = document.createElement('button');
    btn.type = 'button';
    const k = document.createElement('span'); k.className = 'k'; k.textContent = entry.label;
    const v = document.createElement('span'); v.className = 'v'; v.textContent = '—';
    if (entry.kind === 'status' && (entry.key === 'panelFont' || entry.key === 'rowHeight')) {
      mountOtherRange(btn, v, entry.key);
    }
    if (entry.kind === 'status') {
      btn.dataset.k = entry.key;
      if (entry.row.setting) btn.classList.add('selectable');
      btn.addEventListener('click', async (e) => {
        e.stopPropagation();
        // 2026-12-02 权限合一：这行和信息卡 fullAccessBtn 调同一个 toggleFullAccess，
        // 开权限的确认条走同一条 pendingAction 链路（中枢 also 只认 shell origin）。
        if (entry.row.action === 'fullAccess') { closeOther(); toggleFullAccess(); return; }
        // 2026-12-01：重启中枢软重置——确认后交给壳的 hub:restart，记忆账本保留
        if (entry.row.action === 'restartHub') {
          if (await askConfirm('重启中枢？当前对话会中断，记忆和账本保留。', { title: '重启中枢', okText: '重启' })) {
            api.restartHub?.();
            flash('正在重启中枢…');
          }
          return;
        }
        if (!entry.row.setting) return;   // 今日会话：只是展示
        closeOther();
        // 语音输出用专门的设备浮层（ audioOutEditor ），不是通用选项列表
        if (entry.row.setting === 'audioOut') { closeSetOpt(); closeTeamVol(); openAudioOutEditor(); return; }
        if (entry.row.setting === 'dialogue') { closeSetOpt(); closeTeamVol(); openDialogueEditor(); return; }
        if (entry.row.setting === 'agentName') { closeSetOpt(); closeTeamVol(); openNameEditor(); return; }
        openSetOpt(entry.row.setting, entry.row.label, true);
      });
    } else {
      btn.dataset.petal = entry.key;
      btn.classList.add('other-petal');
      btn.addEventListener('click', (e) => { e.stopPropagation(); openPetalActions(entry.key); });
    }
  btn.append(k, v);
  return btn;
}
function buildOtherRows() {
  const list = document.getElementById('otherList');
  if (!list) return;
  const key = PETALS.map((p) => `${p.id}:${p.label}:${p.order ?? ''}`).join('|');
  if (key === otherRowsKey) return;
  otherRowsKey = key;
  const rows = allOtherRows();
  list.textContent = '';
  // 常用项常驻平铺在最上面
  for (const entry of rows) {
    if (entry.kind === 'status' && OTHER_FREQUENT.includes(entry.key)) list.appendChild(makeOtherRow(entry));
  }
  // 2026-12-04 三次反馈：其余项「分类收起 + 点击进一个新面板」。
  // 主视图每个分类只留一行（分类名 + 项数 + ›），点开进二级面板列出该类全部项。
  for (const g of OTHER_GROUPS) {
    const members = rows.filter((r) => g.match(r));
    if (!members.length) continue;
    const head = document.createElement('button');
    head.type = 'button'; head.className = 'other-group-head'; head.dataset.group = g.id;
    const cnt = document.createElement('span'); cnt.className = 'v'; cnt.textContent = `${members.length} ›`;
    head.append(Object.assign(document.createElement('span'), { className: 'k', textContent: g.label }), cnt);
    head.addEventListener('click', (e) => { e.stopPropagation(); openOtherGroup(g.id); });
    list.appendChild(head);
  }
}
// 2026-12-04：点分类头进二级面板，列出该类全部项（复用花瓣二级面板的容器 + 返回按钮）。
// 每项都走 makeOtherRow，跟主视图同一套点击逻辑，功能一项不丢。
function openOtherGroup(groupId) {
  const g = OTHER_GROUPS.find((x) => x.id === groupId);
  const list = document.getElementById('petalActionList');
  const main = document.getElementById('otherMain');
  const title = document.getElementById('otherTitle');
  if (!g || !list) return;
  activePetalId = null;
  activeOtherGroup = g.id;
  const members = allOtherRows().filter((r) => g.match(r));
  list.textContent = '';
  // 2026-12-05：列表顶部的「‹ 返回」去掉——头部已有「右键返回」提示，这一行纯占位置。
  for (const entry of members) list.appendChild(makeOtherRow(entry));
  if (main) main.hidden = true;
  list.hidden = false;
  if (title) title.textContent = g.label;
}
function showOtherMainView() {
  const main = document.getElementById('otherMain');
  const actions = document.getElementById('petalActionList');
  const title = document.getElementById('otherTitle');
  activePetalId = null;
  activeOtherGroup = '';
  petalActionKey = '';
  if (main) main.hidden = false;
  if (actions) actions.hidden = true;
  if (title) title.textContent = '其他';
}
function otherBack() {
  const actions = document.getElementById('petalActionList');
  if (actions && !actions.hidden) {
    // 2026-12-05 修：按真实层级后退，别一右键就跳回「其他」主视图。
    // 三级（花瓣动作，activePetalId）→ 退回来源分类；二级（activeOtherGroup）→ 退回主视图。
    if (activePetalId) {
      const from = activeOtherGroup;
      activePetalId = null;
      if (from) openOtherGroup(from);
      else showOtherMainView();
      return;
    }
    if (activeOtherGroup) { showOtherMainView(); return; }
  }
  document.getElementById('otherEditor')?.classList.remove('on');
}
function openPetalActions(petalId) {
  const list = document.getElementById('petalActionList');
  const main = document.getElementById('otherMain');
  const title = document.getElementById('otherTitle');
  if (!list) return;
  const petal = PETALS.find((p) => p.id === petalId);
  const items = mergedItems(petalId);
  activePetalId = petalId;
  petalActionKey = petalItemsKey(items);
  list.textContent = '';
  // 2026-12-05：同上，去掉列表里的「‹ 返回」，靠头部「右键返回」提示后退。
  // 「语音引擎」仍在「声音」二级；TTS 音色 2026-12-03 提到「其他」一级，这里不再重复挂。
  if (petal?.label === '声音') {
    for (const opt of [{ label: '语音引擎', setting: 'ttsEngine' }]) {
      const b = document.createElement('button');
      b.type = 'button';
      const k = document.createElement('span'); k.className = 'k'; k.textContent = opt.label;
      const v = document.createElement('span'); v.className = 'v'; v.textContent = '›';
      b.append(k, v);
      b.addEventListener('click', (e) => {
        e.stopPropagation(); closeOther(); openSetOpt(opt.setting, opt.label, true);
      });
      list.appendChild(b);
    }
  }
  if (!items.length) {
    const empty = document.createElement('button');
    empty.type = 'button'; empty.disabled = true;
    const k = document.createElement('span'); k.className = 'k'; k.textContent = '这一瓣暂时没有项';
    const v = document.createElement('span'); v.className = 'v';
    empty.append(k, v);
    list.appendChild(empty);
  }
  for (const item of items) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.dataset.item = item.id;
    if (item.danger) btn.classList.add('warn');
    const k = document.createElement('span'); k.className = 'k'; k.textContent = item.label;
    const v = document.createElement('span'); v.className = 'v';
    v.textContent = item.metricId ? (view.metrics.get(item.metricId) ? fmt(view.metrics.get(item.metricId)) : '—') : '›';
    if (item.metricId) v.dataset.metric = item.metricId;
    btn.append(k, v);
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      if (item.kind === 'S') {
        const mm = view.metrics.get(item.metricId);
        flash(`${item.label}：${mm ? fmt(mm) : '暂无数据'}`, 'info');
        return;
      }
      document.getElementById('otherEditor')?.classList.remove('on');
      selectItem(item);
    });
    list.appendChild(btn);
  }
  if (main) main.hidden = true;
  list.hidden = false;
  if (title) title.textContent = petal?.label ?? '菜单';
}

function updateOtherEditor() {
  buildOtherRows();
  // 菜单一变就重收状态项指标，applyEvent 用它过滤高频 metric，不必每次遍历全部项。
  otherItemMetricIds = new Set();
  for (const p of PETALS) {
    for (const item of mergedItems(p.id)) if (item.metricId) otherItemMetricIds.add(item.metricId);
  }
  const list = document.getElementById('otherList');
  if (!list) return;
  for (const btn of list.querySelectorAll('button[data-k]')) {
    const k = btn.dataset.k;
    // 字号/行高行的 .v 是滑块容器，读数由 paintOtherRanges 写，别被通用状态覆盖成纯文字。
    if (!btn.classList.contains('range-row')) setTextIfChanged(btn.querySelector('.v'), otherValue(k));
    // 权限行的 warn 跟着「全」走（和信息卡按钮同一状态），不再看文件权限档
    if (k === 'permission') btn.classList.toggle('warn', otherValue('permission') === '全');
  }
  paintOtherRanges();
  for (const btn of list.querySelectorAll('button[data-petal]')) {
    setTextIfChanged(btn.querySelector('.v'), `${mergedItems(btn.dataset.petal).length} ›`);
  }
  const actions = document.getElementById('petalActionList');
  // 动作列表开着时菜单变了就原地重建，免得点到已下架的 actionId。
  if (activePetalId && actions && !actions.hidden) {
    const items = mergedItems(activePetalId);
    if (petalItemsKey(items) !== petalActionKey) { openPetalActions(activePetalId); return; }
  }
  // 分类二级面板开着时，值班指标/值也要跟着刷新（复用主视图那套 data-k 更新）。
  if (activeOtherGroup && actions && !actions.hidden) {
    for (const btn of actions.querySelectorAll('button[data-k]')) {
      const k = btn.dataset.k;
      if (!btn.classList.contains('range-row')) setTextIfChanged(btn.querySelector('.v'), otherValue(k));
      if (k === 'permission') btn.classList.toggle('warn', otherValue('permission') === '全');
    }
  }
  for (const v of actions?.querySelectorAll('.v[data-metric]') ?? []) {
    const mm = view.metrics.get(v.dataset.metric);
    setTextIfChanged(v, mm ? fmt(mm) : '—');
  }
}

function renderCard() {
  updateRaidCompanionBtn();
  updatePlayCompanionBtn();
  updateFullAccessBtn();
  updateToggleRow();
  for (const id of CELLS) {
    const cell = card.querySelector(`.cell[data-k="${id}"]`);
    if (!cell) continue;
    // 「记忆」优先 memory.facts；「语音」用 tts.state（适配器实际发的 id，不是 voice）
    const m = id === 'wallet'
      ? {
          value: [
            // 值不一定是字符串（预览桩给过对象），先收成字符串再替换，免得太严就地抛错
            (() => { const v = view.metrics.get('balance')?.value; return v == null ? '' : String(v).replace('CNY', '¥'); })(),
            view.metrics.get('cost.account')?.value ? '今账户 ' + view.metrics.get('cost.account').value : '',
            view.metrics.get('cost.today')?.value ? '她 ' + view.metrics.get('cost.today').value : '',
          ].filter(Boolean).join(' · ') || '—',
          level: view.metrics.get('balance')?.level ?? 'ok',
        }
      : id === 'brain.model'
      ? { value: view.metrics.get('brain.model')?.value ?? '—', level: view.metrics.get('brain')?.level ?? 'ok' }
      : id === 'hub'
      ? { value: ({ online: '在线', connecting: '连接中', offline: '断开' })[view.hubState] ?? '—', level: view.hubState === 'online' ? 'ok' : 'warn' }
      : id === 'memory'
      ? (view.metrics.get('memory.facts') ?? view.metrics.get('memory'))
      : id === 'voice.impl'
        // 2026-12-04：这格要显「语音后台在不在线 + 当前引擎版本」，不是端口。
        // 原来分支写成 id === 'voice'，CELLS 里根本没这个 id，所以一直落回 voice.impl
        // 的端口值（截图里的 9882）。状态真相取适配器发的 tts.state，
        // 版本取 voice.engine（GSVI 原音色 / Genie 轻量）；端口全称留在 label 里悬停看。
        ? (() => {
            const impl = view.metrics.get('voice.impl');
            const st = view.metrics.get('tts.state');
            const engine = view.metrics.get('voice.engine');
            const raw = String(st?.value ?? '').trim();
            const state = raw === 'online' ? '在线' : (raw || String(impl?.value ?? '—'));
            // 引擎名 → 带底模版本的可读文案。voice.engine 本身是「GSVI · 原音色」，
            // 这里只改格子里显示的那行，不动指标原值（设置项靠 /GSVI/ 匹配它）。
            const engineRaw = String(engine?.value ?? '').trim();
            const ver = /GSVI/i.test(engineRaw) ? 'GSV-Lite v2'
              : /Genie/i.test(engineRaw) ? 'Genie 轻量' : '';
            return {
              label: engineRaw ? `${impl?.label ?? '语音'} · ${engineRaw}` : (impl?.label ?? '语音'),
              value: ver ? `${state} · ${ver}` : state,
              level: st?.level ?? impl?.level ?? 'ok',
            };
          })()
        : view.metrics.get(id);
    // 引擎专属格子：data-engine-only="gsvi" 的那格（模型音色）在 Genie 时中枢不发指标，
    // 没值就整格收起。.cell 是 display:flex，hidden 属性压不住，用内联样式。
    const engineOnly = cell.dataset.engineOnly;
    const wantDisplay = engineOnly && !view.metrics.has(id) ? 'none' : '';
    if (cell.style.display !== wantDisplay) cell.style.display = wantDisplay;
    const wantClass = `cell ${LEVEL_CLASS[m?.level] ?? ''}`;
    if (cell.className !== wantClass) cell.className = wantClass;
    const valueText = fmt(m);
    setTextIfChanged(cell.querySelector('.v'), valueText);
    // 红灯 + 带 fix 指针 → 可点修复（fix 是适配器声明的动作 id）
    const fixable = !!(m?.fix && m.level && m.level !== 'ok');
    cell.classList.toggle('fixable', fixable);
    setAttrIfChanged(cell, 'title', fixable
      ? `${m.label ?? id}：${valueText}\n点一下：${m.fixLabel ?? '修一下'}`
      : `${m?.label ?? id}：${valueText}`);
    if (fixable) {
      if (cell.dataset.fix !== m.fix) cell.dataset.fix = m.fix;
    } else if (cell.dataset.fix) {
      delete cell.dataset.fix;
    }
  }
  // 2026-11-14 他定：卡上不再标「今天 N 条 · 回了 N 次」—— 占地方，也不像「她此刻」。
  // summary 指标本身留着（菜单「她在做什么」还读它）；这里只在没连上时露一句。
  // 2026-12-04：CSS 里 #cardSummary 最终是 display:none（2298 行覆盖旧的 flex），
  // 这里仍用内联 style 显式切换显示/隐藏，不受 CSS 层叠影响，也不需要 hidden 属性。
  if (view.hubState === 'online') {
    if (cardSummary.style.display !== 'none') cardSummary.style.display = 'none';
    setTextIfChanged(cardSummary, '');
  } else {
    if (cardSummary.style.display !== '') cardSummary.style.display = '';
    setTextIfChanged(cardSummary, '中枢没接上');
  }
  // 动作固定成摘要下面的一行：真机卡片只有 340px 宽，长句子会把按钮挤到自己换行、
  // 左对齐孤零零挂在下面（2026-11-14 抓图发现）。行固定了，位置就不随字数变。
  let actionsEl = document.getElementById('cardActions');
  if (!actionsEl) {
    actionsEl = document.createElement('div');
    actionsEl.id = 'cardActions';
    cardSummary.insertAdjacentElement('afterend', actionsEl);
  }
  actionsEl.textContent = '';
  {
    // X24：对话入口不占摘要行，固定在面板右下角
    // 2026-12-04：这里原本把 IIFE 结果赋给 chatBtn 却从没读过 —— 去掉赋值，副作用（建按钮）保留。
    (() => {
      let b = document.getElementById('chatFab');
      if (!b) {
        b = document.createElement('button');
        b.id = 'chatFab';
        b.type = 'button';
        b.className = 'chat-fab';
        b.title = '跟她说话';
        b.textContent = '跟她说';
        // 2026-11-25：按他要求做成开关 —— 对话面板开着时再点就收起来。
        // 信息卡是独立面板窗，openChat() 只会 panelOpen（重复显示），必须走 panelToggle。
        b.addEventListener('click', (e) => {
          e.stopPropagation();
          if (VIEW !== 'chat') { closeRing(); api.panelToggle?.('chat'); return; }
          openChat();
        });
        card.appendChild(b);
      }
      return b;
    })();
  }

  // 2026-11-25：卡片头部的「退出」统一由 HTML 里唯一的红色 #cardExit 承担 ——
  // 它**直接退出程序**（见本文件下面 cardExit 的点击处理，2026-11-25 改的），不是收起卡片。
  // 原先 renderCard 每次往 #cardTimeBox 动态塞的灰色 .quitbtn 已删，别再出现两个「退出」。
  // 2026-12-01：动作行不再常驻按钮——「重启中枢」和「语音输出」都收进「其他」一级清单
  // （见 OTHER_ROWS）。逐项修复仍走红灯格子。
  // 卡片顶部时间已由 updateCardClock() 独立维护为实时时钟（日期+时分+悬停农历），
  // 不再用 view.lastTs 覆盖，否则中枢一来消息就把当前时间打回"最后响应时间"。
  const footText = document.getElementById('cardFootText') ?? cardFoot;
  setTextIfChanged(footText, view.lastNotice || `中枢：${{ connecting: '连接中', online: '在线', offline: '断开' }[view.hubState]}`);
  renderMemos();
}

// —— 红灯格：点一下修（fix 指针来自适配器，走既有动作状态机）——
const cardGrid = document.getElementById('cardGrid');
const fixbar = document.getElementById('fixbar');
const fixbarText = document.getElementById('fixbarText');
const fixbarOk = document.getElementById('fixbarOk');
const fixbarNo = document.getElementById('fixbarNo');

// 2026-11-25：条上等的是哪一发。原来只认 confirmCid（壳自己发的），
// 中枢发起的要另记一个，不能让两个串台。
let fixbarCid = null;

// 2026-11-27 V1.1：code_run 确认详情（纯数据，不解析成指令）
let fixbarDetail = null;
const fixbarCodeBtn = document.getElementById('fixbarCodeBtn');
const codeViewMask = document.getElementById('codeViewMask');
const codeViewText = document.getElementById('codeViewText');

// 把确认详情拼成短摘要；完整代码走「看代码」，不在小条里塞长文本。
function formatConfirmText(label, detail) {
  if (!detail || !detail.code) return `要执行：${label}？`;
  const lines = [
    `要跑一段 ${detail.lang || '?'} 代码？`,
    `理由：${detail.reason || '（没写）'}`,
    `目录：${detail.cwd || '（配置的工作目录）'}`,
    `超时：${detail.timeoutMs ? detail.timeoutMs + 'ms' : '默认'}`,
    `代码 ${detail.code.length} 字（点「看代码」查看完整内容）`,
  ];
  return lines.join('\n');
}

function showFixbar(text, cid = null, detail = null) {
  fixbarCid = cid ?? null;
  fixbarDetail = detail;
  fixbarText.textContent = text;
  // white-space 由 CSS 设 pre-line；有代码详情才显示「看代码」
  fixbarCodeBtn?.classList.toggle('hidden', !(detail && detail.code));
  fixbar.classList.remove('hidden');
  reportCardHeight();
}

function hideFixbar() {
  fixbarCid = null;
  fixbarDetail = null;
  fixbarCodeBtn?.classList.add('hidden');
  fixbar.classList.add('hidden');
  reportCardHeight();
}

// 完整代码查看：textContent 写入，绝不 innerHTML —— 模型生成的代码可能是 HTML/脚本。
fixbarCodeBtn?.addEventListener('click', (e) => {
  e.stopPropagation();
  if (!codeViewMask || !codeViewText) return;
  codeViewText.textContent = fixbarDetail?.code ?? '(没有代码)';
  codeViewMask.classList.remove('hidden');
  setInteractive?.(true);
});
document.getElementById('codeViewClose')?.addEventListener('click', (e) => {
  e.stopPropagation();
  codeViewMask?.classList.add('hidden');
  setInteractive?.(false);
});

function runFix(actionId, label) {
  const cid = crypto.randomUUID?.() ?? `f${Date.now()}`;
  pendingAction = { cid, label };
  confirmCid = null;
  hideFixbar();
  flash(`修一下：${label}`);
  api.sendAction?.(actionId, {}, cid)
    .then((r) => { if (!r?.ok) { pendingAction = null; flash(`发不出去：${r?.reason ?? '中枢没连上'}`, 'bad'); } })
    .catch(() => { pendingAction = null; flash('发不出去', 'bad'); });
}

// 2026-12-01：委托绑在按钮真正的容器 #cardActions（它是 #cardSummary 的兄弟节点）。
// 「重启中枢」已收进「其他」一级清单，这里只留逐项修复的兼容分支。
document.getElementById('cardActions')?.addEventListener('click', (e) => {
  const b = e.target.closest('.fixbtn[data-fix]');
  if (!b) return;
  runFix(b.dataset.fix, b.dataset.label ?? '修一下');
});

// 2026-12-06：两格就地切换入口（显示内容一律不动，只接点击）：
//   「大脑 / 模型」→ 选预设；「语音」（在线·GSV-Lite v2）→ 选音色。
// 放在 fixable 分支之前：这两格点一下总是先开列表（与原先红灯修复不同）。
cardGrid?.addEventListener('click', (e) => {
  const clickCell = e.target.closest('.cell[data-k]');
  if (clickCell && (clickCell.dataset.k === 'brain.model' || clickCell.dataset.k === 'voice.impl')) {
    e.stopPropagation();
    closeOther();
    if (clickCell.dataset.k === 'brain.model') openSetOpt('brain', '大脑模型');
    else openSetOpt('voiceTone', '音色');
    return;
  }
  const cell = e.target.closest('.cell.fixable');
  if (!cell?.dataset.fix) return;
  const id = cell.dataset.k;
  const m = id === 'memory'
    ? (view.metrics.get('memory.facts') ?? view.metrics.get('memory'))
    : view.metrics.get(id);
  runFix(cell.dataset.fix, m?.fixLabel ?? '修一下');
});

// 2026-11-25：条上等的那一发由 fixbarCid 决定 —— 壳自己发的、中枢发起的都走这两个键
fixbarOk?.addEventListener('click', () => {
  const cid = fixbarCid ?? confirmCid ?? hubConfirm?.cid;
  if (cid) api.sendControl?.('confirm', cid);
  hideFixbar();
});

fixbarNo?.addEventListener('click', () => {
  const cid = fixbarCid ?? confirmCid ?? hubConfirm?.cid;
  if (cid) api.sendControl?.('cancel', cid);
  hideFixbar();
});

// —— 便笺 ——
const undones = () => view.memos.filter((m) => !m.done);

function memoDueLabel(m) {
  if (m?.cond) {
    const op = { '<=': '≤', '>=': '≥', '>': '>', '<': '<' }[m.cond.op] ?? m.cond.op;
    return `条件 ${m.cond.field === 'price' ? '' : m.cond.field + ' '}${op} ${m.cond.value}`;
  }
  if (!m?.hhmm) return '';
  return m.repeat === 'daily' ? `每天 ${m.hhmm}` : m.hhmm;
}

function renderMemos() {
  const items = undones();
  setTextIfChanged(memoText, items.length
    ? items.map((m) => (memoDueLabel(m) ? `${m.text}（${memoDueLabel(m)}）` : m.text)).join('；')
    : '空着，点一下记一件');
  memoText.classList.toggle('empty', items.length === 0);

  if (!memoEditor.classList.contains('on')) return;
  // 2026-12-03 19:30：编辑器开着时，中枢快照每 1.5s 到这里一次；
  // 之前整表重建，鼠标停在「×」删除按钮上会闪。内容没变就不重建。
  const memoKey = view.memos.map((m) => `${m.id}:${m.done ? 1 : 0}:${m.text}:${m.dueAt ?? ''}:${m.repeat ?? ''}`).join('|');
  if (memoList.dataset.key === memoKey) return;
  memoList.dataset.key = memoKey;
  memoList.textContent = '';
  if (!view.memos.length) {
    const li = document.createElement('li');
    li.className = 'none';
    li.textContent = '还没有提醒。待办直接写；要定时写「买电池 @21:30」；要看行情写「看沪深300 #条件 沪深300 price <= 2500」。';
    memoList.appendChild(li);
    return;
  }
  for (const m of view.memos) {
    const li = document.createElement('li');
    li.classList.toggle('done', !!m.done);
    const t = document.createElement('span');
    t.className = 't';
    t.textContent = m.text;
    const due = memoDueLabel(m);
    if (due) {
      const d = document.createElement('span');
      d.className = 'due';
      d.textContent = due;
      t.appendChild(d);
    }
    t.addEventListener('click', () => sendMemo('toggle', { id: m.id }));
    const x = document.createElement('button');
    x.className = 'x';
    x.textContent = '×';
    x.title = '删掉';
    x.addEventListener('click', (e) => { e.stopPropagation(); sendMemo('remove', { id: m.id }); });
    li.append(t, x);
    memoList.appendChild(li);
  }
}

function sendMemo(op, args) {
  api.memoOp?.(op, args)
    .then((r) => { if (!r?.ok) flash(`提醒：${r?.reason ?? '中枢没连上'}`, 'bad'); })
    .catch(() => flash('提醒：发不出去', 'bad'));
}

function openMemoEditor() {
  memoEditor.classList.add('on');
  card.classList.add('editing');
  renderMemos();
  setTimeout(() => memoInput.focus(), 30);
}

function closeMemoEditor() {
  memoEditor.classList.remove('on');
  card.classList.remove('editing');
  memoInput.value = '';
}

function addMemoFromInput() {
  const text = memoInput.value.trim();
  if (!text) return;
  sendMemo('add', { text });
  memoInput.value = '';
  memoInput.focus();
}

memoBar?.addEventListener('click', () => { openMemoEditor(); });
memoClose?.addEventListener('click', () => closeMemoEditor());
// 便笺面板上点右键 = 退回信息面板（不弹径向盘、不弹浏览器菜单；划词复制时保留选区）
memoEditor?.addEventListener('contextmenu', (e) => {
  if (!memoEditor.classList.contains('on')) return;
  e.preventDefault();
  e.stopPropagation();
  if (hasTextSelection()) return;
  closeMemoEditor();
});
memoAdd?.addEventListener('click', addMemoFromInput);
// 2026-12-02：提醒面板的「+ 条件」按钮已撤掉（用户要求）。#条件 语法仍可在输入里直接写，
// 由中枢 hub/memos.js 解析，不需要单独按钮。
memoInput?.addEventListener('keydown', (e) => {
  // IME 安全：选字中的 Enter 不当作提交
  if (e.key === 'Enter' && !e.isComposing && e.keyCode !== 229) { e.preventDefault(); addMemoFromInput(); }
  if (e.key === 'Escape') { e.stopPropagation(); closeMemoEditor(); }
});

// 2026-11-28 用户定：不要透明度显隐，卡片开出即常亮。
// 关闭只走卡头 × / 右键 / Esc；主进程 100ms 光标轮询仍保留（管穿透与悬停面板）。

function openCard() {
  if (VIEW !== 'card') { api.panelOpen?.('card'); return; }
  setTimeout(reportCardHeight, 80);
  cardOpen = true;
  card.classList.add('on');
  card.setAttribute('aria-hidden', 'false');
  setMode('card');
  renderCard();
}

function closeCard() {
  if (VIEW !== 'main') { api.panelClose?.('chat'); return; }
  cardOpen = false;
  card.classList.remove('on');
  card.setAttribute('aria-hidden', 'true');
  closeMemoEditor();
  if (mode === 'card') setMode('collapsed');
}

// —— 主题化确认框（替代原生浏览器确认框）——
// 原生确认框是 Windows 白底黑字，跟换肤完全脱节。这里用 #confirmMask + CSS 令牌，
// 跟随 body[data-theme]。窗口平时是穿透的，弹框期间 hitTest 放行整窗、强制可点。
let confirmOpen = false;
let confirmResolve = null;
function closeConfirm(result) {
  if (!confirmOpen) return;
  confirmOpen = false;
  document.getElementById('confirmMask')?.classList.add('hidden');
  // 输入模式：把输入框的值随结果一起带回去（取消时传 null，别把空串当有效输入）
  const input = document.getElementById('confirmInput');
  const payload = input && !input.hidden ? (result ? input.value.trim() : null) : !!result;
  if (typeof confirmResolve === 'function') { const fn = confirmResolve; confirmResolve = null; fn(payload); }
  setInteractive(false);
}
function askConfirm(text, { title = displayName(), okText = '确定', noText = '取消', danger = false } = {}) {
  const mask = document.getElementById('confirmMask');
  if (!mask) return Promise.resolve(false);   // 没这个节点就不放行危险操作，别静默退出
  // 上一个还没答就再来一个：先按取消收掉，避免两个 resolve 打架
  if (confirmOpen) closeConfirm(false);
  confirmOpen = true;
  const input = document.getElementById('confirmInput');
  if (input) input.hidden = true;   // 复用同一套确认框，普通确认不带输入框
  document.getElementById('confirmTitle').textContent = title;
  document.getElementById('confirmText').textContent = text;
  const okBtn = document.getElementById('confirmOk');
  const noBtn = document.getElementById('confirmNo');
  okBtn.textContent = okText;
  noBtn.textContent = noText;
  okBtn.classList.toggle('primary', !danger);
  mask.classList.remove('hidden');
  setInteractive(true);   // 关穿透：否则按钮点不到（见 hitTest 首行）
  return new Promise((resolve) => { confirmResolve = resolve; okBtn.focus?.(); });
}
// 主题化输入框：Electron 下 window.prompt 不弹窗（白名单加群就栽在这），统一走确认框同款皮肤。
// 返回 Promise<string|null>：确定 → 去首尾空格的值；取消 → null。
function askInput(text, { title = displayName(), placeholder = '', okText = '确定', noText = '取消' } = {}) {
  const mask = document.getElementById('confirmMask');
  const input = document.getElementById('confirmInput');
  if (!mask || !input) return Promise.resolve(null);
  if (confirmOpen) closeConfirm(false);
  confirmOpen = true;
  document.getElementById('confirmTitle').textContent = title;
  document.getElementById('confirmText').textContent = text;
  input.value = '';
  input.placeholder = placeholder;
  input.hidden = false;
  const okBtn = document.getElementById('confirmOk');
  const noBtn = document.getElementById('confirmNo');
  okBtn.textContent = okText;
  noBtn.textContent = noText;
  okBtn.classList.add('primary');
  mask.classList.remove('hidden');
  setInteractive(true);
  return new Promise((resolve) => { confirmResolve = resolve; input.focus?.(); });
}
document.getElementById('confirmOk')?.addEventListener('click', (e) => { e.stopPropagation(); closeConfirm(true); });
document.getElementById('confirmNo')?.addEventListener('click', (e) => { e.stopPropagation(); closeConfirm(false); });
document.addEventListener('keydown', (e) => {
  if (!confirmOpen) return;
  if (e.key === 'Escape') { e.preventDefault(); closeConfirm(false); }
  else if (e.key === 'Enter') { e.preventDefault(); closeConfirm(true); }
}, true);

// 卡片头部的红色「退出」：直接退出程序（2026-11-25 用户定的：只留这一个红色退出）
// 2026-11-25 复核修：这一下会把中枢一起停掉，加一次确认，别因误触丢一整天状态。
// 2026-11-26：确认框改主题化（见上 askConfirm）。
// 卡头 ×：只关信息卡，不退出程序。独立卡片窗关整窗，主窗收卡。
document.getElementById('cardClose')?.addEventListener('click', (e) => {
  e.stopPropagation();
  if (VIEW === 'card') api.panelClose?.('card');
  else closeCard();
});

document.getElementById('cardExit')?.addEventListener('click', async (e) => {
  e.stopPropagation();
  if (!await askConfirm('退出桌面灵溪？中枢会一起停。', { title: '退出', okText: '退出', danger: true })) return;
  api.quit();
});

// 圆标旁三个小控件：绿泡=运行状态星图、蓝泡=划词工具条、对话栏缩略=快捷对话栏。
// 2026-12-02：每个都能独立「拖动移动 / 滚轮缩放 / 右键复位」，位置与大小存 localStorage，
// 重启后保留。点击仍是原来的开关，拖动超过 3px 才当移动，不会误触。
const CHIP_STORE_KEY = 'dotChipLayout.v1';
const CHIP_DEFAULTS = {
  green: { x: 30, y: 30, s: 1 },   // 默认中心 (62,62)，相对圆标中心 (32,32)
  blue: { x: 15, y: 37, s: 1 },    // 默认中心 (47,69)，绿泡与缩略条的中点
  quick: { x: 0, y: 44.5, s: 1 },  // 默认中心 (32,76.5)，圆标下方
};
const CHIP_LABEL = { green: '绿泡', blue: '蓝泡', quick: '对话栏缩略' };
const CHIP_EL = {
  green: cardBubble,
  blue: document.getElementById('selToolBubble'),
  quick: document.getElementById('dotQuick'),
};
const CHIP_HANDLE = {
  green: cardBubble,
  blue: document.getElementById('selToolBubble'),
  quick: document.getElementById('quickBarMini'),
};
const chipLayout = {};
function loadChipLayout() {
  for (const [key, d] of Object.entries(CHIP_DEFAULTS)) chipLayout[key] = { ...d };
  try {
    const saved = JSON.parse(localStorage.getItem(CHIP_STORE_KEY) || 'null') || {};
    for (const key of Object.keys(CHIP_DEFAULTS)) {
      const v = saved[key];
      if (!v) continue;
      for (const f of ['x', 'y', 's']) {
        const n = Number(v[f]);
        if (Number.isFinite(n)) chipLayout[key][f] = n;
      }
    }
  } catch { /* 存储坏了就用默认位置 */ }
  for (const key of Object.keys(CHIP_DEFAULTS)) {
    const c = chipLayout[key];
    c.x = Math.max(-260, Math.min(260, c.x));
    c.y = Math.max(-260, Math.min(260, c.y));
    c.s = Math.max(0.5, Math.min(3, c.s));
  }
}
function saveChipLayout() {
  try { localStorage.setItem(CHIP_STORE_KEY, JSON.stringify(chipLayout)); } catch { /* 禁用存储就只在内存 */ }
}
// 拖动时限制在窗口内，免得把控件拖出透明窗后点不回来。
function chipFreeLimit() {
  const d = document.getElementById('dot');
  const w = window.innerWidth || 700, h = window.innerHeight || 700;
  const cx = (d?.offsetLeft ?? w / 2) + (d?.offsetWidth ?? 64) / 2;
  const cy = (d?.offsetTop ?? h / 2) + (d?.offsetHeight ?? 64) / 2;
  const s = Math.max(0.5, Number(DOT_SCALE) || 1);
  return {
    x: Math.max(8, (Math.min(cx, w - cx) - 6) / s),
    y: Math.max(8, (Math.min(cy, h - cy) - 6) / s),
  };
}
function clampChipToWindow(key) {
  const c = chipLayout[key]; if (!c) return;
  const lim = chipFreeLimit();
  c.x = Math.max(-lim.x, Math.min(lim.x, c.x));
  c.y = Math.max(-lim.y, Math.min(lim.y, c.y));
}
function applyChip(key) {
  const el = CHIP_EL[key], c = chipLayout[key];
  if (!el || !c) return;
  el.style.right = 'auto';
  el.style.bottom = 'auto';
  el.style.left = `calc(50% + ${c.x.toFixed(2)}px)`;
  el.style.top = `calc(50% + ${c.y.toFixed(2)}px)`;
  el.style.transformOrigin = '50% 50%';
  el.style.transform = `translate(-50%, -50%) scale(${c.s.toFixed(3)})`;
}
function applyAllChips() { for (const key of Object.keys(CHIP_DEFAULTS)) applyChip(key); }
loadChipLayout();

// 蓝泡 / 缩略条的启用态真源都在主进程，这里只发 toggle + 跟随广播。
const selBubble = CHIP_EL.blue;
const quickMini = CHIP_HANDLE.quick;
function applySelToolState(on) {
  const next = !!on;
  selBubble?.classList.toggle('off', !next);
}
function applyQuickBarState(on) {
  const next = !!on;
  quickMini?.classList.toggle('on', next);
}
api.onSelToolState?.(applySelToolState);
api.selToolState?.().then(applySelToolState).catch(() => {});
api.onQuickBarState?.(applyQuickBarState);
api.quickBarState?.().then(applyQuickBarState).catch(() => {});

for (const [key, handle] of Object.entries(CHIP_HANDLE)) {
  if (!handle) continue;
  let drag = null, suppressClick = false;
  handle.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    e.stopPropagation();   // 别让窗体的「左键拖圆标 / 开输入框」抢走
    drag = { id: e.pointerId, sx: e.screenX, sy: e.screenY,
      x: chipLayout[key].x, y: chipLayout[key].y, moved: false };
    suppressClick = false;
    try { handle.setPointerCapture(e.pointerId); } catch { /* 没有 capture 也能拖 */ }
  });
  handle.addEventListener('pointermove', (e) => {
    if (!drag || e.pointerId !== drag.id) return;
    e.stopPropagation();
    const dx = e.screenX - drag.sx, dy = e.screenY - drag.sy;
    if (!drag.moved && Math.hypot(dx, dy) < 3) return;
    drag.moved = true;
    const s = Math.max(0.5, Number(DOT_SCALE) || 1);
    chipLayout[key].x = drag.x + dx / s;
    chipLayout[key].y = drag.y + dy / s;
    clampChipToWindow(key);
    applyChip(key);
  });
  const finishChipDrag = (e) => {
    if (!drag || e.pointerId !== drag.id) return;
    e.stopPropagation();
    if (drag.moved) { suppressClick = true; saveChipLayout(); }
    try { handle.releasePointerCapture?.(drag.id); } catch { /* 忽略 */ }
    drag = null;
  };
  handle.addEventListener('pointerup', finishChipDrag);
  handle.addEventListener('pointercancel', finishChipDrag);
  handle.addEventListener('click', (e) => {
    e.stopPropagation();
    if (suppressClick) { suppressClick = false; return; }
    if (key === 'green') greenChipToggle();
    else if (key === 'blue') api.selToolToggle?.();
    else api.quickBarToggle?.();
  });
  handle.addEventListener('wheel', (e) => {
    e.preventDefault(); e.stopPropagation();   // 别触发全局滚轮缩放圆标
    const f = e.deltaY < 0 ? 1.08 : 1 / 1.08;
    chipLayout[key].s = Math.max(0.5, Math.min(3, chipLayout[key].s * f));
    applyChip(key);
    saveChipLayout();
    flash(`${CHIP_LABEL[key]}：${Math.round(chipLayout[key].s * 100)}%`);
  }, { passive: false });
  handle.addEventListener('contextmenu', (e) => {
    e.preventDefault(); e.stopPropagation();   // 不走窗体「右键返回上一步」
    chipLayout[key] = { ...CHIP_DEFAULTS[key] };
    applyChip(key);
    saveChipLayout();
    flash(`${CHIP_LABEL[key]}：位置与大小已复位`);
  });
}

// 圆标右下小泡（绿泡）：随中枢状态变色，点击开/关运行状态星图，不弹徽标/提示，也不开信息卡。
// 拖动 / 滚轮 / 右键复位由上面的三个小控件布局模块统一处理；这里只保留点击契约。
function greenChipToggle() { api.panelToggle?.('brain'); }

// —— 径向盘 ——
function mergedItems(containerId) {
  const box = PETALS.find((c) => c.id === containerId);
  const accepts = box?.accepts ?? [containerId];
  // 平铺清单优先（壳自己分组）；老中枢只给分组时退回 hubMenu
  const fromHub = view.items.length
    ? view.items.filter((i) => accepts.includes(i.petal))
    : (hubMenu[containerId] ?? []).map((i) => ({ ...i, source: 'hub' }));
  const grouped = (view.menuGrouped?.[containerId] ?? []).map((i) => ({ ...i, source: 'hub' }));
  const merged = fromHub.length ? fromHub : grouped;
  const local = Object.entries(LOCAL_MENU)
    .filter(([cat]) => accepts.includes(cat))
    .flatMap(([, items]) => items);
  // 先给本地项留位置（「退出」order 90，直接 slice 会被静默丢掉）
  const localSorted = [...local].sort((a, b) => (a.order ?? 100) - (b.order ?? 100));
  const room = Math.max(1, ITEMS_CAP - localSorted.length);
  const hubSorted = [...merged].sort((a, b) => (a.order ?? 100) - (b.order ?? 100)).slice(0, room);
  return [...hubSorted, ...localSorted].sort((a, b) => (a.order ?? 100) - (b.order ?? 100));
}

// —— 盘的缩放：数值来自统一控制器（不再自己存 localStorage）——
let RING_SCALE = 1;

function applyRingScale() {
  // 用 CSS 变量而不是内联 transform：这样开盘动画（CSS keyframes）能和滚轮缩放叠加，
  // 否则 fill-mode 会把内联 transform 一直压住。
  document.documentElement.style.setProperty('--ring-scale', String(RING_SCALE));
}

async function selectItem(item) {
  if (!item) return;
  if (item.id === 'local.restartHub') {
    if (await askConfirm('重启中枢？正在执行的动作会中断。', { title: '重启中枢', okText: '重启' })) api.restartHub?.();
    return;
  }
  // 2026-11-28 复核收口：从「其他 → 设置与修复 → 退出」走这条路比卡片红键短，
  // 误触成本更高，和卡片退出 / 重启中枢一样必须过一次主题化确认（不弹系统窗）。
  if (item.id === 'local.quit') {
    if (await askConfirm('退出桌面灵溪？中枢会一起停。', { title: '退出', okText: '退出', danger: true })) api.quit();
    return;
  }
  if (item.id === 'local.cycleMode') {
    const CYCLE = ['collapsed', 'card', 'chat', 'ring'];
    const i = CYCLE.indexOf(mode);
    const next = CYCLE[(i + 1) % CYCLE.length];
    setMode(next);
    flash(`形态：${next === 'collapsed' ? '圆标' : next === 'card' ? '信息卡' : next === 'chat' ? '聊天' : '星盘'}`, 'info');
    return;
  }
  if (item.id === 'local.brain') { api.panelOpen?.('brain'); return; }
  if (item.id === 'local.log') {
    api.openLog?.().then((r) => {
      if (r?.ok) flash('已打开日志', 'ok');
      else flash(`日志打不开：${r?.reason ?? '没连上壳'}`, 'bad');
    }).catch(() => flash('日志打不开', 'bad'));
    return;
  }
  if (item.id === 'local.sessionLog') {
    api.openSessionLog?.().then((r) => {
      if (r?.ok) flash(`已打开本次日志（${r.count} 条）`, 'ok');
      else flash(`本次日志打不开：${r?.reason ?? '没连上壳'}`, 'bad');
    }).catch(() => flash('本次日志打不开', 'bad'));
    return;
  }
  if (item.id === 'local.filterReload') {
    api.filterReload?.().then((r) => {
      if (r?.ok && r?.acked) flash('词库已重载', 'ok');
      else flash(`词库没重载：${r?.reason ?? '中枢没回应'}`, 'bad');
    }).catch(() => flash('词库没重载', 'bad'));
    return;
  }
  if (item.id === 'local.editor') { openMenuEditor(); return; }
  if (item.id === 'local.chat') { openChat(); return; }
  if (item.id === 'local.history') { openHistory(); return; }
  if (item.id === 'local.ledger') { openLedger(); return; }
  if (item.id === 'local.soundtest') { playVoiceRandom(); flash('随机放一条（提示音或语音）'); return; }
  if (item.id === 'local.autostart') { toggleAutostart(); return; }
  if (item.id === 'local.live2d') { window.desk?.live2dToggle?.(); flash('角色形象：开 / 关'); return; }
  if (item.id === 'local.captions') { window.desk?.captionsToggle?.(); flash('游戏语音字幕：开 / 关（选 VoiceMeeter 输出后点开始听）'); return; }
  if (item.id === 'local.dialogue') { window.desk?.dialogueToggle?.(); flash('对话框：开 / 关（她说话时文字显示在气泡里）'); return; }
  if (item.id === 'local.mediaPanel') {
    api.mediaPanel?.('show').then((r) => {
      if (!r?.ok) { flash('播放面板没打开', 'bad'); return; }
      flash('播放面板已打开', 'ok');
    }).catch(() => flash('播放面板没打开', 'bad'));
    return;
  }
  if (item.id === 'local.pickIcon') { pickIcon(); return; }
  if (item.kind === 'L' || item.kind === 'C') {
    flash(`${item.label}（本地动作还没接）`, 'warn');
    return;
  }
  if (item.kind === 'S') {
    // 状态项：显示指标值，别当动作发出去
    const mm = view.metrics.get(item.metricId);
    flash(`${item.label}：${mm ? fmt(mm) : '暂无数据'}`, 'info');
    return;
  }
  // A 类：发出去，结果全靠中枢的状态机回推（不在这里猜）
  const cid = (crypto.randomUUID?.() ?? `c${Date.now()}${Math.random().toString(16).slice(2)}`);
  const actionId = item.actionId ?? item.id;
  pendingAction = { cid, label: item.label };
  confirmCid = null;
  api.sendAction?.(actionId, item.payload ?? {}, cid)
    .then((r) => { if (!r?.ok) { pendingAction = null; flash(`发不出去：${r?.reason ?? '中枢没连上'}`, 'bad'); } })
    .catch(() => { pendingAction = null; flash('发不出去', 'bad'); });
  flash(`已发出：${item.label}`);
}

// 中枢回的动作状态（pending → confirming → executing → done/failed）
function applyActionEvent(e) {
  const state = e.payload?.state;  console.info('action:', state, e.payload?.id ?? '', e.correlationId ?? '');
  // 声音放在 pendingAction 判断**之前**：对话回话（chat）没有 pendingAction，
  // 之前正因为这条早退，回话完成从来不响（2026-11-13）。
  const soundTarget = String(e.payload?.id ?? '');
  const quiet = soundTarget.startsWith('tts.') || soundTarget.startsWith('audio.');
  if (!quiet) {
    if (state === 'confirming') playSound('approval');
    else if (state === 'done') playSound(soundTarget.startsWith('memory.') ? 'saved' : 'ok');
    else if (state === 'failed') playSound('bad');
  }
  // 2026-11-25：中枢发起的待确认动作（origin=hub，比如预测提议落地）。
  // 它没有「发出这一发的窗口」，所以不能挂在 pendingAction 上。确认条那条 fixbar 在 #card 里，
  // 而主窗把 #card 显示关掉了（style.css `body[data-view="main"] #card`）—— 所以：
  // 主进程负责把卡片窗打开并推一条 hub:confirm-ask，确认条只在卡片窗里出现。
  const origin = e.payload?.origin;
  // 2026-11-27 19:40 决定：code_run 改回打字确认，不弹 UI 确认条。
  // 壳确认条那条路的 done 结果不回灌对话（实测「没收到回执」）；打字确认走
  // isConfirmReply → confirmTool → result.replay 原样回灌，四要素完整。
  // 确认条只留给 origin='hub' 的中枢自发起动作。
  const uiConfirm = origin === 'hub';
  if (uiConfirm && e.correlationId) {
      if (state === 'confirming') {
        const detail = e.payload?.confirmDetail ?? null;
        hubConfirm = { cid: e.correlationId, label: String(e.payload?.label ?? '一个动作'), detail };
        if (VIEW === 'card') showFixbar(formatConfirmText(hubConfirm.label, detail), hubConfirm.cid, detail);
        else flash(`有件事等你确认：${hubConfirm.label}（详情见卡片窗）`, 'warn');
        return;
      }
    if (hubConfirm && e.correlationId === hubConfirm.cid) {
      if (state === 'executing') {
        if (VIEW === 'card') hideFixbar();
        flash(`执行中：${hubConfirm.label}`);
        return;
      }
      if (state === 'done') flash(`✓ ${hubConfirm.label}`, 'ok');
      else if (state === 'failed') flash(`✗ ${hubConfirm.label}：${e.payload?.error ?? '失败'}`, 'bad');
      else if (state === 'cancelled' || state === 'unknown') flash(`已取消：${hubConfirm.label}`, 'warn');
      if (['done', 'failed', 'cancelled', 'unknown'].includes(state)) {
        hubConfirm = null;
        if (VIEW === 'card') hideFixbar();
      }
      return;
    }
  }
  if (!pendingAction || e.correlationId !== pendingAction.cid) return;
  if (state === 'confirming') {
    confirmCid = pendingAction.cid;
    if (cardOpen) showFixbar(`要执行：${pendingAction.label}？`, pendingAction.cid);
    flash(`要确认：${pendingAction.label} —— 点中心确认，右键取消`, 'warn');
  } else if (state === 'executing') {
    flash(`执行中：${pendingAction.label}`);
  } else if (state === 'done') {
    hideFixbar();
    flash(`✓ ${pendingAction.label}`, 'ok');
    pendingAction = null;
    confirmCid = null;
  } else if (state === 'failed') {
    hideFixbar();
    flash(`✗ ${pendingAction.label}：${e.payload?.error ?? '失败'}`, 'bad');
    pendingAction = null;
    confirmCid = null;
  } else if (state === 'cancelled') {
    hideFixbar();
    flash(`已取消：${pendingAction.label}`, 'warn');
    pendingAction = null;
    confirmCid = null;
  }
}

// —— 中枢数据 ——
function applyEvent(e) {
  if (!e?.payload) return;
  if (e.type === 'metric') {
    view.metrics.set(e.payload.id, e.payload);
    view.lastTs = Math.max(view.lastTs, e.ts ?? 0);
    // 显存/内存按钮跟着游戏态走：本地语音适配器 +（开了的话）工作台
    if (e.payload.id === 'workbench.game' || e.payload.id === 'tts.state') refreshGameModeBtn();
    // 盘开着时指标变了要重画一次，否则「群对话·开/关」停在旧值
    if (ringOpen && ringSlots.some((s) => s.item?.metricId === e.payload.id)) scheduleRingRedraw();
  } else if (e.type === 'session') {
    if (e.payload.gone) view.sessions.delete(e.payload.id);
    else view.sessions.set(e.payload.id, e.payload);
    view.lastTs = Math.max(view.lastTs, e.ts ?? 0);
  } else if (e.type === 'notice') {
    // 后台合成好的一句：直接用桌面这只放出来
    if (e.payload.playAudio) {
      // 2026-11-26：所有 TTS 语音一律走播放队列。
      // 原来短句（stream!==true）走 playFile 打断式，开头 stopSpeaking() 会清空队列——
      // 连着朗读两段时，后一句（短）把前一句（长）掐掉，听着就是「只念前面一段」。
      // 显式打断仍由「他开口 / 按住 F3 / 按停止」的 stopSpeaking() 负责，不受这里影响。
      playVoice(String(e.payload.playAudio), 0.85);
      return;
    }
    // 外部（DSH 插件）喊的那一声：只放音，不弹提示，也别进对话面板
    if (e.payload.deskSound) {
      playSound(e.payload.deskSound === 'ask' ? 'ask' : 'ok');
      return;
    }
    // quiet：外部程序吵的那一声，只出声、不出字、不进历史（声音已在上面放过了）
    if (e.payload.quiet) return;
    view.lastNotice = e.payload.title ? `${e.payload.title}：${e.payload.text ?? ''}` : String(e.payload.text ?? '');
    if (e.payload.alarm) playSound('alarm');
    if (e.payload.id === 'tokens.round') playSound('cost');
    flash(view.lastNotice, e.payload.level === 'alert' ? 'bad' : e.payload.level === 'warn' ? 'warn' : '');
    // 她主动说的：面板里标出来（不是回答谁），顺便在「语音片段 ∪ 提示音」里随机播一条
    if (e.payload.title === 'DSH' && e.payload.chat) {
      chatLine('her', 'DSH：' + String(e.payload.text ?? ''));
    }
    if (e.payload.chat && e.payload.proactive) {
      playVoiceRandom();
      chatLine('her', '（她主动）' + String(e.payload.text ?? ''));
      if (!chatOpen()) flash(`${displayName()}：${String(e.payload.text ?? '').slice(0, 24)}`);
    }
    // 别的渠道（QQ / 微信）来的：直接追加到面板，标一下来源
    if (e.payload.chat && !e.correlationId && e.payload.channel && e.payload.channel !== 'desktop') {
      const ch = String(e.payload.channel);
      const who = ch === 'qq' ? 'QQ 阿锦' : ch === 'wechat' ? '微信 阿锦' : '阿锦';
      const chLabel = ch === 'qq' ? 'QQ' : ch === 'wechat' ? '微信' : ch;
      pulseDotReply();
      if (e.payload.userText) chatLine('me', `${who}：${e.payload.userText}`);
      chatLine('her', String(e.payload.text ?? ''));
      if (!chatOpen()) flash(`${chLabel} 收到一句，她回了：${String(e.payload.text ?? '').slice(0, 24)}`);
    }
    // 她回话了：填到对话面板里；有 TTS 就顺带念出来
    if (e.payload.chat && e.correlationId && e.correlationId === chatCid) {
      pulseDotReply();
      const isTeamAsk = e.correlationId === teamAskCid;   // 关键命令「？问题」（队友/代说）：答案必须念出来
      teamAskCid = null;
      settleChat(String(e.payload.text ?? ''));
      // 普通聊天：语音合成没关掉就念（「待命」中枢会自动拉起）。
      // 关键命令（队友/代说）：答案就是要念出来的，TTS 未就绪时也发——中枢 managed 会拉起，
      // 否则「拉起中」这几秒正好撞上大脑思考，答案就静默不念了（用户以为念了其实没念）。
      const ttsState = view.metrics.get('tts.state')?.value;
      if (isTeamAsk || ttsState === 'online' || ttsState === '待命') {
        // 2026-12-04 修：主窗和面板窗各自收到同一条回复、各自发一次 TTS ——
        // 两边的 ttsSeq 都从 0 起，同一毫秒就是同一个 cid，中枢按「已在飞行中」拒掉一条；
        // 就算 cid 不同也会双播。回复只需要念一次，固定交给主窗（圆标窗一直开着）。
        // 面板窗照常显示回复文字，只是不重复发 TTS。
        if (VIEW === 'main') {
          // 这是「她的回复」自动念出来，不是用户发的话 —— 打标记，
          // 主进程别把它压进 ↑↓ 历史（否则翻出来的「我发过的」里混着她的回答）。
          // 2026-11-28：原用 Date.now() 作 cid，同一毫秒两次回话会撞号，改成单调递增序号。
          api.sendAction?.('tts.speak', { text: String(e.payload.text ?? ''), fromReply: true },
            `tts-${++ttsSeq}-${Date.now()}`);
        }
      }
    }
  } else if (e.type === 'action') {
    applyActionEvent(e);
    if (e.correlationId === chatCid && e.payload?.state === 'failed') {
      if (e.correlationId === teamAskCid) teamAskCid = null;
      settleChat(`她没回上：${e.payload.error ?? '未知原因'}`, true);
    }
  }
  if (cardOpen) renderCard();
  // 指标事件每秒好几次，只有浮层真正依赖的指标变了才刷，避免每次都 O(n) 重建花瓣项数。
  // session/action/notice/menu/status 等事件仍照常刷新。
  if (e.type !== 'metric' || otherMetricTouched(e.payload?.id)) updateOtherEditor();
}

api.onSnapshot?.((snap) => {
  try {
    // 2026-11-30：快照是连接建立后的一次性数据，不该覆盖「已确认离线」的状态。
    // 断线后若有延迟/重放快照到达，无条件设 online 会让绿泡误变绿。
    // 正常重连路径是 offline → connecting(主进程 pushStatus) → snapshot，走到这里时已是 connecting，照样会置 online。
    if (view.hubState !== 'offline') view.hubState = 'online';
    view.metrics.clear();
    view.sessions.clear();
    for (const [, src] of Object.entries(snap.state ?? {})) {
      for (const rec of src.metric ?? []) view.metrics.set(rec.value.id, rec.value);
      for (const rec of src.session ?? []) view.sessions.set(rec.value.id, rec.value);
    }
    view.lastTs = Date.now();
    hubMenu = snap.menu ?? {};
    if (Array.isArray(snap.menuItems)) view.items = snap.menuItems;
    view.menuGrouped = snap.menu ?? {};
      applyMenuMeta(snap.menuMeta);
    view.memos = Array.isArray(snap.memos) ? snap.memos : [];
    if (ringOpen) drawRing();
    renderStatus();
    if (cardOpen) renderCard();
    updateOtherEditor();
    console.info('snapshot applied:', view.metrics.size, 'metrics,', view.sessions.size, 'sessions');
  } catch (err) {
    console.error('snapshot 应用失败：', err?.message, err?.stack);
  }
});

api.onLayoutChanged?.(() => {
  api.getMenuLayout?.().then((layout) => {
    userContainers = layout?.containers ?? null;
    refreshContainers();
    if (ringOpen) drawRing();
    updateOtherEditor();
  }).catch(() => {});
});

api.onMenu?.((menu, meta, items) => {
  hubMenu = menu ?? {};
  if (Array.isArray(items)) view.items = items;
  console.log('[menu-items]', Array.isArray(items) ? items.length : 'obj', JSON.stringify((Array.isArray(items) ? items : []).map((i) => i.petal)));
  applyMenuMeta(meta);
  if (ringOpen) drawRing();
  updateOtherEditor();
});

api.onMemos?.((items) => {
  view.memos = Array.isArray(items) ? items : [];
  if (cardOpen) renderCard();
});

api.onEvent?.(applyEvent);
// 2026-11-25：中枢发起的确认请求。卡片窗可能是在请求之后才打开的，
// 主进程会把这条补推过来（见 shell/main.js 的 pushConfirmAsk）。
api.onConfirmAsk?.((d) => {
  const cid = String(d?.cid ?? '');
  if (!cid) return;
  const detail = d?.confirmDetail ?? null;
  hubConfirm = { cid, label: String(d?.label ?? '一个动作'), detail };
  if (VIEW === 'card') { showFixbar(formatConfirmText(hubConfirm.label, detail), hubConfirm.cid, detail); playSound('approval'); }
  else flash(`有件事等你确认：${hubConfirm.label}（详情见卡片窗）`, 'warn');
});
api.onStatus?.((s) => {
  view.hubState = s.state;
  // detail 是壳给的说明（如「中枢断开，消息未送达」）；以前只存不显示，等于没写
  const detail = String(s.detail ?? '').trim();
  if (detail && detail !== view.lastStatusDetail) {
    view.lastStatusDetail = detail;
    if (s.state !== 'online') flash(detail, 'bad');
  }
  if (s.state === 'online') view.lastStatusDetail = '';
  renderStatus();
  if (cardOpen) renderCard();
  updateOtherEditor();
});
api.onLayout?.((m) => { const rest = document.body.className.replace(/\bmode-[a-z]+\b/g, ``).trim(); document.body.className = `${rest} mode-${m}`.trim(); mode = m; });
api.onDebug?.((m) => {
  if (m === 'ring') openRing();
  if (m === 'ring2') { openRing(); ringPetal = 'fix'; ringLevel = 2; hotIndex = -1; drawRing(); }
  // 自检：指定瓣开二级（DESK_RING_PETAL=online 之类），用来截「群对话」这种带状态的项
  if (typeof m === 'string' && m.startsWith('ring2:')) {
    openRing(); ringPetal = m.slice(6) || 'fix'; ringLevel = 2; hotIndex = -1; drawRing();
  }
  if (m === 'card') openCard();
  if (m === 'autostart') toggleAutostart();
  if (m === 'force-interactive') {
    setInteractive(true);
    clearTimeout(window.__forceTimer);
    window.__forceTimer = setTimeout(() => setInteractive(false), 10000);
    return;
  }
  if (m === 'layoutcycle') {
    console.info('layoutcycle start', Math.round(dot.getBoundingClientRect().left + 32), Math.round(dot.getBoundingClientRect().top + 32));
    let n = 0;
    const step = () => {
      if (n >= 3) { console.info('layoutcycle end'); return; }
      n += 1;
      openCard();
      setTimeout(() => {
        const r = dot.getBoundingClientRect();
        console.info('cycle', n, 'card dot=', Math.round(r.left + 32), Math.round(r.top + 32));
        closeCard();
        setTimeout(() => {
          const r2 = dot.getBoundingClientRect();
          console.info('cycle', n, 'collapsed dot=', Math.round(r2.left + 32), Math.round(r2.top + 32));
          step();
        }, 500);
      }, 700);
    };
    setTimeout(step, 300);
    return;
  }
  if (m === 'memory') openMemory();
  if (m === 'history') openHistory();
  if (m === 'cardchat') { openCard(); setTimeout(() => { const i = document.getElementById('cardChatInput'); if (i) { i.value = '在吗'; sendCardChat(); } }, 400); }
  if (m === 'chat') { openChat(); setTimeout(() => { chatInput.value = '在吗'; sendChat(); }, 300); }
  if (m === 'editor') openMenuEditor();
  // 自检：模拟「拖第一个方块到第二组 + 保存」，验证拖拽与落盘
  if (m === 'editorsim') {
    openMenuEditor();
    setTimeout(() => {
      const chip = document.querySelector('#editorRows .ed-chip');
      const rows = [...document.querySelectorAll('#editorRows .ed-row')];
      if (chip && rows[1]) {
        const r = chip.getBoundingClientRect();
        const t = rows[1].getBoundingClientRect();
        const at = { bubbles: true, pointerId: 1 };
        chip.dispatchEvent(new PointerEvent('pointerdown', { ...at, clientX: r.x + 6, clientY: r.y + 6 }));
        window.dispatchEvent(new PointerEvent('pointermove', { ...at, clientX: t.x + 40, clientY: t.y + 24 }));
        window.dispatchEvent(new PointerEvent('pointerup', { ...at, clientX: t.x + 40, clientY: t.y + 24 }));
        setTimeout(() => document.getElementById('edSave').click(), 120);
      }
    }, 500);
  }
  // 自检：语音气泡（直接走「点菜单」的同一条路）
  if (m === 'voice') {
    selectItem({ kind: 'A', actionId: 'mock.speak', label: '说一句' });
  }
  if (m === 'memo' || m === 'memo2') {
    openCard();
    api.memoOp?.('add', { text: '还交通卡的钱（4 日）' });
    api.memoOp?.('add', { text: '买电池' });
    if (m === 'memo') setTimeout(() => openMemoEditor(), 700);
  }
  // 自检：走一遍「点菜单 → 发动作 → 危险项确认 → 执行完成」
  if (m === 'act') {
    openRing();
    ringPetal = 'game';
    ringLevel = 2;
    hotIndex = -1;
    drawRing();
    selectItem(mergedItems('game')[0]); // mock.game_on（danger）
    setTimeout(() => {
      if (!confirmCid) return;
      api.sendControl?.('confirm', confirmCid);
      flash('已确认', 'ok');
      confirmCid = null;
    }, 700);
  }
});
api.getStatus?.().then((s) => { if (s?.state) view.hubState = s.state; renderStatus(); }).catch(() => {});

// —— 指针 ——
window.addEventListener('mousemove', (e) => {
  if (dragging) {
    // 真拖动要置位 moved：松手时靠它区分「拖到边缘」和「点了一下」。
    // 之前这个分支直接 return，moved 永远留在 false —— 加判断后会把正常拖放也拦掉，导致不吸附。
    // 必须用**屏幕坐标**：窗口 1:1 跟着鼠标走，clientX 相对窗口几乎不动，量不出位移。
    if (downAt && Math.hypot(e.screenX - downAt.sx, e.screenY - downAt.sy) > CLICK_SLOP) moved = true;
    restartIdleTimer();
    if (dragFrom) {
      // 拖动节流：累积到下一帧再发一次 IPC（原来每个 pointermove 都发，主进程还要挪所有面板 → 卡）
      dragAcc.x += e.screenX - dragFrom.x;
      dragAcc.y += e.screenY - dragFrom.y;
      dragFrom = { x: e.screenX, y: e.screenY };
      if (!dragRaf) {
        dragRaf = requestAnimationFrame(() => {
          dragRaf = 0;
          const dx = Math.round(dragAcc.x);
          const dy = Math.round(dragAcc.y);
          if (!dx && !dy) return;
          dragAcc.x -= dx;
          dragAcc.y -= dy;
          api.dragMove(dx, dy);
        });
      }
    }
    return;
  }
  if (downAt && Math.hypot(e.clientX - downAt.x, e.clientY - downAt.y) > CLICK_SLOP) moved = true;

  if (ringOpen) {
    if (chatOpen() || memOpen() || editorOpen()) { setInteractive(true); return; }
    const hit = ringHit(e.clientX, e.clientY);
    const next = hit?.kind === 'sector' ? hit.index : -1;
    if (next !== hotIndex) { const prev = hotIndex; hotIndex = next; paintHot(prev, next); }
  }
  // 2026-12-04：穿透 hitTest 只对透明圆标主窗有意义。面板窗是普通不透明窗，
  // 每帧跟着鼠标重算 hitTest → renderStatus，在输入框边缘来回横跳时表现为「闪烁」。
  if (VIEW === 'main') setInteractive(hitTest(e.clientX, e.clientY));
}, { passive: true });

document.addEventListener('mouseleave', () => {
  // 盘开着也要放行：指针离开窗口后必须回到穿透，否则 700×700 的窗口会一直扣着鼠标
  // 面板窗同样不参与穿透（理由见 mousemove）
  if (VIEW === 'main' && !dragging) setInteractive(false);
});

// 主进程每 100ms 喂一次光标位置：光标停着不动时 mousemove 不会再来，
// 只靠它才判得出「人已经把光标放在圆标上了」。拖动中不参与（拖拽自己管穿透）。
// 2026-11-25：输入框不再靠悬停弹出 —— 只保留左键点圆标呼出。
let hoverPanel = '';      // 悬停展开的面板（指针离开就收）
api.onCursorPoint?.((p) => {
  if (dragging) return;
  if (VIEW !== 'main') return;   // 面板窗不透明，不参与穿透轮询（否则输入框边缘闪烁）
  const inside = !!p?.inside && hitTest(p.x, p.y);
  setInteractive(inside);
  // 指针离开窗口：收起悬停展开的面板
  if (!p?.inside && hoverPanel) { api.panelClose?.(hoverPanel); hoverPanel = ''; }
});

function beginDrag(e) {
  if (onBubbleAt(e.clientX, e.clientY)) return;  // 绿泡是按钮，不是拖柄
  if (e.target?.closest?.('#dotQuick, #selToolBubble')) return; // 蓝泡泡/缩略栏也是按钮，不是拖柄
  // 可能还没收到 mousemove 就被按下：只要按在可交互几何里就允许拖
  if (!interactive && !hitTest(e.clientX, e.clientY)) return;
  if (mode !== 'collapsed' && mode !== 'card' && mode !== 'ring') return; // 折叠/卡片/径向盘都能拖窗口
  if (mode === 'card' || mode === 'ring') {
    // 卡片态只允许从圆标拖（拖卡片正文会误移窗口、也会打断选中文字）
    if (!onDotAt(e.clientX, e.clientY)) return;
  }
  dragging = true;
  dragFrom = { x: e.screenX, y: e.screenY };
  api.setPassthrough(false);
  try { e.target.setPointerCapture?.(e.pointerId); } catch { /* 没有 capture 也能拖 */ }
  restartIdleTimer();
  renderStatus();
}

function endDrag(reason) {
  if (!dragging) return;
  // 松手前把 RAF 里攒的最后一段位移发出去：否则主进程会拿旧坐标判贴边，显得「吸不灵」
  if (dragRaf) {
    cancelAnimationFrame(dragRaf);
    dragRaf = 0;
    const dx = Math.round(dragAcc.x);
    const dy = Math.round(dragAcc.y);
    dragAcc.x -= dx; dragAcc.y -= dy;
    if (dx || dy) api.dragMove(dx, dy);
  }
  dragging = false;
  dragFrom = null;
  clearTimeout(idleTimer);
  idleTimer = null;
  // 只有真拖动过才报 drag-end 让主进程判吸附。纯点击也报的话，放大后的滑出态圆心
  // 离边超过阈值，会被误判成「脱离吸附」，点一下就再也不缩回细长条（2026-11-25 修）。
  if (reason === 'pointerup' && moved) api.dragEnd?.();
  if (reason !== 'pointerup') setInteractive(false);
  renderStatus();
}

function restartIdleTimer() {
  clearTimeout(idleTimer);
  idleTimer = setTimeout(() => endDrag('idle'), DRAG_IDLE_MS);
}

// 2026-11-22：有没有「划了词」—— 正文选区，或输入框里选中一段。
// 面板里右键本来是「收回面板」，选好字想复制时连面板一起没了。
function hasTextSelection() {
  const sel = window.getSelection?.();
  if (sel && !sel.isCollapsed && String(sel).trim()) return true;
  const el = document.activeElement;
  if (el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA')) {
    return typeof el.selectionStart === 'number' && el.selectionStart !== el.selectionEnd;
  }
  return false;
}

// 2026-11-25：对话面板专用划词菜单（他要求：这面板不右键返回菜单，选中文字给复制/粘贴/搜索）。
const chatTextMenu = document.getElementById('chatTextMenu');
let chatMenuText = '';
let chatMenuTarget = null;
function hideChatTextMenu() { chatTextMenu?.setAttribute('hidden', ''); }
function currentSelectionText() {
  const sel = window.getSelection?.();
  if (sel && !sel.isCollapsed) {
    const t = String(sel).trim();
    if (t) return t;
  }
  const el = document.activeElement;
  if (el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA') &&
      typeof el.selectionStart === 'number' && el.selectionStart !== el.selectionEnd) {
    return String(el.value ?? '').slice(el.selectionStart, el.selectionEnd).trim();
  }
  return '';
}
function showChatTextMenu(e) {
  if (!chatTextMenu) return false;
  // 2026-12-04：右键在输入栏上时，复制/粘贴要作用于这根具体的输入栏，
  // 不能笼统拿 activeElement 或写死 chatInput（信息卡那是 cardChatInput）。
  const onInput = e.target instanceof Element ? e.target.closest('input, textarea') : null;
  chatMenuTarget = onInput ?? (document.activeElement?.tagName === 'INPUT'
    ? document.activeElement : document.getElementById('chatInput'));
  chatMenuText = currentSelectionText();
  // 没选中文字时优先取输入框里的全部内容，这样「复制」在输入栏里点一下就有反馈。
  if (!chatMenuText && chatMenuTarget && typeof chatMenuTarget.value === 'string' && chatMenuTarget.value) {
    chatMenuText = chatMenuTarget.value;
  }
  const hasSel = !!chatMenuText;
  chatTextMenu.querySelector('[data-act="copy"]').disabled = !hasSel;
  chatTextMenu.querySelector('[data-act="search"]').disabled = !hasSel;
  chatTextMenu.removeAttribute('hidden');
  const r = chatTextMenu.getBoundingClientRect();
  chatTextMenu.style.left = `${Math.max(4, Math.min(e.clientX, window.innerWidth - r.width - 4))}px`;
  chatTextMenu.style.top = `${Math.max(4, Math.min(e.clientY, window.innerHeight - r.height - 4))}px`;
  return true;
}
// 按住菜单别让选区先丢
chatTextMenu?.addEventListener('mousedown', (e) => e.preventDefault());
chatTextMenu?.addEventListener('click', async (e) => {
  const act = e.target?.closest?.('button')?.dataset.act;
  if (!act) return;
  hideChatTextMenu();
  if (act === 'copy') {
    if (!chatMenuText) return;
    try { await navigator.clipboard.writeText(chatMenuText); flash('已复制', 'ok'); }
    catch { flash('复制失败', 'bad'); }
  } else if (act === 'paste') {
    let text = '';
    try { text = String(await api.clipboardRead?.() ?? ''); } catch { /* 读不到就算了 */ }
    if (!text) { flash('剪贴板里没有文字', 'warn'); return; }
    const input = chatMenuTarget ?? document.getElementById('chatInput');
    if (!input) return;
    const s = typeof input.selectionStart === 'number' ? input.selectionStart : String(input.value ?? '').length;
    const en = typeof input.selectionEnd === 'number' ? input.selectionEnd : s;
    const val = String(input.value ?? '');
    input.value = val.slice(0, s) + text + val.slice(en);
    const pos = s + text.length;
    input.focus();
    input.setSelectionRange(pos, pos);
  } else if (act === 'search') {
    if (chatMenuText) api.searchWeb?.(chatMenuText);
  }
});
window.addEventListener('pointerdown', (e) => {
  if (chatTextMenu && !chatTextMenu.hidden &&
      !(e.target instanceof Element && e.target.closest('#chatTextMenu'))) hideChatTextMenu();
}, true);

window.addEventListener('contextmenu', (e) => {
  // 2026-12-04 二次反馈：用户要的是「复制 / 粘贴 / 搜索」这张自定义菜单弹在输入栏上，
  // 不是系统原生菜单。上轮改成早退给原生菜单方向反了 —— 这里收回：
  // 输入栏右键先弹自定义菜单，复制/粘贴都作用于被右键的那根输入栏（见 showChatTextMenu）。
  const onInput = e.target instanceof Element && e.target.closest('input, textarea');
  if (onInput) {
    e.preventDefault();
    e.stopPropagation();
    showChatTextMenu(e);
    return;
  }
  e.preventDefault();
  // 2026-11-25：对话面板不「右键返回菜单」，划词右键弹复制/粘贴/搜索。
  if (VIEW === 'chat') {
    e.stopPropagation();
    showChatTextMenu(e);
    return;
  }
  // 右键在等确认时 = 取消，不当成关盘
  if (confirmCid) {
    api.sendControl?.('cancel', confirmCid);
    flash('已取消', 'warn');
    confirmCid = null;
    pendingAction = null;
    return;
  }
  // 面板里划了词：右键只留着选区，不收面板（他要的是「别回退上一步」，复制用 Ctrl+C）
  if (VIEW !== 'main' && hasTextSelection()) return;
  if (VIEW !== 'main') {
    // 2026-12-03 22:57：信息卡恢复「右键收回」。输入栏右键已在函数开头早退，
    // 保留系统复制/粘贴菜单、不关面板；划词也在上面早退。其它独立面板窗仍是「右键返回上一步」。
    if (VIEW === 'card') {
      api.panelClose?.('card');
      return;
    }
    api.panelBack?.();
    return;
  }
  if (ringOpen) {
    // 二级菜单：右键退一级；主盘：右键收回（符合直觉）
    if (ringLevel > 1) {
      ringLevel = 1;
      ringPetal = null;
      hotIndex = -1;
      drawRing();
    } else {
      closeRing();
    }
    return;
  }
  // 独立卡片窗里右键 = 关掉整个卡片窗（划词时留给复制）。
  // 注意：主窗的 cardOpen 永远是 false —— 右键开的是独立卡片窗，主窗只发 panel:toggle。
  if (cardOpen) {
    if (hasTextSelection()) return;
    api.panelClose?.('card');
    return;
  }
  // 聊天 / 记忆 / 备忘编辑器开着时，右键先收起面板再开盘。
  if (chatOpen() || memOpen() || editorOpen()) {
    if (chatOpen()) closeChat();
    if (memOpen()) closeMemory();
    if (editorOpen()) closeMemoEditor();
    openRing();
    return;
  }
  // 收起态：右键**落在圆标本体上** = 只开信息卡，不再自动展开「其他」。
  // 不用 EXIT 那个半径 —— 它是给鼠标移动做迟滞用的（比图标大 14px），
  // 拿它判右键就会在图标边上一点点也触发（2026-11-14 他报的）。
  {
    const rect = dot.getBoundingClientRect();
    if (!inRect(rect, e.clientX, e.clientY, 3)) return;
  }
  closeRing();
  api.panelClose?.('chat');
  // 卡片是独立面板窗（VIEW='card'），主窗的 openCard() 只会发 panel:open。
  // 这里用 toggle：再右键就把已开的卡片窗收掉，不再只是 focus 一下像没反应。
  api.panelToggle?.('card');
});

window.addEventListener('pointerdown', (e) => {
  // 面板窗（卡片/跟他说/…）不参与主窗圆标的按下判定与拖动：
  // 那里 #dot 是 display:none，坐标会塌到 (0,0)，点头像左上角会被当成拖圆标。
  if (VIEW !== 'main') return;
  if (e.button !== 0) return;
  downAt = { x: e.clientX, y: e.clientY, sx: e.screenX, sy: e.screenY };
  moved = false;
  beginDrag(e);
});

window.addEventListener('pointerup', (e) => {
  if (e.button !== 0) return;
  const wasDrag = moved;
  endDrag('pointerup');
  downAt = null;
  // 2026-12-03 23:29：下面这段是主窗圆标/径向盘的点击逻辑。
  // 独立面板窗里 #dot 是 display:none，getBoundingClientRect() 会缩到 (0,0)，
  // 点卡头/「跟他说」头像左上角就会落进 EXIT 半径里，误判成点圆标：
  // 信息卡头像弹出「跟他说」、跟他说头像又把自己关掉。面板窗只做拖动收尾，点击各面板自己处理。
  if (VIEW !== 'main') return;
  if (wasDrag) return;

  if (ringOpen) {
    const hit = ringHit(e.clientX, e.clientY);
    if (!hit) return;
    if (chatOpen() || memOpen() || editorOpen()) return; // 面板自己处理点击
    if (hit.kind === 'center') {
      // 中心同时是「确认」按钮（危险动作在等确认时）
      if (confirmCid) {
        api.sendControl?.('confirm', confirmCid);
        flash('已确认', 'ok');
        confirmCid = null;
        return;
      }
      if (ringLevel === 1) closeRing();
      else { ringLevel = 1; ringPetal = null; hotIndex = -1; drawRing(); }
      return;
    }
    if (ringLevel === 1) {
      const petal = PETALS[hit.index];
      if (!mergedItems(petal.id).length) return; // 空瓣不响应
      ringPetal = petal.id;
      ringLevel = 2;
      hotIndex = -1;
      drawRing();
      return;
    }
    selectItem(mergedItems(ringPetal)[hit.index]);
    return;
  }

  // 2026-12-03：左键点圆标头像 = 只切换「跟他说」独立子面板。
  // 换图标改从信息卡头像 / 跟他说头像 / 「其他 → 桌面 → 换图标」进；
  // 左键不再弹快捷输入栏、不再开信息卡（右键仍开信息卡）。
  if (onDotAt(e.clientX, e.clientY)) {
    // 贴边小胶囊：点击兜底滑出整圆（正常靠主进程悬停已滑出），不直接开面板
    if (mode === 'collapsed' && dockState?.phase === 'half') {
      api.dockExpand?.();
      return;
    }
    // 2026-12-04：不再主动关信息卡 —— 左键点圆标只管「跟他说」的开关，
    // 已经开着的信息面板保持原状，别让它凭空消失（他报的「点桌面图标信息面板就没了」）。
    api.panelToggle?.('chat');  // 主进程按可见性开关，再点一次收起
    return;
  } else if (cardOpen && !inRect(card.getBoundingClientRect(), e.clientX, e.clientY, 0)) {
    closeCard();
  }
});

window.addEventListener('resize', () => { syncViewBox(); if (ringOpen) drawRing(); });
window.addEventListener('pointercancel', () => endDrag('pointercancel'));
window.addEventListener('blur', () => endDrag('blur'));

// —— 圆标缩放：数值同样来自统一控制器（折叠窗固定 440，不随缩放改窗口）——
let DOT_SCALE = 1;

function applyDotScale() {
  document.documentElement.style.setProperty('--dot-scale', String(DOT_SCALE));
}

// 滚轮只有一个规则：先定目标（盘开着→盘；否则指针在圆标上→圆标），再交给控制器同一套步进。
window.addEventListener('wheel', (e) => {
  if (VIEW !== 'main') return;
  const target = ringOpen ? 'ring' : (hitTest(e.clientX, e.clientY) ? 'dot' : null);
  if (!target) return;
  e.preventDefault();
  scale?.zoom(target, e.deltaY);   // 视觉本身就是反馈，不再每次滚轮弹 toast
}, { passive: false });

window.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape') return;
  // 输入框里的 Esc 自己处理（不冒泡到这里）
  if (e.target === memoInput || e.target === chatInput) return;
  if (memOpen()) { closeMemory(); return; }
  if (ledgerOpen()) { closeLedger(); return; }
  if (histOpen()) { closeHistory(); return; }
  if (chatOpen()) { closeChat(); return; }
  if (memoEditor.classList.contains('on')) { closeMemoEditor(); return; }
  if (ringOpen) {
    if (ringLevel === 2) { ringLevel = 1; ringPetal = null; hotIndex = -1; drawRing(); }
    else closeRing();
  } else if (cardOpen) closeCard();
});

async function toggleAutostart() {
  const now = await api.autostartGet?.().catch(() => false);
  const r = await api.autostartSet?.(!now).catch(() => ({ ok: false }));
  if (r?.ok) { setAutostartState(!!r.enabled); flash(r.enabled ? '已设为开机自启' : '已取消开机自启', 'ok'); }
  else flash(`改不动开机自启：${r?.error ?? '未知原因'}`, 'bad');
}

// 菜单上直接看得到开没开（原来只能点一下看闪什么）
function setAutostartState(on) {
  AUTOSTART_ITEM.label = on ? '开机自启·开' : '开机自启·关';
  if (ringOpen) drawRing();
}

api.autostartGet?.().then(setAutostartState).catch(() => { /* 查不到就保持默认字样 */ });

// —— 自检口：真机走查脚本（tools/ledger-walkthrough.mjs）驱动这里 ——
// 只点界面上真实的按钮（不直连中枢），所以它验的是 renderer → IPC → WS → 动作 → 事件 → 重画 整条链。
// 生产运行没人调用它；main.js 只在 DESK_TEST_LEDGER_WALK=1 时调一次。
const walkWait = (ms) => new Promise((r) => setTimeout(r, ms));
async function walkUntil(fn, ms = 8000) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) { if (fn()) return true; await walkWait(120); }
  return false;
}
function clickByText(root, text) {
  const b = [...(root?.querySelectorAll?.('button') ?? [])].find((x) => x.textContent.trim() === text);
  if (b) b.click();
  return !!b;
}
const goalRows = () => [...(goalList?.querySelectorAll('.lg-row') ?? [])];
const goalTag = (t) => goalRows().some((r) => r.querySelector('.tag')?.textContent === t);

api.onNoAck?.(() => flash('中枢没响应（5 秒没确认）', 'bad'));

// 2026-12-02：同一张自定义图标同步给桌面圆标、信息卡头像、「跟他说」头部头像，
// 以及消息流里灵溪那一侧的头像（包括换图标后新冒出来的消息行）。
function setPeerAvatarImg(img, url) {
  if (!img) return;
  if (url) img.src = url;
  else img.removeAttribute('src');
}
function applyDotImage(url) {
  dotImageUrl = url || null;
  for (const id of ['dotImg', 'cardAvatarImg', 'chatPeerAvatarImg']) {
    setPeerAvatarImg(document.getElementById(id), dotImageUrl);
  }
  document.querySelectorAll('#chatLog .line-row.her .avatar-img[data-peer-avatar]')
    .forEach((img) => setPeerAvatarImg(img, dotImageUrl));
  document.body.classList.toggle('has-dotimg', !!dotImageUrl);
}
api.onDotImage?.((url) => applyDotImage(url));

api.onLayoutSide?.((side) => {
  document.body.classList.toggle('side-right', side === 'right');
});

// 点卡片上的「记忆」格 = 看记忆
cardGrid?.addEventListener('click', (e) => {
  const cell = e.target.closest('.cell[data-k="memory"]');
  if (!cell || cell.classList.contains('fixable')) return;
  openMemory();
});

// —— 对话（brain）——
const chatEl = document.getElementById('chat');
const chatLog = document.getElementById('chatLog');
const chatInput = document.getElementById('chatInput');
const chatSend = document.getElementById('chatSend');
document.getElementById('chatLasso')?.addEventListener('click', async (e) => {
  e.stopPropagation();
  const r = await api.startLasso?.().catch(() => null);
  if (!r?.ok) flash('拉不起圈选', 'bad');
});

let chatCid = null;      // 等在回的那一发
let chatPending = null;  // 那个「正在想…」的占位节点
let teamAskCid = null;   // 关键命令那一发（队友/代说通用）：回复要无条件念出来，且不许连问覆盖

const chatOpen = () => chatEl.classList.contains('on');

// 2026-12-02：跟他说面板换成 QQ 风消息流。
// 记录里「（图片：path）」「（文件：path|name|size）」都渲染成真卡片，不再只显示路径文字。
function chatBaseName(p) { return String(p ?? '').split(/[\\/]/).pop() || '附件'; }
function chatExtOf(name) {
  const m = /\.([A-Za-z0-9]{1,5})$/.exec(String(name ?? ''));
  return (m ? m[1] : 'FILE').toUpperCase();
}
function chatFmtSize(n) {
  const v = Number(n) || 0;
  if (!v) return '';
  if (v < 1024) return v + ' B';
  if (v < 1024 * 1024) return (v / 1024).toFixed(1) + ' KB';
  return (v / 1024 / 1024).toFixed(1) + ' MB';
}

const chatLightbox = document.getElementById('chatLightbox');
const chatLightboxImg = document.getElementById('chatLightboxImg');
const chatLightboxCaption = document.getElementById('chatLightboxCaption');
async function openChatLightbox(img) {
  if (!chatLightbox) return;
  let src = String(img?.src ?? '');
  if (!src.startsWith('data:')) src = (await api.readChatImage?.(img?.title)) || src;
  if (!src) return;
  chatLightboxImg.src = src;
  chatLightboxImg.alt = img?.alt || '图片';
  chatLightboxCaption.textContent = chatBaseName(img?.title || img?.alt || '图片');
  chatLightbox.hidden = false;
}
function closeChatLightbox() {
  if (!chatLightbox || chatLightbox.hidden) return;
  chatLightbox.hidden = true;
  chatLightboxImg?.removeAttribute('src');
}
document.getElementById('chatLightboxClose')?.addEventListener('click', closeChatLightbox);
chatLightbox?.addEventListener('click', (e) => { if (e.target === chatLightbox) closeChatLightbox(); });

function chatFileCard(path, name, size) {
  const card = document.createElement('div');
  card.className = 'chat-file-card';
  const badge = document.createElement('span');
  badge.className = 'chat-file-badge';
  badge.textContent = chatExtOf(name);
  const meta = document.createElement('span');
  meta.className = 'chat-file-meta';
  const title = document.createElement('span');
  title.className = 'chat-file-name';
  title.textContent = name;
  const sub = document.createElement('span');
  sub.className = 'chat-file-size';
  sub.textContent = chatFmtSize(size);
  meta.append(title, sub);
  const action = document.createElement('button');
  action.className = 'chat-file-open';
  action.type = 'button';
  action.textContent = '打开';
  action.addEventListener('click', async () => {
    const r = await api.openChatFile?.(path);
    if (!r) flash('文件已移走或不在可打开目录里', 'bad');
  });
  card.append(badge, meta, action);
  return card;
}

function renderChatText(div, text) {
  const s = String(text ?? '');
  div.textContent = '';
  const re = /（(图片|文件)：([^）]+)）/g;
  let last = 0, m;
  while ((m = re.exec(s)) !== null) {
    if (m.index > last) div.appendChild(document.createTextNode(s.slice(last, m.index)));
    if (m[1] === '图片') {
      const wrap = document.createElement('span');
      wrap.className = 'chat-img-wrap';
      const img = document.createElement('img');
      img.className = 'chat-img';
      img.alt = '图片';
      img.title = m[2];
      img.addEventListener('load', () => { wrap.classList.add('loaded'); });
      img.addEventListener('click', () => openChatLightbox(img));
      const fallback = document.createElement('span');
      fallback.className = 'chat-img-fallback';
      fallback.textContent = m[0];
      wrap.append(img, fallback);
      div.appendChild(wrap);
      Promise.resolve(api.readChatImage?.(m[2])).then((src) => {
        if (src && img.isConnected) img.src = src;
      }).catch(() => { /* 读不到就留原文字 */ });
    } else {
      const parts = m[2].split('|');
      const path = parts[0] || '';
      const name = parts[1] || chatBaseName(path);
      const size = parts[2] || '';
      div.appendChild(chatFileCard(path, name, size));
    }
    last = re.lastIndex;
  }
  if (last < s.length) div.appendChild(document.createTextNode(s.slice(last)));
}

function chatLine(kind, text) {
  chatLog.querySelector('.chat-empty')?.remove();   // 有内容了就把引导收掉
  const row = document.createElement('div');
  row.className = `line-row ${kind === 'me' ? 'me' : 'her'}`;
  const avatar = document.createElement('span');
  avatar.className = 'line-avatar';
  avatar.setAttribute('aria-hidden', 'true');
  if (kind === 'me') {
    avatar.textContent = '我';
  } else {
    const img = document.createElement('img');
    img.className = 'avatar-img';
    img.dataset.peerAvatar = '1';
    img.alt = '';
    setPeerAvatarImg(img, dotImageUrl);
    const glyph = document.createElement('span');
    glyph.className = 'avatar-glyph';
    glyph.textContent = '灵';
    avatar.append(img, glyph);
  }
  const bubble = document.createElement('div');
  bubble.className = `line ${kind}`;
  renderChatText(bubble, text);
  row.append(avatar, bubble);
  chatLog.appendChild(row);
  chatLog.scrollTop = chatLog.scrollHeight;
  return bubble;   // settleChat 还要拿它改类名/内容
}

// 空状态：插画 + 引导 + 一个明确入口，不做一片黑
function chatEmptyHint() {
  if (chatLog.querySelector('.line-row')) { chatLog.querySelector('.chat-empty')?.remove(); return; }
  if (chatLog.querySelector('.chat-empty')) return;
  const d = document.createElement('div');
  d.className = 'chat-empty';
  const mark = document.createElement('div');
  mark.className = 'chat-empty-mark';
  mark.setAttribute('aria-hidden', 'true');
  mark.textContent = '✦';
  const title = document.createElement('div');
  title.className = 'chat-empty-title';
  title.textContent = '还没有消息';
  const sub = document.createElement('div');
  sub.textContent = '第一句随便说。说「记一下 …」她会记住。';
  const btn = document.createElement('button');
  btn.className = 'chat-empty-btn';
  btn.type = 'button';
  btn.textContent = '开始聊天';
  btn.addEventListener('click', () => chatInput.focus());
  d.append(mark, title, sub, btn);
  chatLog.appendChild(d);
}

function openChat() {
  if (VIEW !== 'chat') { closeRing(); api.panelOpen?.('chat'); return; }
  // 卡片开着就静默收起（不经过 collapsed，避免闪一下）
  if (cardOpen) {
    cardOpen = false;
    card.classList.remove('on');
    card.setAttribute('aria-hidden', 'true');
    closeMemoEditor();
  }
  setMode('chat');
  chatEl.classList.add('on');
  chatEl.setAttribute('aria-hidden', 'false');
  setInteractive(true);
  chatEmptyHint();
  setTimeout(() => chatInput.focus(), 30);
}

function closeChat() {
  stopMicOnPanelClose();   // 「听我说」和「转文字」共用麦克风，关面板两条都要停
  stopAsrOnPanelClose();   // 关面板即停麦，不留半截录音（钩子在 initTheme 里注入）
  if (VIEW !== 'main') { api.panelClose?.('chat'); return; }
  if (mode === 'chat') setMode('collapsed');
  chatEl.classList.remove('on');
  chatEl.setAttribute('aria-hidden', 'true');
  chatInput.value = '';
  chatAttachments = [];
  renderChatAttachments();
  updateChatSendState();
  closeChatLightbox();
}

// 待发送附件：和输入框平级，发送时才写成记录里的图片/文件标记。
// 圈选、粘贴、拖拽、选图/选文件都进这里，统一在附件条里可见、可移除。
let chatAttachments = [];
const chatAttachmentsEl = document.getElementById('chatAttachments');
function renderChatAttachments() {
  if (!chatAttachmentsEl) return;
  chatAttachmentsEl.replaceChildren();
  chatAttachmentsEl.hidden = chatAttachments.length === 0;
  chatAttachments.forEach((a, index) => {
    const chip = document.createElement('div');
    chip.className = 'chat-chip';
    if (a.kind === 'image') {
      const thumb = document.createElement('img');
      thumb.className = 'chat-chip-thumb';
      thumb.alt = '';
      Promise.resolve(api.readChatImage?.(a.path)).then((src) => { if (src && thumb.isConnected) thumb.src = src; }).catch(() => {});
      chip.appendChild(thumb);
    } else {
      const badge = document.createElement('span');
      badge.className = 'chat-chip-badge';
      badge.textContent = chatExtOf(a.name);
      chip.appendChild(badge);
    }
    const name = document.createElement('span');
    name.className = 'chat-chip-name';
    name.textContent = a.name;
    const remove = document.createElement('button');
    remove.className = 'chat-chip-remove';
    remove.type = 'button';
    remove.setAttribute('aria-label', '移除 ' + a.name);
    remove.textContent = '×';
    remove.addEventListener('click', () => {
      chatAttachments.splice(index, 1);
      renderChatAttachments();
      updateChatSendState();
    });
    chip.append(name, remove);
    chatAttachmentsEl.appendChild(chip);
  });
}
function updateChatSendState() {
  if (!chatSend) return;
  chatSend.disabled = !chatInput.value.trim() && chatAttachments.length === 0;
}
function inputAutoGrow() {
  if (!chatInput) return;
  chatInput.style.height = 'auto';
  chatInput.style.height = Math.min(chatInput.scrollHeight, 96) + 'px';
}
function addChatAttachment(att) {
  if (!att?.path) return;
  if (chatAttachments.some((a) => a.path === att.path)) return;
  chatAttachments.push(att);
  renderChatAttachments();
  updateChatSendState();
  chatInput?.focus();
}
// 【关键命令】问号开头的文字走大脑，回复自动 TTS 念出来。
// 平时打字原样念（sendSpeak）；"？今天几点集合" 这种让她想好答案再念出来。
// 2026-12-04 扩到代说模式：队友/代说都认问号前缀，区别只在念给谁听（队友模式走虚拟声卡）。
// 回复念出沿用 applyEvent 里既有的 chat→tts.speak 闭环（app.js:2824），不重复发一遍。
function sendTeamAsk(question) {
  // 一次一问：chatCid 是单例，连发两问会让第一问的回复错配/丢失。
  // 打字直念模式下用户常看不到面板（队友/游戏里），答案丢了等于没问——挡住第二问并提示。
  if (chatCid) {
    setCardReply('等她答完上一句再问（一次只问一个）', true);
    return;
  }
  if (!view.metrics.get('brain') || view.metrics.get('brain').level === 'bad') {
    setCardReply('大脑还没接上（看「大脑」那格），问不了', true);
    chatLine('err', '大脑还没接上，问不了。');
    return;
  }
  const cid = crypto.randomUUID?.() ?? `c${Date.now()}`;
  chatCid = cid;
  teamAskCid = cid;   // 标记：这发的回复要无条件念出来（见 applyEvent）
  chatLine('me', `？${question}`);
  chatPending = chatLine('pending', '……正在想，答完念出来');
  setCardReply('……正在想，答完念出来');
  api.sendAction?.('chat', { text: question }, cid)
    .then((r) => { if (!r?.ok) settleChat(`发不出去：${r?.reason ?? '中枢没连上'}`, true); })
    .catch(() => settleChat('发不出去', true));
}

function sendChat() {
  const typed = chatInput.value.trim();
  const atts = chatAttachments.slice();
  chatAttachments = [];
  renderChatAttachments();
  updateChatSendState();
  const marks = atts.map((a) => a.kind === 'image'
    ? `（图片：${a.path}）`
    : `（文件：${a.path}|${a.name}|${a.size || ''}）`);
  const text = [typed, ...marks].filter(Boolean).join(' ');
  chatInput.value = '';
  inputAutoGrow();
  if (!text) return;
  // 关键命令：？开头 → 问大脑，答完念出来；否则原样直念。
  // 2026-12-04：代说模式也要能「问灵溪再让她说出来」——队友和代说同为「打字直念」，
  // 两者都认问号前缀；普通聊天本来就是问大脑，不需要这个前缀。
  if (teamModeOn || speakMode) {
    const parsed = window.TeamMode?.parseTeamAsk?.(text, true) || { ask: false };
    if (parsed.ask) {
      if (!parsed.question) { setCardReply('问号后面写上要问的话，如「？几点集合」', true); return; }
      sendTeamAsk(parsed.question);
      return;
    }
  }
  // 代说按钮或队友模式都让文本直念（队友模式不改代说按钮状态）
  if (speakMode || teamModeOn) { sendSpeak(text); return; }
  if (!view.metrics.get('brain') || view.metrics.get('brain').level === 'bad') {
    chatLine('err', '大脑还没接上（信息卡「大脑」那格是红的）。');
    return;
  }
  const cid = crypto.randomUUID?.() ?? `c${Date.now()}`;
  chatCid = cid;
  chatLine('me', text);
  chatPending = chatLine('pending', '……正在想');
  api.sendAction?.('chat', { text }, cid)
    .then((r) => {
      if (r?.cached) { settleChat('（这句之前念过，直接重播了）'); return; }
      if (!r?.ok) settleChat(`发不出去：${r?.reason ?? '中枢没连上'}`, true);
    })
    .catch(() => settleChat('发不出去', true));
}

// 2026-12-02：「听我说」识别完直接交给灵溪。复用 sendChat 的队友/代说/大脑校验，
// 但只送语音这一句；用户原本打在输入框里的文字原样留着，不会被悄悄吞掉。
function sendVoiceText(text) {
  const t = String(text ?? '').trim();
  if (!t || !chatInput) return false;
  const saved = chatInput.value;
  chatInput.value = t;
  sendChat();
  const sent = chatInput.value === '';   // sendChat 只在真正受理后清空输入
  chatInput.value = saved;               // 送完把原草稿还回去
  inputAutoGrow();
  updateChatSendState();
  return sent;
}

// 2026-11-25：按他要求删掉卡片输入栏下方那行回复预览 —— 底部状态栏
// （「最近一次动作」/ lastNotice）已经有同样信息，两处重复。
// 保留这个空函数，避免改动十几个调用点；HTML 里的 #cardChatReply 和对应 CSS 已移除。
function setCardReply(_text, _isError = false) {
  /* 故意不做任何事 */
}

let cardPendingImage = '';   // 圈选得到的图片路径

// 2026-11-25：代说开关 —— 开了以后打的字不让大脑思考，直接让灵溪原样念出来。
// 配合 VoiceMeeter / 游戏内置语音，等于「你打字＝你在说话」。存 localStorage，重启不丢。
let speakMode = localStorage.getItem('speakMode') === 'on';
// 三个发送入口共用一份状态：信息卡发送栏 / 对话面板发送栏 / 图标下快捷栏。
// 主进程是快捷栏与文案之间的中转，渲染层只保存副本；broadcast=false 用于接收广播，避免回环。
function applySpeakMode({ broadcast = true } = {}) {
  for (const id of ['cardChatSpeak', 'chatSpeak']) {
    const btn = document.getElementById(id);
    if (!btn) continue;
    btn.classList.toggle('on', speakMode);
    btn.setAttribute('aria-pressed', String(speakMode));
    btn.textContent = speakMode ? '代说·开' : '代说';
  }
  // 2026-12-04：代说也支持「？问题」——问灵溪、她答完念出来，提示语要讲清两种用法。
  const hint = speakMode
    ? '打字，灵溪直接帮你说；「？问题」让她答完念出来（↑↓ 翻历史）'
    : '跟她说一句…（↑↓ 翻历史）';
  document.getElementById('cardChatInput')?.setAttribute('placeholder', hint);
  document.getElementById('chatInput')?.setAttribute('placeholder', hint);
  // 2026-12-02：标题右侧的代说状态角标已按用户要求撤掉，开关状态仍看按钮本身。
  if (broadcast) api.setSpeakMode?.(speakMode);
}
function toggleSpeakMode(fromChat = false) {
  // 互斥：开代说前先把队友顶掉（关队友是异步还原，但状态立刻落 off）
  if (!speakMode && teamModeOn) turnTeamModeOff({ quiet: true });
  speakMode = !speakMode;
  localStorage.setItem('speakMode', speakMode ? 'on' : 'off');
  applySpeakMode();
  const msg = speakMode
    ? '代说开了：你打的字她直接念；「？问题」让她答完念出来'
    : '代说关了：恢复跟她聊天';
  setCardReply(msg);
  if (fromChat) chatLine('pending', msg);
}
// 队友模式专用：静默关掉代说（不弹「代说关了」那句，交给队友模式自己的提示）。
function turnSpeakModeOff() {
  if (!speakMode) return;
  speakMode = false;
  localStorage.setItem('speakMode', 'off');
  applySpeakMode();
}
applySpeakMode();
document.getElementById('cardChatSpeak')?.addEventListener('click', () => toggleSpeakMode());
document.getElementById('chatSpeak')?.addEventListener('click', () => toggleSpeakMode(true));
// 2026-11-28：字幕入口放在「代说」边上（信息卡聊天行），点一下开关独立字幕窗。
document.getElementById('cardCaptionsBtn')?.addEventListener('click', (e) => {
  e.stopPropagation();
  window.desk?.captionsToggle?.();
  flash('游戏语音字幕：开 / 关（游戏选 VoiceMeeter 通道，身边人说话点「现实麦」）');
});
// 2026-12-04：字幕窗开着时「字幕」按钮点亮成代说同款激活态（蓝框蓝字+竖条）。
// 状态源是真窗口的可见性（not 本地缓存）：字幕窗自己点 × 关闭也能同步灭灯。
function applyCaptionBtn(on) {
  const btn = document.getElementById('cardCaptionsBtn');
  if (!btn) return;
  btn.classList.toggle('on', !!on);
  setAttrIfChanged(btn, 'aria-pressed', String(!!on));
}
api.onCaptionState?.((on) => applyCaptionBtn(on));
api.captionState?.().then(applyCaptionBtn).catch(() => {});
// 2026-12-01：对话框悬浮窗开关（她说话时文字打字机式显示在气泡里）
// 2026-12-02：信息卡上的入口已去掉，开关收在「其他 → 对话框」设置面板里。
function applyDialogueBtn(on) {
  dialogueOn = !!on;
  const btn = document.getElementById('dlgToggleBtn');
  if (!btn) return;
  btn.classList.toggle('on', dialogueOn);
  const label = btn.querySelector('span');
  if (label) label.textContent = dialogueOn ? '气泡：开 · 点击关闭' : '气泡：关 · 点击打开';
  btn.title = dialogueOn ? '气泡窗已打开，点击收起' : '气泡窗已关闭，点击打开';
}
api.onDialogueState?.((on) => applyDialogueBtn(on));
// 面板打开时气泡窗可能早就开着，主动问一次当前状态，别让按钮显示成关。
api.dialogueEnabled?.().then(applyDialogueBtn).catch(() => {});
// 快捷栏那边切换了，主进程会广播过来；两个面板跟着变，不再各说各的
api.onSpeakMode?.((on) => {
  const next = !!on;
  if (next === speakMode) return;
  speakMode = next;
  localStorage.setItem('speakMode', speakMode ? 'on' : 'off');
  applySpeakMode({ broadcast: false });
  // 快捷栏点代说也走这里：开的同时关队友，不能两个都亮
  if (next && teamModeOn) turnTeamModeOff({ quiet: true });
});

// ————————————————————————————————————————————————————————————
// 队友模式 —— 一键让灵溪在 游戏 / QQ 电话 / 微信电话 里替你说话。
// 2026-12-01 反转：TTS 走「Voicemeeter AUX Input」→ AUX 条 → A1(自己听)+B1(队友听)、B2 关。
// 字幕：Banana/Potato 下队友模式把字幕切到 Out B2，游戏声走 VAIO 条只进 B2。
// 系统默认扬声器保持 Realtek 不动；游戏在自己的设置里把输出设备选成 Voicemeeter Input。
// 点开时顺手关掉「代说」（两个都是打字直接念，不能同时亮）；关队友不恢复代说。
// 语音输出 / 路由按进入前的快照还原，状态存 localStorage。
// 具体「写什么路由 / 认哪个设备」的纯逻辑在 window.TeamMode（team-mode.js）。
// ————————————————————————————————————————————————————————————
let teamModeOn = localStorage.getItem('teamMode') === 'on';
let teamBusy = false;
let teamSeq = 0;   // 开队友的异步 VM 流程用：中途被代说顶掉时让它失效，别把 B1 又开回去
function applyTeamBtn() {
  const b = document.getElementById('cardTeamBtn');
  if (!b) return;
  b.classList.toggle('on', teamModeOn);
  b.setAttribute('aria-pressed', String(teamModeOn));
  b.textContent = teamModeOn ? '队友·开' : '队友';
  b.disabled = teamBusy;
  const hint = teamModeOn
    ? '打字直接说给队友；「？问题」让她答完念给队友（↑↓ 翻历史）'
    : speakMode
      ? '打字，灵溪直接帮你说；「？问题」让她答完念出来（↑↓ 翻历史）'
      : '跟她说一句…（↑↓ 翻历史）';
  document.getElementById('cardChatInput')?.setAttribute('placeholder', hint);
  document.getElementById('chatInput')?.setAttribute('placeholder', hint);
}
// 2026-12-04：真正改了状态的窗口必须回报主进程。信息卡是独立面板窗（VIEW='card'），
// 以前只有 VIEW='main' 上报，导致「信息卡开着队友、快捷栏还是灭的」。
// 启动时的 applyTeamBtn 不上报，避免各面板用各自 localStorage 抢镜像。
function reportTeamState() { api.teamState?.(teamModeOn); }
applyTeamBtn();
// 启动时只让主窗把本地真源同步给主进程镜像；其余面板等广播，不各自抢报。
if (VIEW === 'main') reportTeamState();
// 启动收敛：旧版本允许两个「打字直念」同时亮。重启时保底只留一个（留代说、关队友），
// 否则上次误留的双开会一直亮着，且 VM 路由和代说会互相抢输出。
if (teamModeOn && speakMode) turnTeamModeOff({ quiet: true });

// 外放保底：VM 在运行时把输入条带的 A1 点亮，声音能从本地扬声器出来。
// 2026-11-30 双版本：只点亮 VAIO 那条（标准版 0-2 / Banana 3 / Potato 5），
// 别在 Banana/Potato 上误把物理输入 Strip[0-2] 的 A1 打开造成麦克风回授。
// 只要壳启动就试一次；VM 没开就静默跳过，别拿这个打断开机流程。
async function ensureVmExternalRoute() {
  // CABLE 后端：根本不用 VM，连探测都别做（否则会把 VM 的 Remote API 唤醒）。
  if (teamBackend !== 'vm') return;
  try {
    let edition = 'basic';
    try { const d = await api.vmRoute?.('detect'); if (d?.ok && d.edition) edition = d.edition; } catch { /* VM 没开 */ }
    const TM = window.TeamMode;
    const strips = TM?.routesFor?.(edition)?.strips || [0, 1, 2];
    const set = {};
    for (const n of strips) set[`Strip[${n}].A1`] = 1;
    await api.vmRoute?.('set', set);
  } catch { /* VM 没运行，下次再试 */ }
}
setTimeout(ensureVmExternalRoute, 1200);

function teamSnapshot() {
  try { return JSON.parse(localStorage.getItem('teamSnapshot') || 'null'); } catch { return null; }
}
function setVoiceSink(id, label) {
  voiceSinkId = id;
  voiceSinkLabel = label || '';
  localStorage.setItem('voiceSinkId', voiceSinkId);
  localStorage.setItem('voiceSinkLabel', voiceSinkLabel);
  try { gaplessEngine?.invalidateSink?.(); } catch { /* 忽略 */ }
  refreshAudioOutBtn();
}
// 平时 VM 是关的（外放走系统扬声器）。点队友时先按需拉起，等 Remote API 能读再说。
// 只判断「VM 通没通」——用最基础的 Strip[0].A1 探针（三个版本都有），版本由 detect 单独定。
async function ensureVmReady(TM) {
  const probe = ['Strip[0].A1'];
  for (let i = 0; i < 20; i++) {
    let g = null;
    try { g = await api.vmRoute?.('get', probe); } catch { /* 还没起来 */ }
    if (g?.ok) return g;
    if (i === 0) {
      let started = null;
      try { started = await api.vmStart?.(); } catch { /* 老壳没这个口 */ }
      if (started && started.ok === false) {
        return { ok: false, error: started.error || 'VoiceMeeter 启动失败' };
      }
    }
    await new Promise((r) => setTimeout(r, 300));
  }
  return { ok: false, error: 'VoiceMeeter 启动了但连不上 Remote API' };
}

// ============ CABLE 后端（默认）：纯驱动，不拉起任何程序 ============
// 链路：TTS 主路 → CABLE Input →（游戏选 CABLE Output 当麦克风）→ 队友；
//       本地监听路 → 系统默认扬声器 → 自己听到；字幕继续走 Loopback，互不干扰。
// 快照只存语音输出设备；不涉及 VM 路由/推子，关队友时还原设备 + 关双路即可。
async function connectCableForTeam(TM, snap, seq) {
  const alive = () => seq === teamSeq && teamModeOn && localStorage.getItem('teamMode') === 'on';
  let devices = [];
  try { devices = await navigator.mediaDevices.enumerateDevices(); } catch { /* 忽略 */ }
  if (!alive()) return;
  const sink = TM.pickCableSink?.(devices) || { id: '', label: '' };
  if (!sink.id) {
    flash('队友模式：没找到「CABLE Input」播放设备。请装 VB-CABLE 驱动（装一次即可，不用开任何程序），装完重开灵溪', 'bad');
    return;
  }
  const mic = TM.pickCableMic?.(devices) || { id: '', label: '' };
  // 存快照：只记进入前的语音输出设备（VOICE sink），关队友时还原它。
  const fullSnap = { ...snap, backend: 'cable' };
  localStorage.setItem('teamSnapshot', JSON.stringify(fullSnap));
  if (!alive()) return;
  // 关键：先开双路监听再切 sink。setVoiceSink 会 invalidateSink 让两路下次都重切。
  setTeamMonitor(true);
  setVoiceSink(sink.id, sink.label || 'CABLE Input');
  const micHint = mic.label ? `游戏/语音软件里把麦克风选「${mic.label}」` : '游戏/语音软件里把麦克风选「CABLE Output」';
  flash(`队友模式就绪（CABLE）：TTS 已进 CABLE Input，${micHint}；你自己从扬声器听，字幕照常`, 'ok');
}

// ============ VM 后端（兼容保留）：Banana B1 总线方案 ============
// VM 相关全部挪到设置/高亮之后：VM 起不来只提示，队友模式的「文本直念」照常可用。
async function connectVmForTeam(TM, snap, seq) {
  // 拉 VM 最长 6 秒；这期间用户可能点代说把队友顶掉。被顶掉就别再写路由/切设备。
  const alive = () => seq === teamSeq && teamModeOn;
  const ready = await ensureVmReady(TM);
  if (!alive()) return;
  if (!ready.ok) {
    flash('VoiceMeeter 没起来：队友已开、能打字直念，但声音还没进 VM（对方暂时听不到）', 'bad');
    return;
  }
  // 2026-12-01 反转：Banana/Potato 有 B2——TTS 走 AUX→B1 且 B2 关、游戏声走 VAIO→B2，
  // 字幕切 B2 只采游戏声。系统默认扬声器保持 Realtek，不动；游戏在自身设置里选 Voicemeeter Input。
  let edition = 'basic';
  try {
    const d = await api.vmRoute?.('detect');
    if (d?.ok && d.edition) edition = d.edition;
  } catch { /* 老壳没 detect 口，按标准版 */ }
  const R = TM.routesFor?.(edition) || { ROUTE_KEYS: TM.ROUTE_KEYS, ROUTE_ON: TM.ROUTE_ON, ROUTE_OFF: TM.ROUTE_OFF, captionBus: '' };
  // 版本一旦定下就写进快照——即使后面早退，关队友时也按这个版本还原，不会拿标准版 keys 去关 Banana。
  // routeApplied 保持 snap 里的值（进入时是 false）：此时还没写路由，关时不能拿缺省值覆盖用户原值。
  localStorage.setItem('teamSnapshot', JSON.stringify({ ...TM.makeSnapshot({ ...snap, vmEdition: edition }, R.ROUTE_KEYS), routeApplied: snap.routeApplied }));

  let devices = [];
  try { devices = await navigator.mediaDevices.enumerateDevices(); } catch { /* 忽略 */ }
  const sink = TM.pickTeamSink(devices, edition);
  if (!sink.id) {
    const want = edition === 'basic' ? 'Voicemeeter Input' : 'Voicemeeter AUX Input';
    flash(`队友模式：没找到「${want}」这个播放设备。请在 VoiceMeeter 里确认虚拟声卡已装好，或右键音量图标→声音设置里看有没有它`, 'bad');
    return;
  }
  // 按本版本真实的 keys 再读一次当前路由值（ensureVmReady 只探了 Strip[0].A1，覆盖不到 Banana 的 Strip[3]），
  // 这样快照存的是「进入前实际值」，关队友时能逐个还原，不会把用户原有 B1 状态冲掉。
  let routeBefore = {};
  try {
    const cur = await api.vmRoute?.('get', R.ROUTE_KEYS);
    if (cur?.ok) routeBefore = cur.values || {};
  } catch { /* 读不到就用缺省，由 routeFromSnapshot 兜底 */ }
  const fullSnap = TM.makeSnapshot({ ...snap, ...routeBefore, vmEdition: edition }, R.ROUTE_KEYS);
  // 2026-12-01：B1 推子是浮点 dB，get 会 round，所以单独用 getf 记下进入前的真值。
  fullSnap.teamBusGainBefore = await readTeamBusGainRaw();
  fullSnap.teamGainApplied = false;
  localStorage.setItem('teamSnapshot', JSON.stringify(fullSnap));
  // 写路由前再验一次存活：detect/enumerate/get 这几步 await 期间用户可能已点代说把队友顶掉。
  if (!alive()) return;
  const r = await api.vmRoute?.('set', R.ROUTE_ON);
  if (!alive()) {
    // 写路由期间被顶掉：turnTeamModeOff 已经还原过，但它在 await 前跑、可能没覆盖到这次 set，
    // 这里按快照再还原一次（幂等），确保不会出现"队友已关但 B1 还开"。
    try { await api.vmRoute?.('set', TM.routeFromSnapshot(fullSnap, R.ROUTE_KEYS)); } catch { /* VM 没运行 */ }
    return;
  }
  if (!r?.ok) { flash('VoiceMeeter 路由没配上：' + (r?.error || 'VM 没运行'), 'bad'); return; }
  // 路由真的写成功了，关队友时才需要还原；标记进快照。
  localStorage.setItem('teamSnapshot', JSON.stringify({ ...fullSnap, routeApplied: true }));
  // 队友音量在路由成功后才应用：被代说顶掉时 turnTeamModeOff 已按快照还原，这里不再补写。
  if (!alive()) return;
  // 读不到原推子就别改：改了也没法还原，宁可这次队友音量不生效。
  const hasBefore = typeof fullSnap.teamBusGainBefore === 'number';
  const gainOk = hasBefore && await writeTeamBusGain(teamVolDb(), { persist: false });
  if (!hasBefore && teamVolDb() !== 0) flash('队友音量这次没生效：读不到 VoiceMeeter 原来的推子', 'warn');
  if (!alive()) {
    // 写推子期间被代说顶掉：turnTeamModeOff 读到的快照还没标记改过推子，这里自己补还原。
    // 走同一条串行队列，别被仍在排队的滑块写盖掉。
    if (gainOk) { try { await queueTeamVolWrite(fullSnap.teamBusGainBefore); } catch { /* VM 没运行 */ } }
    return;
  }
  if (gainOk) localStorage.setItem('teamSnapshot', JSON.stringify({ ...fullSnap, routeApplied: true, teamGainApplied: true }));
  setVoiceSink(sink.id, sink.label || (edition === 'basic' ? 'Voicemeeter Input' : 'Voicemeeter AUX Input'));
  // 有 B2 就让字幕切过去采游戏声；标准版没 B2，字幕维持现状靠 onSpeak 屏蔽她的声音。
  if (R.captionBus) {
    try { api.captionUseBus?.(R.captionBus); } catch { /* 老壳没这个口 */ }
    flash(`队友模式就绪：TTS 走 AUX→B1 给队友、游戏声走 VAIO→B2 给字幕；系统默认扬声器保持不动，游戏内输出选「Voicemeeter Input」`, 'ok');
  } else {
    flash('队友模式就绪：声音已进 VoiceMeeter，你自己从 A1 听到、队友从 B1 听到', 'ok');
  }
}

// 队友模式关：状态先落、VM 还原随后做，UI 立刻响应。
// quiet=true 用于「被代说顶掉」——提示交给代说自己弹，别刷两条。
async function turnTeamModeOff({ quiet = false } = {}) {
  if (!teamModeOn) return;
  teamSeq += 1;                         // 作废还在跑的 connectVmForTeam，别把 B1 又开回去
  teamModeOn = false;
  localStorage.setItem('teamMode', 'off');
  reportTeamState();
  applyTeamBtn();
  const TM = window.TeamMode;
  if (!TM) return;
  const snap = teamSnapshot();
  // 关双路监听：无论哪种后端都要关（CABLE 模式靠它；VM 模式本来就是 false，关了无害）。
  setTeamMonitor(false);
  if (snap?.backend !== 'vm' && teamBackend !== 'vm') {
    // —— CABLE 后端：纯软件还原，不碰 VM 路由/推子/字幕总线 ——
    // 字幕本来就走 Loopback、从没被 CABLE 改道，无需 captionUseBus。
    if (TM.validSnapshot(snap)) setVoiceSink(snap.voiceSinkId, snap.voiceSinkLabel);
    if (!quiet) flash('队友模式已关：语音输出已还原（代说没动）', 'ok');
    return;
  }
  // —— VM 后端（兼容）：用进入时的版本还原对应条带 ——
  const R = TM.routesFor?.(snap?.vmEdition || 'basic') || { ROUTE_KEYS: TM.ROUTE_KEYS, ROUTE_OFF: TM.ROUTE_OFF, captionBus: '' };
  // routeApplied=false = 路由从没写进去（早退/VM 没起来）。此时快照里是缺省值，
  // 写回去会把用户原来的 B1/B2 冲掉——直接跳过路由还原，只还原语音输出和字幕。
  if (snap?.routeApplied !== false) {
    const saved = TM.routeFromSnapshot(snap, R.ROUTE_KEYS);
    const routeBack = Object.keys(saved).length ? saved : R.ROUTE_OFF;
    try {
      const r = await api.vmRoute?.('set', routeBack);
      if (!quiet && !r?.ok) flash('VoiceMeeter 路由还原失败：' + (r?.error || 'VM 没运行'), 'bad');
    } catch { /* VM 没运行 */ }
  }
  // 队友音量：只在真的改过 B1 推子时还原，别覆盖用户在 VM 里手动拖过的值。
  clearTimeout(teamVolTimer); teamVolTimer = null;
  if (snap?.teamGainApplied === true && typeof snap.teamBusGainBefore === 'number') {
    try { await queueTeamVolWrite(snap.teamBusGainBefore); } catch { /* VM 没运行 */ }
  }
  // 字幕撤销改道（仅 VM 后端用得到）。
  try { api.captionUseBus?.(''); } catch { /* 老壳没这个口 */ }
  if (TM.validSnapshot(snap)) setVoiceSink(snap.voiceSinkId, snap.voiceSinkLabel);
  if (!quiet) flash('队友模式已关：语音输出已还原（代说没动）', 'ok');
}

async function toggleTeamMode() {
  if (teamBusy) return;
  const TM = window.TeamMode;
  if (!TM) { flash('队友模式模块没加载（team-mode.js）', 'bad'); return; }
  teamBusy = true;
  try {
    if (!teamModeOn) {
      // —— 开：先把不依赖 VM 的事全做完，立刻高亮，VM 放最后拉起 ——
      // ① 关代说（两个「打字直念」不能同时亮）
      turnSpeakModeOff();
      // ② 存快照：语音输出先存；路由值此刻读不到就留空，VM 起来后再补。
      //    routeApplied=false：还没写 VM 路由，早退时关队友不该把缺省值当"原值"写回去。
      const snap = { ...TM.makeSnapshot({ voiceSinkId, voiceSinkLabel }), routeApplied: false };
      localStorage.setItem('teamSnapshot', JSON.stringify(snap));
      // ③ 置状态 + 高亮：不依赖 VM，点下去立刻生效
      teamModeOn = true;
      localStorage.setItem('teamMode', 'on');
      reportTeamState();
      applyTeamBtn();
      const seq = ++teamSeq;
      if (teamBackend === 'vm') {
        flash('队友模式已开：代说已关，正在接 VoiceMeeter…', 'ok');
        // VM 后端：拉起 VM → 补快照路由 → 改道 → 切 TTS 设备；失败只提示，不回滚状态
        await connectVmForTeam(TM, snap, seq);
      } else {
        flash('队友模式已开：代说已关，正在接 VB-CABLE…', 'ok');
        // CABLE 后端：纯驱动，枚举设备 → 切 CABLE Input → 开本地监听，全程不拉程序
        await connectCableForTeam(TM, snap, seq);
      }
    } else {
      // —— 关：和「被代说顶掉」共用同一套还原，绝不半途卡住 ——
      await turnTeamModeOff();
    }
  } finally {
    teamBusy = false;
    applyTeamBtn();
  }
}
document.getElementById('cardTeamBtn')?.addEventListener('click', (e) => {
  e.stopPropagation();
  toggleTeamMode();
});
// 快捷栏的「队友」按钮经主进程转到主窗执行；面板窗收到请求直接忽略，避免各切一次。
api.onTeamToggle?.(() => { if (VIEW === 'main') toggleTeamMode(); });
api.onTeamMode?.((on) => {
  const next = !!on;
  if (VIEW === 'main' || next === teamModeOn) return;
  teamModeOn = next;
  applyTeamBtn();
});

// 代说：绕过大脑，直接发 tts.speak。原样念、不改写、不等模型。
// 长句带 stream 逐句播（首句快开口），短句整段。图片没法念，只记进对话不播。
function sendSpeak(text) {
  const cid = crypto.randomUUID?.() ?? ('s' + Date.now());
  chatLine('me', text);
  setCardReply('她来念…');
  api.sendAction?.('tts.speak', { text, stream: text.length > 60 }, cid)
    .then((r) => { if (!r?.ok) setCardReply('念不出来（语音没接上？）', true); })
    .catch(() => setCardReply('念不出来', true));
}

async function sendCardChat() {
  const input = document.getElementById('cardChatInput');
  let text = String(input?.value ?? '').trim();
  // 代说 / 队友直念都只念字：圈选的图片路径不念出来（否则队友听见一串文件名），清掉即可
  if (cardPendingImage && !speakMode && !teamModeOn) {
    text = `${text ? text + ' ' : ''}（图片：${cardPendingImage}）`;
    cardPendingImage = '';
  }
  if (!text) { if (speakMode || teamModeOn) cardPendingImage = ''; return; }
  input.value = '';
  // 关键命令：？开头 → 问大脑，答完念出来（与对话面板同一入口）
  // 2026-12-04：代说模式同样支持——问灵溪、她答完念出来。
  if (teamModeOn || speakMode) {
    const parsed = window.TeamMode?.parseTeamAsk?.(text, true) || { ask: false };
    if (parsed.ask) {
      if (!parsed.question) { setCardReply('问号后面写上要问的话，如「？几点集合」', true); return; }
      sendTeamAsk(parsed.question);
      return;
    }
  }
  // 代说按钮或队友模式：不检查大脑、不显示「正在想」，直接念
  if (speakMode || teamModeOn) { sendSpeak(text); return; }
  const brain = view.metrics.get('brain');
  if (!brain || brain.level === 'bad') { setCardReply('大脑还没接上（看「大脑」那格）', true); return; }
  const cid = crypto.randomUUID?.() ?? ('c' + Date.now());
  chatCid = cid;
  // 2026-11-21：卡片里发的也要出现在对话面板，否则两边消息对不上
  chatLine('me', text);
  chatPending = chatLine('pending', '……正在想');
  setCardReply('……');
  api.sendAction?.('chat', { text }, cid)
    .then((r) => {
      if (r?.cached) { settleChat('（这句之前念过，直接重播了）'); return; }
      if (!r?.ok) setCardReply('发不出去', true);
    })
    .catch(() => setCardReply('发不出去', true));
}

document.getElementById('cardChatSend')?.addEventListener('click', () => { sendCardChat(); });
// X17：圈选 —— 全屏画框，松手确认后回来
document.getElementById('cardChatLasso')?.addEventListener('click', async () => {
  const r = await api.startLasso?.().catch(() => null);
  if (!r?.ok) setCardReply('拉不起圈选', true);
});
// 2026-12-02：选词/圈选/翻译统一送进「跟她说」对话面板的代发送栏。
// 只填不发送——用户补一句要求再点「发送」。图片进附件条，不当文字念。
function deliverToChat(text, imagePath) {
  try { openChat(); } catch { /* 面板拉不起来也不丢内容 */ }
  if (imagePath) addChatAttachment({ kind: 'image', path: String(imagePath), name: chatBaseName(imagePath), size: 0 });
  const t = String(text ?? '').trim();
  if (!chatInput) return;
  if (!t) { chatInput.focus(); return; }
  const cur = String(chatInput.value ?? '').trim();
  if (!cur.includes(t)) chatInput.value = `${cur ? cur + ' ' : ''}${t}`;
  inputAutoGrow();
  updateChatSendState();
  chatInput.focus();
}
api.onLassoDone?.((d) => {
  if (!d?.ok) { flash(d?.reason ?? '圈选没成', 'bad'); return; }
  deliverToChat('', d.path);
  flash('图圈好了，写要求后点「发送」', 'ok');
});
// X19：工具条「翻译」→ 开对话面板，把选段和目标语言交给模型
api.onSelectionTranslate?.((d) => {
  const t = String(d?.text ?? '').trim();
  if (!t) return;
  deliverToChat(`把下面这段翻译成${d?.target ?? '中文'}，只给译文，不要解释：\n\n${t}`);
});

// X17：划词（Ctrl+Alt+S）—— 把选中的文字带进对话面板的代发送栏
api.onSelectionDone?.((d) => {
  const t = String(d?.text ?? '').trim().slice(0, 400);
  if (!t) return;
  deliverToChat(`（选中：${t}）`);
});
document.getElementById('cardChatInput')?.addEventListener('keydown', (e) => {
  // IME 安全：拼音选字中的 Enter 不发送
  if (e.key === 'Enter' && !e.isComposing && e.keyCode !== 229) { e.preventDefault(); sendCardChat(); }
  if (e.key === 'Escape') { e.stopPropagation(); }
});

// 卡片高度上报（只给主窗/非独立卡片视图用）。
// 独立卡片窗现在铺满窗口，拉高后由遥测/交互两个分区自己吸收多余高度，
// 不再测量自然高度、也不再改窗口尺寸 —— 用户拉到哪就是哪。
let cardHeightTimer = null;
function reportCardHeight() {
  clearTimeout(cardHeightTimer);
  cardHeightTimer = setTimeout(() => {
    if (VIEW === 'card') return;
    const el = document.getElementById('card');
    if (!el) return;
    const h = Math.round(el.getBoundingClientRect().height);
    if (h > 0) api.reportCardHeight?.(h);
  }, 60);
}

function settleChat(text, isError = false) {
  const node = chatPending ?? chatLine(isError ? 'err' : 'her', text);
  node.className = `line ${isError ? 'err' : 'her'}`;
  renderChatText(node, text);
  chatPending = null;
  chatCid = null;
  teamAskCid = null;
  setCardReply(text, isError);
}

document.getElementById('chatClose')?.addEventListener('click', () => closeChat());

// 快捷栏发出去的那一句：也补进对话流，别让两处各说各的
// 别的窗口发出的聊天（快捷栏 / 另一个面板）也补进我这边的对话流
api.onChatMe?.((d) => {
  if (!d?.cid || !d?.text) return;
  if (d.cid === chatCid) return;          // 自己发的，本地已经写过了
  chatCid = d.cid;
  chatPending = null;
  chatLine('me', String(d.text));
  // 代说 / 缓存复用都不走大脑，别挂「正在想」空等
  if (!d.speak && !d.cached) chatPending = chatLine('pending', '……正在想');
});

api.onQuickSent?.((d) => {
  if (!d?.text) return;
  chatCid = d.cid;
  chatPending = null;
  chatLine('me', String(d.text));
  chatPending = chatLine('pending', '……正在想');
});
// 2026-11-25 重排：文件权限已并入「其他」浮层，点击与状态刷新都在上方接线里处理。
// 2026-11-20：面板被拉坏了（全屏/跑出屏幕），Esc 一下就回默认大小
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && chatLightbox && !chatLightbox.hidden) {
    e.preventDefault(); e.stopImmediatePropagation(); closeChatLightbox(); return;
  }
  if (e.key === 'Escape' && chatTextMenu && !chatTextMenu.hidden) {
    e.preventDefault(); e.stopImmediatePropagation(); hideChatTextMenu(); return;
  }
  if (e.key !== 'Escape') return;
  const t = e.target;
  if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable)) return;
  api.panelReset?.();
});

// 信息卡里的输入框：回车就发，跟对话面板一致
document.getElementById('cardChatInput')?.addEventListener('keydown', (e) => {
  // IME 安全：拼音选字中的 Enter 不发送
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && e.keyCode !== 229) { e.preventDefault(); sendCardChat(); }
});
async function appendImageToChat(file) {
  if (!file) return;
  const buf = await file.arrayBuffer();
  const r = await api.saveChatImage?.(new Uint8Array(buf), (file.name?.split('.').pop() || 'png'));
  if (r?.ok) addChatAttachment({ kind: 'image', path: r.path, name: file.name || chatBaseName(r.path), size: file.size || 0 });
  else flash('图没存下来：' + (r?.reason ?? ''), 'bad');
}
async function appendFileToChat(file) {
  if (!file) return;
  const buf = await file.arrayBuffer();
  const r = await api.saveChatFile?.(new Uint8Array(buf), file.name || 'file');
  if (r?.ok) addChatAttachment({ kind: 'file', path: r.path, name: r.name || file.name, size: r.size || file.size || 0 });
  else flash('文件没存下来：' + (r?.reason ?? ''), 'bad');
}

// 粘贴图片（Ctrl+V）
chatInput?.addEventListener('paste', (e) => {
  const files = [...(e.clipboardData?.files ?? [])].filter((f) => f.type.startsWith('image/'));
  if (!files.length) return;
  e.preventDefault();
  files.forEach((f) => appendImageToChat(f));
});

// 选图 / 选文件按钮
document.getElementById('chatPick')?.addEventListener('click', async () => {
  const r = await api.pickChatImage?.().catch(() => ({ ok: false }));
  if (!r?.ok || !r.path) return;
  addChatAttachment({ kind: 'image', path: r.path, name: r.name || chatBaseName(r.path), size: r.size || 0 });
  flash('图放进去了，按 Enter 发给她', 'ok');
});
document.getElementById('chatFilePick')?.addEventListener('click', async () => {
  const r = await api.pickChatFile?.().catch(() => ({ ok: false }));
  if (!r?.ok || !r.path) return;
  addChatAttachment({ kind: 'file', path: r.path, name: r.name || chatBaseName(r.path), size: r.size || 0 });
  flash('文件放进去了，按 Enter 发给她', 'ok');
});
document.getElementById('chatImageInput')?.addEventListener('change', (e) => {
  Array.from(e.target.files || []).forEach((f) => appendImageToChat(f));
  e.target.value = '';
});
document.getElementById('chatFileInput')?.addEventListener('change', (e) => {
  Array.from(e.target.files || []).forEach((f) => appendFileToChat(f));
  e.target.value = '';
});

// 整个对话面板都能拖入图片/文件：松手前给虚线提示，松手后按类型走各自的落盘链路。
const chatDrop = document.getElementById('chatDrop');
const dragHasFiles = (e) => Array.from(e.dataTransfer?.types || []).includes('Files');
let chatDragDepth = 0;
chatEl?.addEventListener('dragenter', (e) => {
  if (!dragHasFiles(e)) return;
  e.preventDefault();
  chatDragDepth += 1;
  if (chatDrop) chatDrop.hidden = false;
});
chatEl?.addEventListener('dragover', (e) => {
  if (!dragHasFiles(e)) return;
  e.preventDefault();
  e.dataTransfer.dropEffect = 'copy';
});
chatEl?.addEventListener('dragleave', (e) => {
  e.preventDefault();
  chatDragDepth = Math.max(0, chatDragDepth - 1);
  if (!chatDragDepth && chatDrop) chatDrop.hidden = true;
});
chatEl?.addEventListener('drop', (e) => {
  e.preventDefault();
  chatDragDepth = 0;
  if (chatDrop) chatDrop.hidden = true;
  Array.from(e.dataTransfer?.files || []).forEach((f) => {
    if (/^image\//.test(f.type)) appendImageToChat(f);
    else appendFileToChat(f);
  });
});

chatInput?.addEventListener('input', () => { inputAutoGrow(); updateChatSendState(); });
chatSend?.addEventListener('click', sendChat);
chatInput?.addEventListener('keydown', (e) => {
  // IME 安全：拼音选字中的 Enter 不发送（keyCode 229 兼容 Safari 事件顺序）
  if (e.key === 'Enter' && !e.isComposing && e.keyCode !== 229) { e.preventDefault(); sendChat(); }
  if (e.key === 'Escape') { e.stopPropagation(); closeChat(); }
});
updateChatSendState();

// 2026-11-25：发送栏 ↑↓ 翻已发过的话（三栏共用主进程那份历史）。
// 2026-12-04：↑↓ 只「选中」——回填文字，不再自动播。回车发送后由灵溪决定
// 播旧音频（这句合成过）还是流式新生成；200 条 / 24 小时的语音索引仍供判定用。
// 只在方向键时介入，不碰 Enter/Escape —— 那两处已有监听各管各的。
function attachSentHistory(input) {
  if (!input) return;
  let list = [];
  let idx = -1;    // -1 = 写新的；0..n-1 = 翻到第几条（0 最近）
  let draft = '';
  let loading = false;
  let pendingDir = 0;
  // 2026-12-04 修：原来只在第一次按 ↑ 时拉一次历史就永久缓存，
  // 代说/队友连着发的新句永远进不了 list —— 用户看到的就是「有些历史翻不到」。
  // 每次翻页都重新拉；翻页进行中收到主进程的 sent:changed 也直接刷新。
  const refresh = () => {
    api.getSentHistory?.()?.then?.((h) => { if (Array.isArray(h)) list = h; }).catch?.(() => {});
  };
  const recall = (dir) => {
    const apply = () => {
      if (!list.length) return;
      if (idx === -1 && dir < 0) draft = input.value;
      let next = idx + dir;
      if (next < 0) next = 0;
      if (next >= list.length) { idx = -1; input.value = draft; }
      else { idx = next; input.value = list[list.length - 1 - next] ?? ''; }
      input.setSelectionRange?.(input.value.length, input.value.length);
    };
    if (loading) { pendingDir = dir; return; }
    loading = true;
    const p = api.getSentHistory?.();
    Promise.resolve(p)
      .then((h) => { if (Array.isArray(h)) { list = h; apply(); } })
      .catch?.(() => { if (list.length) apply(); })
      .finally(() => {
        loading = false;
        if (pendingDir) { const d = pendingDir; pendingDir = 0; recall(d); }
      });
  };
  api.onSentChanged?.(refresh);   // 新发一句就更新数据源，但不动正在翻的下标
  input.addEventListener('keydown', (e) => {
    if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return;
    e.preventDefault();
    recall(e.key === 'ArrowUp' ? -1 : 1);
  });
  input.addEventListener('input', () => { idx = -1; });
}

// 历史回放：主进程只送主窗一份，Force 播（最近手势可能在别的窗，别被租约挡掉）。
// 2026-12-04：回放是「翻到就立刻重听」，不是排队等她把当前那句说完。
// 先 stopSpeaking() 打断当前播放、清掉无缝引擎的游标和队列，再把目标整句排进去 ——
// 否则回放块会接在共享游标 nextStart 后面（听着就是「顺序乱 / 接在后面响」）。
api.onVoiceReplay?.(({ files } = {}) => {
  if (!Array.isArray(files)) return;
  const playable = files.filter((rel) => /^voice-dyn\/[A-Za-z0-9._-]+\.wav$/i.test(rel));
  if (!playable.length) return;
  stopSpeaking();                        // 打断当前 + 清游标 + 清队列，回放独占
  for (const rel of playable) playVoice(rel, 0.85, true);
});
attachSentHistory(document.getElementById('cardChatInput'));
attachSentHistory(document.getElementById('chatInput'));


// 启动时读一次「用户摆的布局」（存壳本地 userData）
(async () => {
  try {
    const raw = await api.getMenuLayout?.();
    if (raw?.containers?.length) {
      userContainers = raw.containers;
      refreshContainers();
    }
  } catch { /* 没存过就算了 */ }
})();

initTheme();
// 一个控制器管盘和圆标：先按旧 localStorage 镜像立即渲染，再用主进程权威值覆盖。
// 这样开机不会先 100% 再跳一下，老用户的缩放也不会丢。
const ScaleCtor = window.LingxiScale?.createScaleController;
if (ScaleCtor) {
  scale = ScaleCtor({
    bridge: api,
    onChange: (s) => {
      RING_SCALE = s.ring;
      DOT_SCALE = s.dot;
      applyRingScale();
      applyDotScale();
      applyAllChips();
      if (ringOpen) drawRing();
    },
  });
  // 控制器构造时不会触发 onChange：这里必须先用快照把渲染变量灌进去。
  // 否则重启后 ui-scale.json 明明还是 3.19，CSS 却按默认 1 画（用户看到「又变小了」）。
  const initialScale = scale.snapshot();
  RING_SCALE = initialScale.ring;
  DOT_SCALE = initialScale.dot;
  applyRingScale();
  applyDotScale();
  applyAllChips();
  scale.ready();   // 异步读 ui-scale.json；同步通道拿不到时用旧值补一次
} else {
  applyRingScale();
  applyDotScale();
  applyAllChips();
}
renderStatus();

// —— 卡头右侧喇叭：灵溪静音开关（音量为 0，不打断播放）——
// 2026-12-03 按截图把 ♪ 挪进四枚按钮组；图标是 SVG，靠 .off 切换开/关两只喇叭，
// 不再用 textContent 改写按钮（那样会把 SVG 抹掉）。
function applySoundToggle(applyNow = true) {
  const btn = document.getElementById('soundToggle');
  if (!btn) return;
  setAttrIfChanged(btn, 'title', soundMuted ? '灵溪已静音（音量为 0，点一下恢复）' : '灵溪静音：点一下把音量调到 0');
  setAttrIfChanged(btn, 'aria-pressed', soundMuted ? 'true' : 'false');
  setAttrIfChanged(btn, 'aria-label', soundMuted ? '灵溪已静音，点一下恢复' : '灵溪静音，点一下把音量调到 0');
  btn.classList.toggle('off', soundMuted);
  if (applyNow) refreshAudioVolumes();
}
document.getElementById('soundToggle')?.addEventListener('click', (e) => {
  e.stopPropagation();
  soundMuted = !soundMuted;
  try { localStorage.setItem('sounds', soundMuted ? 'off' : 'on'); } catch { /* 禁用存储时只留内存 */ }
  applySoundToggle();
  playSound('toggle');   // 静音时这条也是 0 音量，但播放链路照常跑
  flash(soundMuted ? '灵溪静音了（音量为 0）' : '灵溪声音恢复了', 'info');
});
// 真正出声的是圆标窗或最近手势窗，不是点了按钮的卡片窗：storage 事件把静音态跨窗同步。
window.addEventListener('storage', (e) => {
  if (e.key === 'sounds') {
    const next = e.newValue === 'off';
    if (next === soundMuted) return;
    soundMuted = next;
    applySoundToggle();
    return;
  }
  // 2026-12-04：输出设备/队友监听跨窗同步。关队友只在点按钮那个窗跑，
  // 其他窗的内存值会停在旧的虚拟声卡；播放引擎虽已实时读 localStorage，
  // 这里仍要刷新各窗的按钮状态与引擎缓存，免得 UI 和实际路由对不上。
  if (e.key === 'voiceSinkId' || e.key === 'voiceSinkLabel') {
    voiceSinkId = localStorage.getItem('voiceSinkId') || '';
    voiceSinkLabel = localStorage.getItem('voiceSinkLabel') || '';
    try { gaplessEngine?.invalidateSink?.(); } catch { /* 忽略 */ }
    refreshAudioOutBtn();
    return;
  }
  if (e.key === 'teamMonitor') {
    teamMonitorOn = e.newValue === 'on';
    try { gaplessEngine?.invalidateSink?.(); } catch { /* 忽略 */ }
  }
});
applySoundToggle();

// —— 圆标眨眼：5 帧序列帧（CSS dotBlink），JS 只负责随机间隔触发 ——
// 借鉴 NagaAgent 悬浮球：睁→半闭→闭→半闭→睁，CSS 里 350ms steps(5)。
// 间隔 15~30 秒随机（原来 4~9 秒太频繁，盯着桌面会烦），页面隐藏 / 贴边胶囊 / 拖拽时不排程。
const BLINK_MIN_MS = 15000;
const BLINK_MAX_MS = 30000;
const BLINK_ANIM_MS = 350;
let blinkTimer = null;
function scheduleBlink() {
  clearTimeout(blinkTimer);
  blinkTimer = setTimeout(() => {
    if (!document.hidden && mode !== 'ring' && !document.body.classList.contains('dock-pill') && !dragging) {
      dot.classList.remove('blinking');
      void dot.offsetWidth; // 强制重排，连续两次才能重放动画
      dot.classList.add('blinking');
      setTimeout(() => dot.classList.remove('blinking'), BLINK_ANIM_MS + 40);
    }
    scheduleBlink();
  }, BLINK_MIN_MS + Math.random() * (BLINK_MAX_MS - BLINK_MIN_MS));
}
scheduleBlink();

// —— 卡片顶部时钟：当前日期 + 时分，鼠标悬停显示农历 ——
// 农历沿用中枢 hub/core/date 的算法（Intl -u-ca-chinese），渲染层不引数据表、不调外部服务。
const CARD_WEEK = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
const CARD_CN_DAY = ['', '初一', '初二', '初三', '初四', '初五', '初六', '初七', '初八', '初九', '初十',
  '十一', '十二', '十三', '十四', '十五', '十六', '十七', '十八', '十九', '二十',
  '廿一', '廿二', '廿三', '廿四', '廿五', '廿六', '廿七', '廿八', '廿九', '三十'];
function cardLunarLabel(d) {
  try {
    const parts = new Intl.DateTimeFormat('zh-CN-u-ca-chinese', { year: 'numeric', month: 'long', day: 'numeric' }).formatToParts(d);
    const get = (t) => parts.find((p) => p.type === t)?.value ?? '';
    const month = get('month');
    const day = Number(get('day'));
    if (!month || !Number.isFinite(day)) return '';
    // Chromium 把干支放 yearName（Node 放 year），两种都要兼容。
    const y = (get('year') || get('yearName') || '').replace(/\d+/g, '').replace('年', '');
    return `${y ? y + '年' : ''}${month}${CARD_CN_DAY[day] ?? String(day)}`;
  } catch { return ''; }
}
let cardClockDayKey = '';
function updateCardClock() {
  if (!cardTime) return;
  const d = new Date();
  const hhmm = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  const text = `${d.getMonth() + 1}月${d.getDate()}日 ${hhmm}`;
  if (cardTime.textContent !== text) cardTime.textContent = text;
  // title 只在跨天时重算，避免每秒刷新把悬停提示闪掉。
  const dayKey = `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
  if (dayKey !== cardClockDayKey) {
    cardClockDayKey = dayKey;
    const lunar = cardLunarLabel(d);
    cardTime.title = `${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日 ${CARD_WEEK[d.getDay()]}${lunar ? ` · 农历${lunar}` : ''}`;
  }
}
updateCardClock();
setInterval(updateCardClock, 1000);

// 她回话时圆标光晕脉冲一次（一次性，不循环）。
function pulseDotReply() {
  dot.classList.remove('replying');
  void dot.offsetWidth;
  dot.classList.add('replying');
  setTimeout(() => dot.classList.remove('replying'), 460);
}

// 面板缩放：8 个方向同一套手柄；主进程用 geometry.resizeRect 按方向锚点改窗口，
// 拖完发 resize-end 立刻落盘（以前只有关窗才存，拖完退出就丢了）。
for (const el of document.querySelectorAll('.rz')) {
  el.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    e.preventDefault();
    el.setPointerCapture?.(e.pointerId);
    let lastX = e.screenX;
    let lastY = e.screenY;
    const dir = el.dataset.dir;
    el.classList.add('active');
    document.body.classList.add('resizing');
    const move = (ev) => {
      const dx = ev.screenX - lastX;
      const dy = ev.screenY - lastY;
      if (!dx && !dy) return;
      lastX = ev.screenX;
      lastY = ev.screenY;
      api.resizePanel?.(dir, dx, dy);
    };
    const up = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      window.removeEventListener('pointercancel', up);
      el.classList.remove('active');
      document.body.classList.remove('resizing');
      api.resizePanelEnd?.();
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', up);
  });
}



