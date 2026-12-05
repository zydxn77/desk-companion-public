// 圆标贴边吸附几何单测（纯函数，不依赖 electron）
// 收纳态外观是小胶囊（CSS），几何仍以圆标中心为锚，本测只验几何，不验外观。
import assert from 'node:assert/strict';
import {
  EDGE_THRESHOLD, HALF_INSET, FULL_INSET, LIVE_SNAP_THRESHOLD, collapseRadius,
  dockSnapThreshold, liveSnapThreshold,
  nearestEdge, resolveDockSideOnDragEnd, dockCenter, windowBoundsForCenter, clampCenterForLayout, clampCenterToWorkArea, isOnDot, isOnPill, shouldExpand, shouldCollapse, leaveSince, dragStep, COLLAPSE_LEAVE_DELAY_MS,
} from '../shell/edge-dock.js';

let passed = 0;
const check = (name, fn) => {
  try { fn(); passed++; console.log(`  ok  ${name}`); }
  catch (e) { console.error(`  FAIL ${name}: ${e.message}`); process.exitCode = 1; }
};
const wa = { x: 1920, y: 0, width: 1920, height: 1040 };  // 副屏在右边
const L = { w: 700, h: 700, dot: [350, 350] };
const close = (a, b, eps = 1e-6) => Math.abs(a - b) < eps;

console.log('edge-dock 贴边几何');

check('四边：圆标中心贴近各边都能判出方向', () => {
  assert.equal(nearestEdge({ x: 1920 + 20, y: 500 }, wa), 'left');
  assert.equal(nearestEdge({ x: 1920 + 1900, y: 500 }, wa), 'right');
  assert.equal(nearestEdge({ x: 2700, y: 10 }, wa), 'top');
  assert.equal(nearestEdge({ x: 2700, y: 1030 }, wa), 'bottom');
});

check('离边太远不吸附', () => {
  assert.equal(nearestEdge({ x: 2700, y: 500 }, wa), null);
  assert.equal(nearestEdge({ x: 1920 + EDGE_THRESHOLD + 1, y: 500 }, wa), null);
});

check('缩放后阈值跟着放大：2.05× 视觉贴边不再差几像素判不吸附', () => {
  const s = 2.05;
  const t = dockSnapThreshold(s), live = liveSnapThreshold(s);
  assert.ok(t >= 32 * s + 16, `松手阈值应随图标半径放大，实际 ${t}`);
  assert.ok(live > LIVE_SNAP_THRESHOLD && live < t, '实时磁吸仍要比松手判定小');
  const visualTouch = { x: wa.x + 68, y: 500 };  // 放大后图标看着贴住左边时的圆心
  assert.equal(nearestEdge(visualTouch, wa), null, '老阈值确实判不出');
  assert.equal(nearestEdge(visualTouch, wa, t), 'left', '新阈值应判出左吸附');
  const full = dockCenter('left', wa, { x: 2000, y: 500 }, 'full', s);
  assert.equal(nearestEdge(full, wa, t), 'left', '放大后的滑出态圆心也要在阈值内');
});

check('松手判吸附：放大后的滑出态离边超阈值，点击也不脱钩', () => {
  const full3 = dockCenter('left', wa, { x: 2000, y: 500 }, 'full', 3);
  assert.equal(nearestEdge(full3, wa), null, '3× 滑出态圆心确实超出吸附阈值');
  assert.equal(resolveDockSideOnDragEnd({ center: full3, wa, currentSide: 'left' }), 'left', '已吸附就留在原边');
  assert.equal(resolveDockSideOnDragEnd({ center: full3, wa }), null, '本来没吸附才真不吸附');
  assert.equal(resolveDockSideOnDragEnd({ snappedSide: 'right', center: full3, wa, currentSide: 'left' }), 'right', '拖动中复核的边优先');
});

