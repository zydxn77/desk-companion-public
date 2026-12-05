// 主窗圆标 / 径向盘 —— 由 app.js 按 VIEW 拆出（classic script，和 app.js 共用全局词法环境）。
// 只在 index.html 通过 app-view-loader.js 按 ?view= 注入；其余视图用 app.js 里的同名兜底。
const rad = (d) => (d * Math.PI) / 180;
function pt(r, deg) { return [CX + r * Math.cos(rad(deg)), CY + r * Math.sin(rad(deg))]; }

function sectorPath(a0, a1, rOut = R_OUT, rIn = R_IN) {
  const [x1, y1] = pt(rOut, a0), [x2, y2] = pt(rOut, a1);
  const [x3, y3] = pt(rIn, a1), [x4, y4] = pt(rIn, a0);
  const big = a1 - a0 > 180 ? 1 : 0;
  return `M ${x1} ${y1} A ${rOut} ${rOut} 0 ${big} 1 ${x2} ${y2} L ${x3} ${y3} A ${rIn} ${rIn} 0 ${big} 0 ${x4} ${y4} Z`;
}

// 命中：返回 {kind:'center'} | {kind:'sector', index} | null
// 盘被滚轮缩放过，所以先把屏幕距离换算回 SVG 坐标（除 RING_SCALE）
function ringHit(x, y) {
  const c = dotCenter();
  const dx = (x - c.x) / RING_SCALE;
  const dy = (y - c.y) / RING_SCALE;
  const r = Math.hypot(dx, dy);
  if (r <= R_IN) return { kind: 'center' };
  // 法阵：按「离哪枚徽章圆心最近」判定。徽章之间是空的 —— 那儿不该触发任何入口。
  if (MENU_STYLE === 'rune' && MEDAL.n) {
    let best = null;
    for (let i = 0; i < MEDAL.n; i++) {
      const a = MEDAL.ang[i];
      if (a === null || a === undefined) continue;        // 没有入口的角度（空瓣 / 补位）
      const ar = rad(a);
      const mx = MEDAL.r * Math.cos(ar);
      const my = MEDAL.r * Math.sin(ar);
      const d = Math.hypot(dx - mx, dy - my);
      if (d <= MEDAL.R * 1.15 && (!best || d < best.d)) best = { d, i };
    }
    return best ? { kind: 'sector', index: best.i } : null;
  }
  if (r > R_OUT) return null;
  let ang = (Math.atan2(dy, dx) * 180) / Math.PI; // -180..180
  let rel = (ang - START_DEG) % 360;
  if (rel < 0) rel += 360;
  return { kind: 'sector', index: Math.floor(rel / STEP) };
}

// 自检口（预览台用）：把第 i 个入口的几何中心喂进 ringHit，看命中谁。
// 命中判定重写过就靠它验，别靠肉眼点。
window.ringHitProbe = (i) => {
  const c = dotCenter();
  let svgX;
  let svgY;
  if (MENU_STYLE === 'rune' && MEDAL.n) {
    const a = MEDAL.ang[i];
    if (a === null || a === undefined) return null;
    svgX = MEDAL.r * Math.cos(rad(a));
    svgY = MEDAL.r * Math.sin(rad(a));
  } else {
    let rel = (START_DEG + (i + 0.5) * STEP) % 360;
    if (rel < 0) rel += 360;
    const rr = (R_IN + R_OUT) / 2;
    svgX = rr * Math.cos(rad(rel));
    svgY = rr * Math.sin(rad(rel));
  }
  return ringHit(c.x + svgX * RING_SCALE, c.y + svgY * RING_SCALE);
};


