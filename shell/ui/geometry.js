// 统一几何算法（2026-11-28 · 面板/选区「一套机制」的第一块）
//
// 为什么要有这一层：以前面板手柄、选区框、窗口缩放各写一套 x/y/w/h 的加减，
// 结果手柄只认 e/s/se、往上往左拉会带着面板跑、选区画完不能再修边。
// 现在所有「拖边/拖角改矩形」都走 resizeRect()：8 个方向同一套锚点规则，
// 同一套最小尺寸和工作区钳制。主进程和渲染进程共用这一个文件。
//
// 独立性：不依赖 DOM / Electron，挂 globalThis.LingxiGeometry，Node 里可直接测。

(function (root) {
  'use strict';

  const DIRS = ['n', 's', 'e', 'w', 'nw', 'ne', 'sw', 'se'];

  function clamp(v, min, max) {
    const lo = Number.isFinite(min) ? min : -Infinity;
    const hi = Number.isFinite(max) ? Math.max(min, max) : Infinity;
    return Math.min(Math.max(Number(v) || 0, lo), hi);
  }

  function normalizeDir(dir) {
    const d = String(dir ?? '').toLowerCase().replace(/[^nsew]/g, '');
    if (!d) return '';
    // 去重并保持 n/s/e/w 顺序：'en' 和 'ne' 都当 'ne'
    return ['n', 's', 'e', 'w'].filter((c) => d.includes(c)).join('');
  }

  /**
   * resizeRect —— 拖边改矩形，锚点是对边/对角，不是永远的左上角。
   * @param {{x:number,y:number,w:number,h:number}} rect 当前矩形（左上 + 宽高）
   * @param {string} dir n/s/e/w/nw/ne/sw/se
   * @param {number} dx 相对上一次指针位置的横向位移
   * @param {number} dy 相对上一次指针位置的纵向位移
   * @param {{minW?:number,minH?:number,bounds?:{x:number,y:number,width:number,height:number}}} opts
   * @returns {{x:number,y:number,w:number,h:number}} 新矩形（整数像素）
   */
  function resizeRect(rect, dir, dx, dy, opts = {}) {
    const d = normalizeDir(dir);
    if (!rect || !d) return rect ? { ...rect } : rect;
    const minW = Math.max(1, Number(opts.minW) || 1);
    const minH = Math.max(1, Number(opts.minH) || 1);
    const b = opts.bounds;
    const bounds = b && Number.isFinite(b.x) && Number.isFinite(b.y)
      && Number.isFinite(b.width) && Number.isFinite(b.height)
      ? { left: b.x, top: b.y, right: b.x + b.width, bottom: b.y + b.height }
      : null;

    let left = Number(rect.x) || 0;
    let top = Number(rect.y) || 0;
    let right = left + (Number(rect.w) || 0);
    let bottom = top + (Number(rect.h) || 0);
    const mx = Number(dx) || 0;
    const my = Number(dy) || 0;

    // 拖西/北边：动的是 left/top，对边 right/bottom 钉住 —— 这就是「锚点」。
    if (d.includes('w')) left += mx;
    if (d.includes('e')) right += mx;
    if (d.includes('n')) top += my;
    if (d.includes('s')) bottom += my;

    if (d.includes('w')) left = clamp(left, bounds?.left ?? -Infinity, right - minW);
    if (d.includes('e')) right = clamp(right, left + minW, bounds?.right ?? Infinity);
    if (d.includes('n')) top = clamp(top, bounds?.top ?? -Infinity, bottom - minH);
    if (d.includes('s')) bottom = clamp(bottom, top + minH, bounds?.bottom ?? Infinity);

    return {
      x: Math.round(left),
      y: Math.round(top),
      w: Math.round(right - left),
      h: Math.round(bottom - top),
    };
  }

  /** 由两个对角点生成规范矩形（lasso 画框用） */
  function rectFromPoints(x1, y1, x2, y2, minW = 1, minH = 1) {
    const x = Math.min(x1, x2);
    const y = Math.min(y1, y2);
    let w = Math.abs(x2 - x1);
    let h = Math.abs(y2 - y1);
    if (w < minW) w = minW;
    if (h < minH) h = minH;
    return { x: Math.round(x), y: Math.round(y), w: Math.round(w), h: Math.round(h) };
  }

  /** 把矩形限制在工作区内（窗口创建/恢复位置用） */
  function clampRect(rect, bounds, minW = 1, minH = 1) {
    if (!bounds) return { ...rect };
    const w = clamp(rect.w, minW, bounds.width);
    const h = clamp(rect.h, minH, bounds.height);
    return {
      x: Math.round(clamp(rect.x, bounds.x, bounds.x + bounds.width - w)),
      y: Math.round(clamp(rect.y, bounds.y, bounds.y + bounds.height - h)),
      w: Math.round(w),
      h: Math.round(h),
    };
  }

  const api = { DIRS, clamp, normalizeDir, resizeRect, rectFromPoints, clampRect };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root.LingxiGeometry = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
