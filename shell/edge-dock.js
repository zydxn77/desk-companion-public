// 圆标贴边吸附几何（纯函数，无 electron 依赖，便于单测）
//
// 背景：圆标在 700×700 透明窗的正中心 (350,350)，不是窗口边缘。
// 旧的 X22「按窗口边缘贴边 + 裁成 12px 细条」有两个硬伤：
//   ① 靠 win.on('moved') 触发，但拖动是 setPosition 改的，Windows 上基本不触发 moved；
//   ② 按窗口边判定，圆标停在离边 350px 处；裁成 12px 又把圆标整个裁没 —— 看起来「没生效」。
//
// 新规则：拖动结束时按**圆标中心**判四边；几何只负责把圆标中心放到边缘线上。
// 收纳态露出的形状由渲染层 CSS 决定 —— 现在是一枚小胶囊（竖边 14×70 / 横边 70×14），
// 不再是半圆；几何与命中都以窗口中心为锚，所以换外观不需要动这个文件。

export const EDGE_THRESHOLD = 64;   // 1× 松手吸附阈值（圆标半径 32 + 一圈余量）
export const LIVE_SNAP_THRESHOLD = 28;  // 1× 拖动**过程中**的磁吸预览阈值（比松手阈值小，才不误吸）
export const HALF_INSET = 6;        // 收纳态圆心略微进屏 6px（配 14px 宽的竖胶囊，几乎整条可见）
export const FULL_INSET = 36;       // 1× 滑出态圆心离边距离（圆标半径 32 + 4px 余量，整枚圆贴着屏幕边）
export const DOCK_SIDES = ['left', 'right', 'top', 'bottom'];

// 2026-12-01：阈值必须跟着圆标缩放走。原来写死 64/28，图标放大到 2.05× 后，
// 视觉贴边时圆心离边约 68px、滑出态约 74px —— 都超过阈值，于是「看着贴着边却不吸附」。
// 用可见半径（1× 是 32px）按缩放放大，并保证不小于老阈值（小缩放行为不变）。
export function dockSnapThreshold(scale = 1) {
  const s = Number.isFinite(scale) && scale > 0 ? scale : 1;
  return Math.max(EDGE_THRESHOLD, 32 * s + 16);
}
export function liveSnapThreshold(scale = 1) {
  const s = Number.isFinite(scale) && scale > 0 ? scale : 1;
  return Math.max(LIVE_SNAP_THRESHOLD, 12 * s + 8);
}

const clamp = (v, lo, hi) => (hi < lo ? lo : Math.min(Math.max(v, lo), hi));

/** 圆标中心离哪条工作区边缘最近；都不够近返回 null */
export function nearestEdge(center, wa, threshold = EDGE_THRESHOLD) {
  if (!center || !wa) return null;
  const { x, y } = center;
  const cand = [
    { side: 'left', d: x - wa.x },
    { side: 'right', d: wa.x + wa.width - x },
    { side: 'top', d: y - wa.y },
    { side: 'bottom', d: wa.y + wa.height - y },
  ];
  cand.sort((a, b) => a.d - b.d);
  return cand[0].d >= 0 && cand[0].d <= threshold ? cand[0].side : null;
}

/** 松手判吸附：拖动中复核出的边 > 当前圆心判边 > 已吸附的边。
 *
 *  2026-11-25：图标放大到 3× 时，滑出态圆心离边 108px，已经超过 EDGE_THRESHOLD(64)。
 *  此时哪怕是一次普通点击（渲染端误发 drag-end），旧逻辑也会判「没贴边」直接 undock，
 *  圆标从此停在整圆、再也不会缩回细长条。已经吸附的情况下没判出新边就留在原边。 */
export function resolveDockSideOnDragEnd({ snappedSide = null, center, wa, currentSide = null, threshold = EDGE_THRESHOLD } = {}) {
  return snappedSide ?? nearestEdge(center, wa, threshold) ?? currentSide ?? null;
}