// —— 法阵（rune）：2026-11-14 他给的参考图里借的「形」——
// ①橙焰符牌环 → 扇区画成**带缝隙的双线符牌**；③金线六芒星 → 内圈叠六芒星；
// ④古籍密写 → 外圈加**密刻度带**。借形不借色：所有描边都吃主题令牌，否则橙色配 jade 会打架。
// 命中完全不动 —— ringHit() 还是按整块扇区算角度，缝隙只是视觉。
// —— 法阵（rune）：环上一圈「小圆徽章」= 功能入口（照他给的参考图，2026-11-14 改）——
// 不再画扇形符牌、也不刻纹样：一个瓣就是一枚圆徽章，标签写在圆里（最多两行）。
// 空位也画（但要淡、且不能点），这样节点序号和 slots 序号一一对上，paintHot 才能按下标切。
// 命中不走角度分区，走「离哪个徽章圆心最近」—— 徽章之间是空的，不该误触。
const NS_SVG = 'http://www.w3.org/2000/svg';
const MEDAL = { n: 0, r: 0, R: 0, ang: [], enabled: [] };

// 标签切行：4 字以内一行；长的按 3 字切两行，再多就省略
function medalLines(label) {
  const s = String(label ?? '').replace(/\s+/g, '');
  if (!s) return [];
  if (s.length <= 4) return [s];
  const a = s.slice(0, 3);
  const b = s.slice(3);
  return b.length > 3 ? [a, `${b.slice(0, 2)}…`] : [a, b];
}

function drawSlotsRune(slots) {
  // 只用**真入口**均分一圈：空瓣 / 补位都不占角度。
  // （按 slots.length 均分的话，二级只剩两项时会缩在右上半圈，看着像坏了。）
  const live = [];
  slots.forEach((slot, i) => { if (slot.enabled) live.push({ slot, i }); });
  const n = Math.max(slots.length, 1);
  STEP = 360 / Math.max(live.length, 1);
  START_DEG = -90 - STEP / 2;
  const rMed = R_OUT * 0.78;                                   // 徽章圆心所在半径
  const r = Math.min(52, Math.max(30, ((2 * Math.PI * rMed) / Math.max(live.length, 1)) * 0.34));
  MEDAL.n = n; MEDAL.r = rMed; MEDAL.R = r; MEDAL.ang = new Array(n).fill(null);
  MEDAL.enabled = slots.map((s) => !!s.enabled);

  live.forEach(({ slot, i }, rank) => {
    const mid = -90 + rank * (360 / live.length);
    MEDAL.ang[i] = mid;
    const [cx, cy] = pt(rMed, mid);
    const g = document.createElementNS(NS_SVG, 'g');
    g.setAttribute('class', `sector medal${i === hotIndex ? ' hot' : ''}`);
    g.dataset.index = String(i);

    // 双层圆：外圈细、内圈实 —— 参考图里每枚徽章都是双环，单环像按钮不像印章
    const halo = document.createElementNS(NS_SVG, 'circle');
    halo.setAttribute('cx', String(cx));
    halo.setAttribute('cy', String(cy));
    halo.setAttribute('r', String(r + 4.5));
    halo.setAttribute('class', 'medal-halo');
    const ring = document.createElementNS(NS_SVG, 'circle');
    ring.setAttribute('cx', String(cx));
    ring.setAttribute('cy', String(cy));
    ring.setAttribute('r', String(r));
    ring.setAttribute('class', 'medal-ring');
    const bg = document.createElementNS(NS_SVG, 'circle');
    bg.setAttribute('cx', String(cx));
    bg.setAttribute('cy', String(cy));
    bg.setAttribute('r', String(r - 7));
    bg.setAttribute('class', 'medal-bg');
    g.append(halo, ring, bg);

    const lines = slot.enabled ? medalLines(labelWithState(slot)) : [];
    const lh = 13;
    const y0 = cy - ((lines.length - 1) * lh) / 2 + 4;
    lines.forEach((ln, k) => {
      const t = document.createElementNS(NS_SVG, 'text');
      t.setAttribute('x', String(cx));
      t.setAttribute('y', String(y0 + k * lh));
      t.setAttribute('class', slot.item?.danger ? 'medal-label danger' : 'medal-label');
      t.textContent = ln;
      g.appendChild(t);
    });
    ringSectors.appendChild(g);
  });
}

