// 媒体面板：显示 + 控制（播放/暂停、上一首/下一首、进度、单应用音量）
// 2026-11-18：① 音乐/视频分组；② 进度本地插值（不再只在 1.5s 事件里跳）；
//             ③ 时长未知（durationMs=0）时进度条禁用、标「时长未知」，不再假装能拖。
// 2026-12-01：① 音量不再进 DOM 结构键（原来中枢一回推就整行重建、滑块跳）；
//             ② 音量拖动改成轻节流，拖的时候就有反馈；
//             ③ 三个滑块（系统音量 / 进度 / 应用音量）都能用滚轮步进；
//             ④ 滚轮/拖动下发后加本地保护期，挡住中枢下一拍推回的旧值（回弹根因）。
const rowsEl = document.getElementById('rows');
const dragging = new Set();     // app：正在拖进度，别被下一次事件回弹
const draggingVol = new Set();  // app：正在拖应用音量，中枢回推时跳过它
const anchors = new Map();      // app -> { base, at, playing, dur }  本地推进的锚点
let tickTimer = null;

// ===== 纯函数区（test/media-slider.test.mjs 会整段抽出来用 vm 验证）=====
function clamp(v, lo, hi) { return Math.min(hi, Math.max(lo, Number(v) || 0)); }
function stepped(cur, dir, step, lo, hi) { return clamp(Number(cur) + dir * step, lo, hi); }
function held(expiresAt, ts) { return Number(expiresAt) > ts; }  // 本地保护期是否还有效
// ===== 纯函数区结束 =====

// 本地保护期：下发 action 后中枢要下一拍（~1.5s）才推回新值，这期间推来的还是旧值，
// 不能让它把滑块拽回去 —— 这就是「滚轮回弹」的根因。每次操作都把到期时间往后延，
// 连续滚轮/拖动时保护不断档；中枢真正应用成功后，下一拍推来的已是同值，保护到期自然接管。
const localHold = new Map();   // key -> 到期时间戳(ms)
function holdLocal(key, ms = 2000) { localHold.set(key, Date.now() + ms); }
function isHeld(key) { return held(localHold.get(key) || 0, Date.now()); }

// 滚轮步进：向上 = 加、向下 = 减；挡掉默认滚动，别让 #rows 跟着滚
function bindWheel(el, step, apply) {
  if (!el) return;
  el.addEventListener('wheel', (e) => {
    e.preventDefault(); e.stopPropagation();
    apply(e.deltaY < 0 ? 1 : -1, step);
  }, { passive: false });
}

