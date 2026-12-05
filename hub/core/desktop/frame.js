// X15：坐标与截图的换算（复刻 orb 的 0–1000 比例坐标）
//
// 模型看图给 [x, y]（0–1000），换算成屏幕像素；换算依赖「上一张截图」的尺寸。
// 这样缩放/DPI/窗口大小变化都不影响模型的心算。

import { readFile } from 'node:fs/promises';

// PNG 头里读宽高（IHDR 在固定偏移）
export async function pngSize(file) {
  try {
    const b = await readFile(file);
    if (b.length >= 24 && b.toString('ascii', 1, 4) === 'PNG') {
      return { w: b.readUInt32BE(16), h: b.readUInt32BE(20) };
    }
  } catch { /* 读不到就算了 */ }
  return null;
}

// "1983x1050" -> {w,h}
export function parseSize(text) {
  const m = /^(\d+)x(\d+)$/.exec(String(text ?? ''));
  return m ? { w: Number(m[1]), h: Number(m[2]) } : null;
}

// 0–1000 → 像素；夹在画面内
export function toPixels(x, y, frame) {
  if (!frame?.w || !frame?.h) return null;
  const fx = Math.max(0, Math.min(1000, Number(x)));
  const fy = Math.max(0, Math.min(1000, Number(y)));
  if (!Number.isFinite(fx) || !Number.isFinite(fy)) return null;
  // 截图的原点（虚拟屏 left/top）不能丢：窗口不在 (0,0) 时，不加原点必然点偏
  return {
    x: Math.round(Number(frame.left ?? 0) + (fx / 1000) * frame.w),
    y: Math.round(Number(frame.top ?? 0) + (fy / 1000) * frame.h),
  };
}