// 法阵的装饰层：三环 + 密刻度带 + 六芒星 + 缓转虚线环
function drawRuneDecor() {
  const NS = 'http://www.w3.org/2000/svg';
  const g = document.createElementNS(NS, 'g');
  g.setAttribute('class', 'decor rune-decor');

  const circle = (r, cls) => {
    const c = document.createElementNS(NS, 'circle');
    c.setAttribute('cx', String(CX));
    c.setAttribute('cy', String(CY));
    c.setAttribute('r', String(r));
    c.setAttribute('class', cls);
    g.appendChild(c);
  };

  // 外三环：最外一道细、中间一道做刻度带、内侧一道贴着符牌
  circle(R_OUT + 34, 'rune-line faint');
  circle(R_OUT + 22, 'rune-line');
  circle(R_OUT + 2, 'rune-line');

  // 密刻度：每 3° 一根，整 30° 加长（借④的密集圈）
  for (let deg = 0; deg < 360; deg += 3) {
    const long = deg % 30 === 0;
    const [x1, y1] = pt(R_OUT + (long ? 23 : 25), deg);
    const [x2, y2] = pt(R_OUT + 33, deg);
    const line = document.createElementNS(NS, 'line');
    line.setAttribute('x1', String(x1));
    line.setAttribute('y1', String(y1));
    line.setAttribute('x2', String(x2));
    line.setAttribute('y2', String(y2));
    line.setAttribute('class', `rune-tick${long ? ' long' : ''}`);
    g.appendChild(line);
  }

  // 六芒星：两个反向的等边三角形。半径 0.72×内圈（再大就顶到符牌），
  // 六个顶点各点一颗小圆 —— 借参考②「顶点挂徽章」的感觉，不用真画徽章。
  const hexR = Math.round(R_IN * 0.72);
  const vertices = [];
  for (const offset of [0, 60]) {
    const angles = [0, 120, 240].map((d) => -90 + d + offset);
    const pts = angles.map((a) => pt(hexR, a).join(','));
    const tri = document.createElementNS(NS, 'polygon');
    tri.setAttribute('points', pts.join(' '));
    tri.setAttribute('class', 'hex-line');
    g.appendChild(tri);
    vertices.push(...angles);
  }
  for (const a of vertices) {
    const [x, y] = pt(hexR, a);
    const dot = document.createElementNS(NS, 'circle');
    dot.setAttribute('cx', String(x));
    dot.setAttribute('cy', String(y));
    dot.setAttribute('r', '2.6');
    dot.setAttribute('class', 'hex-dot');
    g.appendChild(dot);
  }
  circle(R_IN - 2, 'rune-line faint');

  // 缓转的虚线环（CSS 转，纯装饰）
  const spin = document.createElementNS(NS, 'circle');
  spin.setAttribute('cx', String(CX));
  spin.setAttribute('cy', String(CY));
  spin.setAttribute('r', String(R_OUT + 44));
  spin.setAttribute('class', 'ring-spin');
  g.appendChild(spin);

  ringSectors.appendChild(g);
}

// —— 渲染器注册表（§13.1 的 `style`）——
// radial：八瓣环；magic：同几何换皮；rune：法阵（符牌环 + 六芒星 + 密刻度）。
// tree / constellation 还没实现 —— 留位，`style` 指过去会退回 radial 并记一条 warn。
// 换「根本不同的形状」时，往这里加一个 { draw, decor? }，中枢不用动。
const RENDERERS = {
  radial: { draw: drawSlots },
  magic: { draw: drawSlots, decor: drawMagicDecor },
  rune: { draw: drawSlotsRune, decor: drawRuneDecor },
  tree: null,
  constellation: null,
};

function buildSlots() {
  if (ringLevel === 1) {
    return PETALS.map((p) => {
      const items = mergedItems(p.id);
      return { label: p.label, enabled: items.length > 0, petal: p.id, count: items.length };
    });
  }
  // 二级：先放真实项，再补空位到「瓣数」—— 不然环会缺一大块，看着像坏了
  const items = mergedItems(ringPetal).map((i) => ({ label: i.label, enabled: true, item: i }));
  while (items.length < PETALS.length) items.push({ label: '', enabled: false });
  return items;
}