function fmt(ms) {
  const n = Number(ms);
  if (!Number.isFinite(n) || n <= 0) return '0:00';
  const s = Math.floor(n / 1000);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

function act(id, payload) { window.mediaApi?.act(id, payload); }

function now() { return performance.now(); }

// 系统音量（面板顶部）：拖的时候只改数字，松手才真发；中枢推回来自动跟上
const masterEl = document.getElementById('masterVol');
const masterVal = document.getElementById('masterVal');
let masterDragging = false;
function setMasterUI(v) {
  if (!Number.isFinite(v) || masterDragging || isHeld('master')) return;
  if (masterEl) masterEl.value = String(v);
  if (masterVal) masterVal.textContent = `${v}%`;
}
masterEl?.addEventListener('input', () => {
  masterDragging = true;
  holdLocal('master');   // 拖动期间就挡回推，松手后再护一拍
  if (masterVal) masterVal.textContent = `${masterEl.value}%`;
});
masterEl?.addEventListener('change', () => {
  masterDragging = false;
  const p = Number(masterEl.value);
  if (Number.isFinite(p)) act('audio.setMasterVolume', { percent: p });
});
// 系统音量滚轮：一步 5%，本地先更新读数，立即下发（不设防抖，滚轮本就是离散步长）
bindWheel(masterEl, 5, (dir, step) => {
  const next = stepped(masterEl.value, dir, step, 0, 100);
  holdLocal('master');
  masterEl.value = String(next);
  if (masterVal) masterVal.textContent = `${next}%`;
  act('audio.setMasterVolume', { percent: next });
});

function posOf(app) {
  const a = anchors.get(app);
  if (!a) return 0;
  if (!a.playing || !(a.dur > 0)) return a.base;
  return Math.min(a.dur, a.base + (now() - a.at));
}

// 结构变了才重建；进度靠 tick、音量靠 syncVolumes 原地更新，都不重画整行。
// 2026-12-01：vol 从 key 里拿掉 —— 之前每回推一次音量就整行重建，正在拖的滑块会被销毁，
// 表现为「拖一下卡一下」。音量是纯显示值，没必要动 DOM 结构。
function structKey(items) {
  return items.map((s) => `${s.id}|${s.kind}|${s.title}|${s.playing}|${s.durationMs}`).join('~');
}

// 音量原地同步：结构不重建，只把不在拖动中的应用音量滑到最新值
function syncVolumes(items) {
  for (const s of items) {
    const app = String(s.app ?? s.id ?? '');
    if (draggingVol.has(app) || isHeld('vol:' + app)) continue;
    const v = Number(s.vol);
    if (!Number.isFinite(v)) continue;
    const row = rowsEl.querySelector(`.row[data-app="${CSS.escape(app)}"]`);
    const vol = row?.querySelector('.vol');
    if (vol && !vol.disabled && vol.value !== String(v)) vol.value = String(v);
  }
}

function rowHtml(s, app) {
  const dur = Number(s.durationMs) || 0;
  const pos = posOf(app);
  const pct = dur > 0 ? Math.min(100, (pos / dur) * 100) : 0;
  return `
    <div class="top">
      <span class="kind">${s.kind === 'video' ? '视频' : '音乐'}</span>
      <span class="title" title="${String(s.title ?? '').replace(/"/g, '&quot;')}">${String(s.title ?? '(无标题)')}</span>
      <span class="app">${app}</span>
    </div>
    <div class="ctl">
      <button data-a="prev" title="上一首">⏮</button>
      <button data-a="pp" title="播放 / 暂停">${s.playing ? '⏸' : '▶'}</button>
      <button data-a="next" title="下一首">⏭</button>
      <input class="seek" type="range" min="0" max="1000" value="${Math.round(pct * 10)}" ${dur > 0 ? '' : 'disabled'} />
      <input class="vol" type="range" min="0" max="100" value="${Number.isFinite(Number(s.vol)) ? Number(s.vol) : 100}" title="${Number.isFinite(Number(s.vol)) ? '应用音量' : '读不到这条会话的音量'}" ${Number.isFinite(Number(s.vol)) ? '' : 'disabled'} />
    </div>
    <div class="meta"><span class="time">${dur > 0 ? `${fmt(pos)} / ${fmt(dur)}` : '时长未知'}</span></div>`;
}

function mount(row, s, app) {
  row.querySelector('[data-a="pp"]').onclick = () => act('audio.playPause', { app });
  row.querySelector('[data-a="next"]').onclick = () => act('audio.next', { app });
  row.querySelector('[data-a="prev"]').onclick = () => act('audio.prev', { app });
  const seek = row.querySelector('.seek');
  // 2026-11-20：拖动时就发（节流 200ms）—— 只靠 change 的话，有的窗口松手不触发，看起来就是「拖不动」
  let seekSentAt = 0;
  const seekTo = () => {
    const dur = Number(s.durationMs) || 0;
    if (!(dur > 0)) return;
    const t = Math.round((Number(seek.value) / 1000) * dur);
    act('audio.seek', { app, positionMs: t });
  };
  seek.oninput = () => {
    dragging.add(app);
    holdLocal('seek:' + app);   // 拖动也护住：中枢回推的旧 positionMs 不能盖掉本地拖动
    const dur = Number(s.durationMs) || 0;
    row.querySelector('.time').textContent = `${fmt((Number(seek.value) / 1000) * dur)} / ${fmt(dur)}`;
    const nowTs = Date.now();
    if (nowTs - seekSentAt > 200) { seekSentAt = nowTs; seekTo(); }
  };
  seek.onchange = () => {
    dragging.delete(app);
    holdLocal('seek:' + app);
    const dur = Number(s.durationMs) || 0;
    const t = Math.round((Number(seek.value) / 1000) * dur);
    anchors.set(app, { base: t, at: now(), playing: !!s.playing, dur });
    seekTo();
  };
  // 进度滚轮：一步 5 秒（按 dur 换算成 0~1000 的步数），本地立刻插值 + 下发
  bindWheel(seek, 1, (dir) => {
    const dur = Number(s.durationMs) || 0;
    if (!(dur > 0)) return;
    const stepUnits = clamp(Math.round((5000 / dur) * 1000), 1, 1000);
    const next = stepped(seek.value, dir, stepUnits, 0, 1000);
    holdLocal('seek:' + app);
    seek.value = String(next);
    const t = Math.round((next / 1000) * dur);
    anchors.set(app, { base: t, at: now(), playing: !!s.playing, dur });
    const time = row.querySelector('.time');
    if (time) time.textContent = `${fmt(t)} / ${fmt(dur)}`;
    act('audio.seek', { app, positionMs: t });
  });
  const vol = row.querySelector('.vol');
  if (vol && !vol.disabled) {
    // 2026-12-01：由 120ms 防抖改成 80ms 节流 —— 拖动中就有反馈，不再「拖完才动」。
    // 同时把 app 标进 draggingVol，中枢回推的新音量不会把正在拖的滑块抢回去。
    let volSentAt = 0;
    const pushVol = () => { volSentAt = Date.now(); act('audio.setVolume', { app, percent: Number(vol.value) }); };
    vol.oninput = () => {
      draggingVol.add(app);
      holdLocal('vol:' + app);   // 拖动期间就挡回推，松手后再护一拍
      const ts = Date.now();
      if (ts - volSentAt > 80) pushVol();
    };
    vol.onchange = () => { draggingVol.delete(app); holdLocal('vol:' + app); pushVol(); };
    // 应用音量滚轮：一步 5%，本地即时更新 + 下发
    bindWheel(vol, 5, (dir, step) => {
      const next = stepped(vol.value, dir, step, 0, 100);
      holdLocal('vol:' + app);
      vol.value = String(next);
      act('audio.setVolume', { app, percent: next });
    });
  }
}

function render(list) {
  const items = Array.isArray(list) ? list.filter((s) => s && (s.kind === 'music' || s.kind === 'video')) : [];

  // 每次事件都校正锚点，但**不无条件重置**：有的播放器（Edge/网页）SMTC 位置是死的，
  // 每 1.5s 都报同一个旧值；旧做法每次都把锚点拉回去，进度条就永远停在原地。
  for (const s of items) {
    const app = String(s.app ?? s.id ?? '');
    // 保护期内不碰锚点：刚滚轮/拖过进度，中枢这一拍推来的还是旧 positionMs，
    // 重锚会把本地进度拽回去。保护到期后自然恢复校正。
    if (dragging.has(app) || isHeld('seek:' + app)) continue;
    const base = Number(s.positionMs) || 0;
    const dur = Number(s.durationMs) || 0;
    const playing = !!s.playing;
    const prev = anchors.get(app);
    let reset = !prev || prev.playing !== playing || prev.dur !== dur;
    if (!reset) {
      const interp = posOf(app);
      const ahead = base - interp;
      const behind = interp - base;
      if (ahead >= -200) {
        // 报送追上/超过插值：只有明显前跳（换曲、拖进度）才重锚
        reset = ahead > 1200;
      } else {
        // 报送落后于插值：报送值自己变了才算「真被拖回去」，否则当它数据陈旧、继续插值
        reset = behind > 3000 && Math.abs(base - prev.base) > 200;
      }
    }
    if (reset) anchors.set(app, { base, at: now(), playing, dur });
  }

  // 系统音量：同一个值挂在每条会话上，取第一条即可
  const sys = items.find((s) => Number.isFinite(s.systemVol))?.systemVol;
  if (Number.isFinite(sys)) setMasterUI(sys);

  // 音量/进度都是原地更新，结构没变也照常同步（拖动中的应用音量跳过，避免抢滑块）
  syncVolumes(items);

  const key = structKey(items);
  if (rowsEl.dataset.key === key) return;
  rowsEl.dataset.key = key;
  rowsEl.textContent = '';

  if (!items.length) {
    rowsEl.innerHTML = '<div class="empty">没有在放的东西</div>';
    requestAnimationFrame(fitToContent);
    return;
  }

  for (const kind of ['music', 'video']) {
    const group = items.filter((s) => s.kind === kind).slice(0, 3);
    if (!group.length) continue;
    const sec = document.createElement('div');
    sec.className = 'sec';
    sec.textContent = `${kind === 'video' ? '视频' : '音乐'} · ${group.length}`;
    rowsEl.appendChild(sec);
    for (const s of group) {
      const app = String(s.app ?? s.id ?? '');
      const row = document.createElement('div');
      row.className = 'row';
      row.dataset.app = app;
      row.innerHTML = rowHtml(s, app);
      rowsEl.appendChild(row);
      mount(row, s, app);
    }
  }
  // 布局稳定后按内容调窗口高度（下一帧量，避免拿到旧高度）
  requestAnimationFrame(fitToContent);
}

// 自适应：把「内容的自然高度」报给主进程，窗口自己长高/缩回；夹在 180 和屏幕 70% 之间由主进程做
let lastFit = 0;
function fitToContent() {
  try {
    const panel = document.getElementById('panel');
    if (!panel) return;
    const rows = document.getElementById('rows');
    const extra = panel.offsetHeight - rows.offsetHeight;   // 标题 + 面板内边距
    const need = Math.ceil(rows.scrollHeight + extra + 2);
    if (!(need > 0) || Math.abs(need - lastFit) <= 2) return;
    lastFit = need;
    window.mediaApi?.fit?.(need);
  } catch { /* 量不到就算了，保持原高度 */ }
}

// 250ms 推进一次：只改进度和文字，不重建 DOM
function tick() {
  for (const row of rowsEl.querySelectorAll('.row')) {
    const app = row.dataset.app;
    if (!app || dragging.has(app)) continue;
    const a = anchors.get(app);
    if (!a || !(a.dur > 0)) continue;
    const pos = Math.min(a.dur, posOf(app));
    const seek = row.querySelector('.seek');
    const time = row.querySelector('.time');
    if (seek && document.activeElement !== seek) seek.value = String(Math.round((pos / a.dur) * 1000));
    if (time) time.textContent = `${fmt(pos)} / ${fmt(a.dur)}`;
  }
}

function startTick() {
  if (tickTimer) return;
  tickTimer = setInterval(tick, 250);
}

window.mediaApi?.onTheme?.((t) => {
  document.body.dataset.theme = ['cyber', 'mist', 'mint', 'slate', 'blush'].includes(String(t)) ? String(t) : 'cyber';
});
window.mediaApi?.onUpdate((list) => {
  if (dragging.size) return;   // 拖着就先别动
  render(list);
});
window.mediaApi?.ready?.();
document.getElementById('close').addEventListener('click', () => window.mediaApi?.close());
// 播放面板也是子面板：右键退回菜单（收起自己），划了词要复制时不动
window.addEventListener('contextmenu', (e) => {
  e.preventDefault();
  const sel = window.getSelection?.();
  if (sel && !sel.isCollapsed && String(sel).trim()) return;
  window.mediaApi?.close();
});
startTick();

// 缩放：右/下/右下
for (const el of document.querySelectorAll('.mrz')) {
  el.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    e.preventDefault();
    el.setPointerCapture?.(e.pointerId);
    let lx = e.screenX, ly = e.screenY;
    const dir = el.dataset.dir;
    const move = (ev) => {
      const dx = ev.screenX - lx, dy = ev.screenY - ly;
      if (!dx && !dy) return;
      lx = ev.screenX; ly = ev.screenY;
      window.mediaApi?.resize?.(dir, dx, dy);
    };
    const up = () => { window.removeEventListener('pointermove', move); window.removeEventListener('pointerup', up); };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
  });
}