check('收纳态：圆心落在边缘线内侧一点点（小胶囊几乎整条可见）', () => {
  const l = dockCenter('left', wa, { x: 2000, y: 500 }, 'half');
  assert.ok(close(l.x, wa.x + HALF_INSET));
  assert.ok(close(l.y, 500));
  const r = dockCenter('right', wa, { x: 2000, y: 500 }, 'half');
  assert.ok(close(r.x, wa.x + wa.width - HALF_INSET));
  const t = dockCenter('top', wa, { x: 2700, y: 300 }, 'half');
  assert.ok(close(t.y, wa.y + HALF_INSET));
  const b = dockCenter('bottom', wa, { x: 2700, y: 300 }, 'half');
  assert.ok(close(b.y, wa.y + wa.height - HALF_INSET));
});

check('滑出态：圆心离边足够远，整枚圆可见', () => {
  const half = dockCenter('left', wa, { x: 2000, y: 500 }, 'half');
  const full = dockCenter('left', wa, { x: 2000, y: 500 }, 'full');
  assert.ok(full.x - half.x >= FULL_INSET - HALF_INSET - 1);
  assert.ok(full.x - wa.x >= 32 + 4, '离边 >= 圆标半径+4px，整枚圆贴着屏幕边');
});

check('缩放后滑出距离跟着放大', () => {
  const s3 = dockCenter('right', wa, { x: 2000, y: 500 }, 'full', 3);
  assert.ok(wa.x + wa.width - s3.x >= 32 * 3 + 4);
});

check('窗口 bounds 以圆标中心为锚', () => {
  const b = windowBoundsForCenter({ x: 2700, y: 520 }, L);
  assert.deepEqual(b, { x: 2350, y: 170, width: 700, height: 700 });
});

check('展开盘前把贴边圆心夹回安全区', () => {
  const c = clampCenterForLayout({ x: wa.x + 6, y: 1034 }, wa, 358);
  assert.ok(c.x >= wa.x + 358);
  assert.ok(c.y <= wa.y + wa.height - 358);
});

check('滑出态：光标在圆标上不算离开，移开就收回（跟手）', () => {
  const center = { x: L.dot[0], y: L.dot[1] };
  assert.equal(isOnDot({ x: 360, y: 350 }, center, 1), true);
  // 1× 半径 50：留出 30px 弹出位移后，鼠标真正移开（>50px）就判离开
  assert.equal(isOnDot({ x: 395, y: 350 }, center, 1), true, '45px 仍在半径内');
  assert.equal(isOnDot({ x: 410, y: 350 }, center, 1), false, '60px 已移开，应收回（老版 72 还会误判成在圆上）');
  assert.equal(isOnDot({ x: 470, y: 350 }, center, 1), false);
  assert.equal(isOnDot({ x: 450, y: 350 }, center, 3), true, '放大 3 倍后半径(114)跟着放大，100px 仍算在圆标上');
});

check('收回半径：比图标本身大一点、但远小于老版固定 72', () => {
  assert.equal(collapseRadius(1), 50);
  assert.ok(collapseRadius(0.5) >= 44, '小缩放有下限，不抖');
  assert.ok(collapseRadius(1) < 72, '1× 比老版 72 跟手');
  assert.ok(collapseRadius(2) > collapseRadius(1), '随缩放放大');
});

check('主屏（负坐标原点）也能正确吸附', () => {
  const wa2 = { x: -1920, y: 0, width: 1920, height: 1080 };
  assert.equal(nearestEdge({ x: -1910, y: 400 }, wa2), 'left');
  const r = dockCenter('right', wa2, { x: -1000, y: 400 }, 'half');
  assert.ok(close(r.x, wa2.x + wa2.width - HALF_INSET));
});

check('拖出屏幕外：圆标中心被夹回工作区内（留 HALF_INSET 余量）', () => {
  const c = clampCenterToWorkArea({ x: wa.x - 300, y: -80 }, wa, HALF_INSET);
  assert.ok(close(c.x, wa.x + HALF_INSET));
  assert.ok(close(c.y, wa.y + HALF_INSET));
  const c2 = clampCenterToWorkArea({ x: wa.x + wa.width + 500, y: wa.y + wa.height + 99 }, wa, HALF_INSET);
  assert.ok(close(c2.x, wa.x + wa.width - HALF_INSET));
  assert.ok(close(c2.y, wa.y + wa.height - HALF_INSET));
});