// 指标型菜单项（kind S，比如「群对话」）要把当前值贴在标签后面：
// 只看「群对话开关」这个名字，人分不出现在到底是开还是关（2026-11-13 他要的）。
// 值短（开/关）就接在标签后；值长（模型名）画成下面一行小字，不然 7 字截断会吃掉它。
function metricState(slot) {
  const mid = slot?.item?.metricId;
  const m = mid ? view.metrics.get(mid) : null;
  return m && m.value !== undefined && m.value !== null ? String(m.value) : '';
}
function labelWithState(slot) {
  const v = metricState(slot);
  if (!v) return slot.label;
  const combined = `${slot.label}·${v}`;
  return combined.length <= 7 ? combined : slot.label;
}
function subState(slot) {
  const v = metricState(slot);
  if (!v) return '';
  return `${slot.label}·${v}`.length <= 7 ? '' : v;
}

function drawSlots(slots) {  // 扇区数 = 当前这一级的项数（二级可能 9/10 项，不能固定 8）
  STEP = 360 / Math.max(slots.length, 1);
  START_DEG = -90 - STEP / 2;
  slots.forEach((slot, i) => {
    const a0 = START_DEG + i * STEP;
    const a1 = a0 + STEP;
    const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    path.setAttribute('d', sectorPath(a0, a1));
    path.setAttribute('class', `sector${slot.enabled ? '' : ' empty'}${i === hotIndex ? ' hot' : ''}`);
    path.dataset.index = String(i);
    ringSectors.appendChild(path);

    const mid = a0 + STEP / 2;
    const [tx, ty] = pt((R_IN + R_OUT) / 2, mid);
    if (!slot.label) return; // 空位只画底，不写字
    const text = document.createElementNS('http://www.w3.org/2000/svg', 'text');
    text.setAttribute('x', String(tx));
    text.setAttribute('y', String(ty + 4));
    if (!slot.enabled) text.setAttribute('class', 'dim');
    else if (slot.item?.danger) text.setAttribute('class', 'danger');
    const shown = labelWithState(slot);
    text.textContent = shown.length > 7 ? `${shown.slice(0, 7)}…` : shown;
    ringSectors.appendChild(text);

    if (ringLevel === 1 && slot.count) {
      const sub = document.createElementNS('http://www.w3.org/2000/svg', 'text');
      sub.setAttribute('x', String(tx));
      sub.setAttribute('y', String(ty + 20));
      sub.setAttribute('class', 'sub');
      sub.textContent = `${slot.count} 项`;
      ringSectors.appendChild(sub);
    }
    // 指标值太长（模型名）→ 第二行小字，别让 7 字截断把它吃掉
    const st = subState(slot);
    if (st) {
      const sub2 = document.createElementNS('http://www.w3.org/2000/svg', 'text');
      sub2.setAttribute('x', String(tx));
      sub2.setAttribute('y', String(ty + 20));
      sub2.setAttribute('class', 'sub');
      sub2.textContent = st.length > 18 ? `${st.slice(0, 18)}…` : st;
      ringSectors.appendChild(sub2);
    }
  });
}

