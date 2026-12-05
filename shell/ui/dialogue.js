// 对话框悬浮窗：她说话时逐句生成一个气泡，打字机显示，说完自动淡出。
// 文字来自主进程转发的 notice{voice:true, text, turnId, durationMs}（见 shell/main.js applyShellDirective）。
(() => {
  'use strict';

  const api = window.dialogue || {};
  const $ = (id) => document.getElementById(id);
  const body = document.body;
  const stage = $('stage');
  const templates = {
    b5: $('tpl-b5'), b1: $('tpl-b1'), b3: $('tpl-b3'), b03: $('tpl-b03'), b04: $('tpl-b04'),
  };
  const FADE_MS = 300; // 与 dialogue.html 里 .entry 的 transition .28s 对齐
  const HOLD_MS = 3000; // 说完之后停 3 秒再淡出（12-05 从 4s 调短；时长即说完后的停留，不是整句时长）

  // ---------- 偏好（本机保存） ----------
  const KEY = 'dialoguePrefs';
  // b3 = 横向长条（双线蓝框 + 引号，截图款），现在是默认；颜色默认跟随当前主题。
  // 老存档若没主动选过样式/颜色（b5 + 黑边），自动迁到新默认；用户自己选过的保留。
  const def = { style: 'b3', color: 'auto', bubbleInk: 'auto', font: 22, scale: 100, v: 4 };
  let prefs = { ...def };
  try {
    const raw = localStorage.getItem(KEY);
    if (raw) {
      const old = JSON.parse(raw);
      prefs = { ...def, ...old };
      if ((old.v || 1) < 3 && old.style === 'b5' && (old.color === '#111111' || !old.color)) {
        prefs.style = 'b3'; prefs.color = 'auto'; prefs.bubbleInk = 'auto';
      }
      const savedScale = Number(old.scale);
      // 0% 是合法值（隐藏气泡），不能用 `|| 100` 兜底把它吞掉。
      prefs.scale = Math.max(0, Math.min(200, Number.isFinite(savedScale) ? savedScale : 100));
      prefs.v = 4;
    }
  } catch { /* 读不到就用默认 */ }
  function save() { try { localStorage.setItem(KEY, JSON.stringify(prefs)); } catch {} }

  // ---------- 应用偏好 ----------
  // 设置入口在主程序「其他」浮层，本窗只负责应用 + 落盘（见 dialogue:prefs IPC）。
  const STYLES = ['b5', 'b1', 'b3', 'b03', 'b04'];
  const AUTO = 'auto';
  function themeColor() {
    // 主题色表挂在 body[data-theme] 上，必须从 body 读；从 html 读会拿到固化的默认值。
    const raw = getComputedStyle(document.body).getPropertyValue('--theme-accent').trim();
    return /^#[0-9a-f]{6}$/i.test(raw) ? raw : '#45e6f5';
  }
  function effectiveColor() { return prefs.color === AUTO ? themeColor() : prefs.color; }
  function reportPrefs() {
    api.prefs?.({ ...prefs, color: effectiveColor(), followTheme: prefs.color === AUTO });
  }
  // 引号色块上是亮字还是暗字，取决于色块本身深浅；手动取深色也不会看不清。
  function quoteInk(hex) {
    const m = /^#([0-9a-f]{6})$/i.exec(hex || '');
    if (!m) return '#0a1218';
    const n = parseInt(m[1], 16);
    const lum = (0.299 * ((n >> 16) & 255) + 0.587 * ((n >> 8) & 255) + 0.114 * (n & 255)) / 255;
    return lum > 0.62 ? '#0a1218' : '#f5faff';
  }
  function applyPrefs() {
    // auto 时把 body 上的实际主题色落成具体值写到 html，避免 var() 在 html 作用域提前固化。
    const ink = prefs.color === AUTO ? themeColor() : prefs.color;
    const bubbleInk = prefs.bubbleInk === AUTO ? themeColor() : (prefs.bubbleInk || ink);
    document.documentElement.style.setProperty('--ink', ink);
    document.documentElement.style.setProperty('--bubble-ink', bubbleInk);
    document.documentElement.style.setProperty('--quote-ink', quoteInk(ink));
    document.documentElement.style.setProperty('--dlg-font', prefs.font + 'px');
    const s = Number(prefs.scale);
    document.documentElement.style.setProperty('--dlg-scale', String((Number.isFinite(s) ? s : 100) / 100));
  }
  applyPrefs();
  // 主题由主进程推过来：换肤时只换色，不动形状/字号；设置面板跟着显示实际色。
  api.onTheme?.((t) => {
    body.dataset.theme = String(t || 'cyber');
    applyPrefs();
    reportPrefs();
  });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') api.close?.(); });

  // 主程序「其他 → 对话框」下发的设置；气泡正在显示时也要立刻跟上。
  function applyIncomingPrefs(p) {
    if (!p) return;
    if (p.style && STYLES.includes(p.style)) prefs.style = p.style;
    if (p.color) {
      const c = p.color === AUTO || /^#[0-9a-f]{6}$/i.test(p.color) ? p.color : prefs.color;
      prefs.color = c; prefs.bubbleInk = c;
    }
    if (p.font) prefs.font = Math.max(12, Math.min(34, Number(p.font) || 22));
    if (p.scale != null) {
      const s = Number(p.scale);
      prefs.scale = Math.max(0, Math.min(200, Number.isFinite(s) ? s : 100));
    }
    applyPrefs();
    save();
    // 已在屏的气泡按新样式重画（不打断正在播的 TTS，只换外观）。
    for (const e of entries) {
      if (e.fading) continue;
      const tpl = templates[prefs.style] || templates.b5;
      const fresh = tpl.content.cloneNode(true).firstElementChild;
      const freshText = fresh.querySelector('.text');
      freshText.textContent = e.fullText;
      fresh.className = e.el.className;
      e.el.replaceWith(fresh);
      e.el = fresh;
      e.textEl = freshText;
    }
    fitWindow();
    reportPrefs();      // 应用完权威值再上报，别用旧 localStorage 把面板显示拉回旧值。
  }
  api.onPrefs?.(applyIncomingPrefs);
  reportPrefs();        // 打开时把当前值回给主程序，浮层好显示现状（auto 时带实际主题色）

  // ---------- 逐句气泡 ----------
  let entries = [];           // 当前屏幕上的气泡（含正在淡出的）
  let lastTurn = null;
  let lastText = '';

  // 窗口贴合气泡：两边各留 6px（尖角/描边）。
  // 默认 02 长条泡的引号角标探出气泡上下各约 20px，要额外留空，否则被窗口裁掉。
  // 空态缩到最小，完全透明、不挡点击。
  const PAD_X = 6;
  function fitWindow() {
    const live = entries.find((e) => !e.fading);
    if (!live) {
      api.resize?.(40, 30);
      return;
    }
    const raw = Number(prefs.scale);
    const scale = Math.max(0, Math.min(2, (Number.isFinite(raw) ? raw : 100) / 100));
    const quotePad = prefs.style === 'b3' ? Math.round(22 * scale) : 0;
    const padTop = prefs.style === 'b3' ? quotePad : 4;
    const padBottom = prefs.style === 'b3' ? quotePad : 10;
    stage.style.padding = `${padTop}px ${PAD_X}px ${padBottom}px`;
    // 始终按「完整文字」量，否则打字中/旧句退场时会把窗口误缩到半句宽。
    // offsetWidth 是未缩放的布局宽度，乘 scale 才是窗口该有的大小；
    // 用 getBoundingClientRect 会在窗口还没放大时被裁剪，量出偏小的值。
    const box = live.el.firstElementChild; // .b5 / .b1 / ...
    const prev = live.textEl.textContent;
    live.textEl.textContent = live.fullText || prev;
    const w = Math.ceil(box.offsetWidth * scale) + PAD_X * 2;
    const h = Math.ceil(box.offsetHeight * scale) + padTop + padBottom;
    live.textEl.textContent = prev;
    api.resize?.(w, h);
  }

  function syncState() {
    const live = entries.some((e) => !e.fading);
    body.classList.toggle('speaking', live);
    body.classList.toggle('idle', !live);
    fitWindow();
  }

  function fadeOut(entry) {
    if (!entry || entry.fading) return;
    entry.fading = true;
    clearInterval(entry.timer); entry.timer = null;
    clearTimeout(entry.endTimer); entry.endTimer = null;
    entry.textEl.classList.remove('caret');
    entry.el.classList.remove('enter');
    entry.el.classList.add('fading');
    syncState();
    entry.fadeTimer = setTimeout(() => {
      entry.el.remove();
      entries = entries.filter((x) => x !== entry);
      syncState();
      // 预览开着、又没有别的气泡在屏 → 恢复示例（真实 TTS 播完后回到预览）。
      if (previewOn && !entries.some((e) => !e.fading)) { showPreviewBubble(); return; }
      // 最后一条气泡淡出且没有预览 → 让主进程隐藏窗口（消息驱动，不透明常驻）。
      if (!previewOn && !entries.length) api.autoHide?.();
    }, FADE_MS);
  }

  // 收到一句话：新建一条气泡，整段文字逐字打出。
  // preview=true 表示设置面板的示例：不自动淡出、不闪打字光标，常驻等用户看效果。
  function show(text, turnId, durationMs, preview = false, system = false, level = 'info') {
    const str = String(text ?? '').trim();
    if (!str) return;
    // 同一个 turn 且内容没变（流式重发）就不重复播动画。
    if (turnId && turnId === lastTurn && str === lastText) return;
    lastTurn = turnId || null;
    lastText = str;

    // 上一句还没退场就先让它淡出：一句一条，不复用同一个气泡。
    entries.filter((e) => !e.fading).forEach((e) => fadeOut(e));

    const tpl = templates[prefs.style] || templates.b5;
    const frag = tpl.content.cloneNode(true);
    const el = frag.firstElementChild;
    if (system) {
      el.classList.add('sys');   // 系统提示：简洁横条，不用她的引号气泡
      el.classList.add(`lvl-${['bad', 'warn', 'ok', 'info'].includes(level) ? level : 'info'}`);
    }
    const textEl = el.querySelector('.text');
    // 先按完整文字排版量一次，窗口一次到位；随后清空交给打字机，避免逐字 resize 抖动。
    textEl.textContent = str;
    el.classList.add('enter');
    stage.appendChild(el);

    const entry = {
      el, textEl, fullText: str, preview,
      timer: null, endTimer: null, fadeTimer: null,
      fading: false, typedDone: false, bornAt: Date.now(),
    };
    entries.push(entry);
    syncState();               // 完整文字在屏 → fitWindow 量到最终尺寸

    if (preview || system) {
      // 示例常驻 / 系统提示：一次整段显示、不走打字机。系统提示下面单独给个短退场计时。
      entry.typedDone = true;
      if (system) entry.endTimer = setTimeout(() => fadeOut(entry), Number(durationMs) || 5200);
      return;
    }
    textEl.textContent = '';
    textEl.classList.add('caret');

    let i = 0;
    // 长句打快一点，短句打慢一点，整体控制在 durationMs 的 70% 左右。
    // 12-05 修：流式首块曾只带单块时长（~0.8s），气泡语音播到 5 秒就没了。
    // 这里按整段文本兜底，取两者较大值，别让气泡在语音播完前退场。
    const total = Math.max(Number(durationMs) || 0, Math.max(1200, str.length * 190));
    const step = Math.max(16, Math.min(70, Math.floor((total * 0.7) / str.length)));
    entry.timer = setInterval(() => {
      i++;
      textEl.textContent = str.slice(0, i);
      if (i >= str.length) {
        clearInterval(entry.timer); entry.timer = null;
        entry.typedDone = true;
        textEl.classList.remove('caret');
      }
    }, step);

    // TTS 播完（主进程按 durationMs+150 关嘴型），再缓冲 4 秒让人看清，然后淡出。
    entry.endTimer = setTimeout(() => fadeOut(entry), total + 200 + HOLD_MS);
  }

  // tts.stop：被提前打断。已念完的气泡立即退场；刚起头的新句别误伤。
  function onStop() {
    const now = Date.now();
    entries.filter((e) => !e.fading && (e.typedDone || now - e.bornAt > 500))
      .forEach((e) => fadeOut(e));
  }

  // ---------- 设置面板预览（桌面上真实气泡窗显示示例） ----------
  let previewOn = false;
  const PREVIEW_TURN = '__dialogue_preview__';
  const PREVIEW_TEXT = '灵溪：今天也要好好加油呀';
  function showPreviewBubble() {
    if (!previewOn) return;
    show(PREVIEW_TEXT, PREVIEW_TURN, 0, true);
  }

  // ---------- 接主进程事件 ----------
  api.onTtsText?.((payload) => show(payload?.text, payload?.turnId, payload?.durationMs, false, !!payload?.system, payload?.level));
  api.onTtsStop?.(onStop);
  api.onPreview?.((on) => {
    previewOn = !!on;
    if (previewOn) {
      // 重开预览时上次示例的 turnId 还在去重缓存里，清掉才能重新显示。
      if (lastTurn === PREVIEW_TURN) { lastTurn = null; lastText = ''; }
      // 有真实气泡在播就先不动，等它淡出时自动恢复示例；否则立即显示。
      if (!entries.some((e) => !e.fading && !e.preview)) showPreviewBubble();
    } else {
      // 只清示例气泡，别误伤真实播报。
      entries.filter((e) => e.preview && !e.fading).forEach((e) => {
        clearInterval(e.timer); clearTimeout(e.endTimer);
        e.fading = true; e.el.classList.add('fading');
        syncState();
        e.fadeTimer = setTimeout(() => {
          e.el.remove();
          entries = entries.filter((x) => x !== e);
          syncState();
        }, FADE_MS);
      });
    }
  });

  syncState();
})();