check('工作区内拖动不受影响；夹回后仍能判边吸附', () => {
  const inside = { x: 2500, y: 500 };
  assert.deepEqual(clampCenterToWorkArea(inside, wa, HALF_INSET), inside);
  const clamped = clampCenterToWorkArea({ x: wa.x - 10, y: 500 }, wa, HALF_INSET);
  assert.equal(nearestEdge(clamped, wa), 'left');   // 贴到余量处仍可吸附，不会卡死在屏外
});

check('胶囊热区：竖条只认窄条、横条只认扁条', () => {
  const c = { x: 350, y: 350 };
  // 贴左/右的竖胶囊 14×70（+12 容差）→ x 半宽 19、y 半高 47
  assert.equal(isOnPill({ x: 360, y: 350 }, c, 'left'), true);
  assert.equal(isOnPill({ x: 350, y: 390 }, c, 'left'), true);
  assert.equal(isOnPill({ x: 375, y: 350 }, c, 'left'), false, 'x 超出窄边不触发');
  assert.equal(isOnPill({ x: 350, y: 405 }, c, 'right'), false, 'y 超出长边不触发');
  // 贴上/下的横胶囊 70×14 → x 半宽 47、y 半高 19
  assert.equal(isOnPill({ x: 390, y: 350 }, c, 'top'), true);
  assert.equal(isOnPill({ x: 350, y: 360 }, c, 'bottom'), true);
  assert.equal(isOnPill({ x: 350, y: 375 }, c, 'top'), false, 'y 超出窄边不触发');
  assert.equal(isOnPill({ x: 250, y: 350 }, c, 'top'), false, 'x 超出长边不触发');
  assert.equal(isOnPill({ x: 350, y: 350 }, c, null), false);
});

check('胶囊热区随图标缩放放大', () => {
  const c = { x: 350, y: 350 };
  assert.equal(isOnPill({ x: 380, y: 350 }, c, 'left', 1), false, '1× 时 30px 超出窄边');
  assert.equal(isOnPill({ x: 380, y: 350 }, c, 'left', 3), true, '3× 时 30px 在窄边内');
});

check('迟滞带：滑出后鼠标停在原处仍算在圆标上，不会立刻弹回', () => {
  // 半态胶囊热区 <= (19,47)；滑出后圆心离边从 6→36(1×)/108(3×)。
  // 收回半径 = max(32*scale+18, 44) 仍大于「热区半宽 + 滑出位移」，故不会刚滑出就收回。
  for (const scale of [0.5, 1, 2, 3]) {
    const half = dockCenter('left', wa, { x: 2000, y: 500 }, 'half', scale);
    const full = dockCenter('left', wa, { x: 2000, y: 500 }, 'full', scale);
    const slide = full.x - half.x;
    const hw = 7 * scale + 12;          // 胶囊 x 半宽
    const stillOn = Math.hypot(hw, slide);  // 鼠标停在热区最外沿、滑出后距新圆心的距离
    assert.ok(stillOn <= collapseRadius(scale), `scale=${scale} 时 ${stillOn.toFixed(1)} 应落在收回半径 ${collapseRadius(scale).toFixed(1)} 内`);
  }
});

check('离开计时：光标离开记时刻，中途回来清零，持续离开保留原时刻', () => {
  assert.equal(leaveSince({ onDot: true, now: 1000, leftSince: null }), null, '在圆标上，不计时');
  assert.equal(leaveSince({ onDot: false, now: 1000, leftSince: null }), 1000, '首次离开 → 记此刻');
  assert.equal(leaveSince({ onDot: false, now: 1300, leftSince: 1000 }), 1000, '持续离开 → 保留首次时刻');
  assert.equal(leaveSince({ onDot: true, now: 1400, leftSince: 1000 }), null, '中途回来 → 清零取消');
});