// 魔法阵的装饰层：双环、刻度、缓转的虚线环、内圈符文点
// 纯视觉，不参与命中（pointer-events: none），扇区还是原来那些
function drawMagicDecor() {
  const NS = 'http://www.w3.org/2000/svg';
  const g = document.createElementNS(NS, 'g');
  g.setAttribute('class', 'decor');

  const circle = (r, cls) => {
    const c = document.createElementNS(NS, 'circle');
    c.setAttribute('cx', String(CX));
    c.setAttribute('cy', String(CY));
    c.setAttribute('r', String(r));
    c.setAttribute('class', cls);
    g.appendChild(c);
  };

  // 外双环
  circle(R_OUT + 16, 'ring-line');
  circle(R_OUT + 7, 'ring-line thin');
  // 内环
  circle(R_IN + 8, 'ring-line thin');

  // 刻度：每 5° 一根短线，长度随角度交替
  for (let deg = 0; deg < 360; deg += 5) {
    const long = deg % 30 === 0;
    const r1 = R_OUT + (long ? 3 : 1);
    const r2 = R_OUT + (long ? 14 : 7);
    const [x1, y1] = pt(r1, deg);
    const [x2, y2] = pt(r2, deg);
    const line = document.createElementNS(NS, 'line');
    line.setAttribute('x1', String(x1));
    line.setAttribute('y1', String(y1));
    line.setAttribute('x2', String(x2));
    line.setAttribute('y2', String(y2));
    line.setAttribute('class', `tick${long ? ' long' : ''}`);
    g.appendChild(line);
  }

  // 缓转的虚线环（CSS 里转，纯装饰）
  const spin = document.createElementNS(NS, 'circle');
  spin.setAttribute('cx', String(CX));
  spin.setAttribute('cy', String(CY));
  spin.setAttribute('r', String(R_OUT + 26));
  spin.setAttribute('class', 'ring-spin');
  g.appendChild(spin);

  // 内圈小点：给中心一点「阵眼」感
  for (let deg = 0; deg < 360; deg += 45) {
    const [x, y] = pt(R_IN + 8, deg);
    const dot = document.createElementNS(NS, 'circle');
    dot.setAttribute('cx', String(x));
    dot.setAttribute('cy', String(y));
    dot.setAttribute('r', '2.4');
    dot.setAttribute('class', 'rune-dot');
    g.appendChild(dot);
  }

  ringSectors.appendChild(g);
}

// 皮肤的「形状层」：仪表台加刻度圈，植物图谱加双线图框。// 纯视觉，不参与命中；换肤时 drawRing 会重画，所以不用管清理。
function drawThemeDecor() {
  const t = document.body.dataset.theme;
  if (t !== 'brass' && t !== 'botanical') return;
  const NS = 'http://www.w3.org/2000/svg';
  const g = document.createElementNS(NS, 'g');
  g.setAttribute('class', `decor theme-decor decor-${t}`);

  const circle = (r, cls) => {
    const c = document.createElementNS(NS, 'circle');
    c.setAttribute('cx', String(CX));
    c.setAttribute('cy', String(CY));
    c.setAttribute('r', String(r));
    c.setAttribute('class', cls);
    g.appendChild(c);
  };

  if (t === 'night') {
    // 星点：外圈一圈疏密不一的小星
    circle(R_OUT + 12, 'ring-line thin');
    const stars = 46;
    for (let i = 0; i < stars; i += 1) {
      const deg = (i * 360) / stars + (i % 5) * 1.7;
      const r = R_OUT + ((i % 4) === 0 ? 12 : 8);
      const [sx, sy] = pt(r, deg);
      const dot2 = document.createElementNS(NS, 'circle');
      dot2.setAttribute('cx', String(sx));
      dot2.setAttribute('cy', String(sy));
      dot2.setAttribute('r', (i % 3 === 0) ? '1.6' : '1');
      dot2.setAttribute('class', 'star-dot');
      g.appendChild(dot2);
    }
  } else if (t === 'bamboo') {
    // 竹节：外圈一段细线 + 每隔 30° 一道加粗的节
    circle(R_OUT + 9, 'ring-line thin');
    for (let deg = 0; deg < 360; deg += 30) {
      const [bx1, by1] = pt(R_OUT + 5, deg);
      const [bx2, by2] = pt(R_OUT + 13, deg);
      const knot = document.createElementNS(NS, 'line');
      knot.setAttribute('x1', String(bx1)); knot.setAttribute('y1', String(by1));
      knot.setAttribute('x2', String(bx2)); knot.setAttribute('y2', String(by2));
      knot.setAttribute('class', 'bamboo-knot');
      g.appendChild(knot);
    }
  } else if (t === 'ink') {
    circle(R_OUT + 9, 'ring-line thin');
    circle(R_IN - 9, 'ring-line thin');
  } else if (t === 'lacquer') {
    circle(R_OUT + 10, 'ring-line thin');
    circle(R_OUT + 14, 'ring-line thin');
  } else if (t === 'lamp') {
    circle(R_OUT + 9, 'ring-line thin');
  } else if (t === 'brass') {
    circle(R_OUT + 11, 'ring-line thin');
    for (let deg = 0; deg < 360; deg += 3) {
      const long = deg % 15 === 0;
      const [x1, y1] = pt(R_OUT + (long ? 2 : 5), deg);
      const [x2, y2] = pt(R_OUT + (long ? 10 : 8), deg);
      const line = document.createElementNS(NS, 'line');
      line.setAttribute('x1', String(x1));
      line.setAttribute('y1', String(y1));
      line.setAttribute('x2', String(x2));
      line.setAttribute('y2', String(y2));
      line.setAttribute('class', `tick${long ? ' long' : ''}`);
      g.appendChild(line);
    }
  } else {
    circle(R_OUT + 7, 'ring-line thin');
    circle(R_OUT + 11, 'ring-line thin');
    circle(R_IN - 7, 'ring-line thin');
  }

  ringSectors.appendChild(g);
}