/** 吸附/滑出后圆标的屏幕中心。phase: 'half'（收纳成小胶囊）| 'full'（滑出整圆） */
export function dockCenter(side, wa, current, phase = 'half', scale = 1) {
  const inset = phase === 'full' ? Math.max(FULL_INSET * scale, 32 * scale + 4) : HALF_INSET;
  const cx = clamp(current.x, wa.x, wa.x + wa.width);
  const cy = clamp(current.y, wa.y, wa.y + wa.height);
  switch (side) {
    case 'left':   return { x: wa.x + inset, y: cy };
    case 'right':  return { x: wa.x + wa.width - inset, y: cy };
    case 'top':    return { x: cx, y: wa.y + inset };
    case 'bottom': return { x: cx, y: wa.y + wa.height - inset };
    default:       return { x: cx, y: cy };
  }
}

/** 拖动时把圆标中心夹在工作区内，保证图标不会被拖到屏幕外找不回来。
 *  margin 是中心离工作区边缘至少留的距离：普通态按放大后的圆标半径 + 余量，
 *  才能让整枚圆可见；传 0 则只允许中心贴边。 */
export function clampCenterToWorkArea(center, wa, margin = 0) {
  if (!center || !wa) return center;
  const loX = wa.x + margin;
  const loY = wa.y + margin;
  const hiX = wa.x + wa.width - margin;
  const hiY = wa.y + wa.height - margin;
  return {
    x: clamp(center.x, Math.min(loX, hiX), Math.max(loX, hiX)),
    y: clamp(center.y, Math.min(loY, hiY), Math.max(loY, hiY)),
  };
}

/** 圆标中心 → 窗口 bounds（以圆标中心为锚，窗口围着它长大） */
export function windowBoundsForCenter(center, layout) {
  return {
    x: Math.round(center.x - layout.dot[0]),
    y: Math.round(center.y - layout.dot[1]),
    width: layout.w,
    height: layout.h,
  };
}

/** 展开径向盘前，把圆标中心夹回「盘不会被切」的安全区 */
export function clampCenterForLayout(center, wa, radius = 358) {
  return {
    x: clamp(center.x, wa.x + radius, wa.x + wa.width - radius),
    y: clamp(center.y, wa.y + radius, wa.y + wa.height - radius),
  };
}

/** 收回判定半径：圆标可见半径（32×scale）+ 一圈小余量。
 *  滑出时圆心离边从 HALF_INSET(6) 移到 FULL_INSET(36)，鼠标停在原地（还指着胶囊）时
 *  距新圆心约 30px，所以半径至少要盖住这段位移才不会刚弹出就缩回。
 *  余量取 18px：1× 时半径 50（>30 位移、<72 老值），既留迟滞又让「移开就收回」跟手；
 *  下限 44 保证小缩放（0.5×）时胶囊热区仍被覆盖，不抖。 */
export function collapseRadius(scale = 1) {
  return Math.max(32 * scale + 18, 44);
}

/** 光标（窗口内相对坐标）是否还停在圆标上 —— 用于滑出态「离开收回」。
 *  半径只比图标本身大一点：鼠标一移开圆标就收回，不再像老版 72px 那样要挪很远。 */
export function isOnDot(point, center, scale = 1) {
  if (!point || !center) return false;
  return Math.hypot(point.x - center.x, point.y - center.y) <= collapseRadius(scale);
}

/** 拖动一帧的几何（2026-11-25 复核修）。
 *
 *  要点：**未吸附的中心（free）自己累加，吸附只改这一帧的显示位置**。
 *  旧写法每帧拿「窗口当前位置（可能已吸附）+ 本帧位移」重算：吸附后圆心离边
 *  HALF_INSET=6px，下一帧 3px 位移仍 <= 28px → 又吸回 6px，慢慢往屏幕内侧拖永远出不来。
 *  现在 free 一直跟着手指走，攒够 28px 就自动脱离，位移一点不丢。
 *
 *  @param {object} o
 *  @param {object} o.free      上一次的未吸附中心（首帧传圆标当前中心）
 *  @param {object} o.delta     本帧位移 {dx, dy}
 *  @param {object} o.wa        工作区 {x, y, width, height}
 *  @param {number} [o.margin]  中心离边的活动余量，默认 HALF_INSET
 *  @param {number} [o.threshold] 磁吸阈值，默认 LIVE_SNAP_THRESHOLD
 *  @param {number} [o.scale]   图标缩放（dedock 时算胶囊长度）
 *  @returns {{free: object, side: (string|null), center: object}} free 要存着给下一帧
 */