check('收回时序：光标离开后停留两秒才收回（2026-12-02）', () => {
  assert.equal(COLLAPSE_LEAVE_DELAY_MS, 2000, '停留时间应是 2 秒');
  const base = { phase: 'full', now: 3000, holdUntil: 800 };
  assert.equal(shouldCollapse({ ...base, onDot: true, leftSince: null }), false, '还在圆标上，不收');
  assert.equal(shouldCollapse({ ...base, onDot: false, leftSince: 1600 }), false, '离开才 1400ms，不到两秒，不收');
  assert.equal(shouldCollapse({ ...base, onDot: false, leftSince: 1000 }), true, '离开满 2000ms，收回');
  assert.equal(shouldCollapse({ ...base, now: 900, onDot: false, leftSince: 100 }), false, '保护期内不收（盖住弹出动画）');
  assert.equal(shouldCollapse({ ...base, phase: 'half', onDot: false, leftSince: 1000 }), false, '不是滑出态不判');
  assert.equal(shouldCollapse({ ...base, onDot: false, leftSince: null }), false, '没记离开时刻不收');
});

check('弹出时序：收回后重新武装期内不反复弹出', () => {
  const base = { phase: 'half', now: 1000, onPill: true, inside: true };
  assert.equal(shouldExpand({ ...base, rearmUntil: 1200 }), false, '刚收回，光标还压着也不弹');
  assert.equal(shouldExpand({ ...base, rearmUntil: 900 }), true, '过了武装期，悬停就弹');
  assert.equal(shouldExpand({ ...base, rearmUntil: 900, inside: false }), false, '光标不在窗内不弹');
  assert.equal(shouldExpand({ ...base, rearmUntil: 900, onPill: false }), false, '没压在胶囊上不弹');
  assert.equal(shouldExpand({ ...base, rearmUntil: 900, phase: 'full' }), false, '已经是滑出态不重复弹');
});

// 2026-11-25 复核修：拖动一帧的几何。吸附只改显示，未吸附的中心（free）必须继续累加，
// 否则「吸到边上之后再往屏幕内侧拖」会被每帧重新吸回去，慢慢拖永远出不来。
check('拖拽：靠近边时显示吸附，但 free 保留真实位置', () => {
  const free = { x: 1920 + 60, y: 500 };
  const r = dragStep({ free, delta: { dx: -35, dy: 0 }, wa });
  assert.equal(r.side, 'left', '离左边 25px 应判成左吸附');
  assert.equal(r.center.x, 1920 + HALF_INSET, '显示位置吸到左边');
  assert.equal(r.free.x, 1920 + 25, 'free 保留 25px —— 吸附不吞位移');
});

check('拖拽：吸附后继续向内拖，超过阈值就脱离（不再粘住）', () => {
  // 从贴边（free 只离边 6px）开始，一帧 8px 向内慢慢拖
  let free = { x: 1920 + HALF_INSET, y: 500 };
  let side = 'left';
  for (let i = 0; i < 4; i++) {
    const r = dragStep({ free, delta: { dx: 8, dy: 0 }, wa });
    free = r.free; side = r.side;
  }
  assert.ok(free.x > 1920 + LIVE_SNAP_THRESHOLD, `free 应累计到阈值外：${free.x - 1920}`);
  assert.equal(side, null, '累计 32px 后应脱离吸附');
});

check('拖拽：贴边时 free 不会跑出工作区', () => {
  const r = dragStep({ free: { x: wa.x + 10, y: 500 }, delta: { dx: -200, dy: 0 }, wa });
  assert.equal(r.free.x, wa.x + HALF_INSET, '往左拖到底由 margin 夹住');
  assert.equal(r.side, 'left');
});

console.log(`edge-dock: ${passed}/23 通过`);