function drawRing() {
  syncViewBox();
  refreshRingRadii();
  ringSectors.textContent = '';
  if (!ringOpen) { ringSvg.setAttribute('aria-hidden', 'true'); return; }
  ringSvg.setAttribute('aria-hidden', 'false');

  const slots = buildSlots();
  let renderer = RENDERERS[MENU_STYLE];
  if (!renderer) {
    if (!drawRing._warned) {
      console.warn(`[ring] style "${MENU_STYLE}" 还没有渲染器，先用 radial`);
      drawRing._warned = true;
    }
    renderer = RENDERERS.radial;
  }
  renderer.draw(slots);
  renderer.decor?.(slots);
  drawThemeDecor(slots);
  ringSlots = slots;   // 悬停时只用这份，不重建 DOM

  ringSvg.classList.toggle('magic', MENU_STYLE === 'magic');
  ringSvg.classList.toggle('rune', MENU_STYLE === 'rune');

  // 中心是她自己的头像，写什么字都压在上面。两级都不写（2026-11-13 他要求）。
  // 悬停看哪瓣靠扇区高亮，不靠中心文字。
  ringCenterText.textContent = '';
  ringCenterHint.textContent = '';
  ringCenterText.setAttribute('y', String(Math.round(CY - R_IN * 0.55)));
  ringCenterHint.setAttribute('y', String(Math.round(CY + R_IN * 0.55)));
}

// 悬停换瓣：只切 .hot 和中心那行字，不重建盘。
// 原来每次 hotIndex 变都 drawRing()（整盘 textContent='' 再重建一圈节点），
// 扇区的 fill 过渡还没走完就被新节点顶掉 —— 看着就是「跳」。
function paintHot(prev, next) {
  // 圆徽章是 <g class="sector medal">，扇形是 <path class="sector">：
  // 统一按 .sector 取，按下标切；法阵还会多画一层纹样，但都在同一个 g 里，跟着亮。
  const nodes = ringSectors.querySelectorAll('.sector');
  const set = (i, on) => {
    const n = nodes[i];
    if (n) n.classList.toggle('hot', on);
  };
  if (prev >= 0) set(prev, false);
  if (next >= 0) set(next, true);
  if (ringLevel === 1) {
    ringCenterText.textContent = next >= 0 && ringSlots[next] ? ringSlots[next].label : displayName();
  }
}

// 指标变化时重画盘：合并到下一帧，别让一串 metric 事件连着重画
let ringRedrawRaf = 0;
function scheduleRingRedraw() {
  if (ringRedrawRaf) return;
  ringRedrawRaf = requestAnimationFrame(() => {
    ringRedrawRaf = 0;
    if (ringOpen) drawRing();
  });
}

function openRing() {
  if (VIEW !== 'main') return;   // 面板窗不许把主窗切进 ring（会变成隐形吃点击层）
  if (cardOpen) closeCard();
  ringOpen = true;
  ringLevel = 1;
  ringPetal = null;
  hotIndex = -1;
  setMode('ring');
  drawRing();
  setInteractive(true); // 一打开就抓住鼠标，别一进来是穿透
}

function closeRing() {
  ringOpen = false;
  ringLevel = 1;
  ringPetal = null;
  hotIndex = -1;
  drawRing();
  if (mode === 'ring') setMode('collapsed');
  setInteractive(false);
}