export function dragStep({ free, delta, wa, margin = HALF_INSET, threshold = LIVE_SNAP_THRESHOLD, scale = 1 } = {}) {
  const base = free ?? { x: 0, y: 0 };
  const moved = clampCenterToWorkArea(
    { x: base.x + (Number(delta?.dx) || 0), y: base.y + (Number(delta?.dy) || 0) },
    wa,
    margin,
  );
  // 判边用未被吸附吞掉的 free：这样「吸附 → 继续往里拖」能正常脱离
  const side = nearestEdge(moved, wa, threshold);
  const center = side ? dockCenter(side, wa, moved, 'half', scale) : moved;
  return { free: moved, side, center };
}

// 胶囊热区（窗口内相对坐标）：竖边 14×70、横边 70×14，与渲染端 app.js 的 onDotAt 同一套几何。
// 用圆半径判会把胶囊两个尖角算进去、易误触；这里按矩形 + 容差，只在真正碰到细条时才滑出。
const PILL_SHORT = 7;
const PILL_LONG = 35;
const PILL_PAD = 12;

/** 光标是否移到贴边胶囊上 —— 用于「悬停滑出」。side 决定横竖，scale 随图标缩放。 */
export function isOnPill(point, center, side, scale = 1) {
  if (!point || !center || !side) return false;
  const vertical = side === 'left' || side === 'right';
  const dx = Math.abs(point.x - center.x);
  const dy = Math.abs(point.y - center.y);
  const hw = (vertical ? PILL_SHORT : PILL_LONG) * scale + PILL_PAD;
  const hh = (vertical ? PILL_LONG : PILL_SHORT) * scale + PILL_PAD;
  return dx <= hw && dy <= hh;
}

// —— 弹出/收回的时序决策（纯函数，主进程只接线，便于单测手感）——
// holdUntil：弹出后的保护期，只为盖住动画，过了才开始判「光标离开」；
// rearmUntil：收回后的重新武装期，防止光标还停在胶囊边上时反复弹进弹出；
// leaveDelayMs：光标离开圆标后停留多久才收回（2026-12-02：用户要「弹出后多停一会儿」，
// 从 1 秒放宽到 2 秒，免得鼠标稍微移开就缩回去）。

export const COLLAPSE_LEAVE_DELAY_MS = 2000;

/** 光标离开计时：在圆标上 → 清零取消；首次离开 → 记下时刻；持续离开 → 保留原时刻。
 *  纯函数：主进程把返回值存回 dockLeftSince。 */
export function leaveSince({ onDot = false, now = 0, leftSince = null } = {}) {
  if (onDot) return null;       // 光标还在 / 中途回来了 → 取消计时
  return leftSince ?? now;      // 首次离开记时刻，持续离开保留
}

/** 滑出态是否该收回：过了保护期、光标已离开、且离开满 leaveDelayMs 才收回。 */
export function shouldCollapse({ phase, now = 0, holdUntil = 0, onDot = false, leftSince = null, leaveDelayMs = COLLAPSE_LEAVE_DELAY_MS } = {}) {
  return phase === 'full'
    && now > holdUntil
    && !onDot
    && leftSince !== null
    && (now - leftSince) >= leaveDelayMs;
}

/** 收纳态是否该弹出：光标在窗内、过了重新武装期、且压在胶囊热区上。 */
export function shouldExpand({ phase, now = 0, rearmUntil = 0, onPill = false, inside = false } = {}) {
  return phase === 'half' && inside && now > rearmUntil && onPill;
}
