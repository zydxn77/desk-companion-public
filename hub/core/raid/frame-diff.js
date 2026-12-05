// 帧差门控 —— 「画面没变就别问模型」（2026-12-05）
//
// 做什么：把截图缩到 64×36 网格，算 HSV 三通道加权变化分（0–255），
//         只有「突然大变」或「持续小变化攒够了」才放行，其余静默丢弃。
// 不做什么：不碰网络、不碰键鼠、不写文件；纯计算，零新依赖（复用 pixels.js 的 decodePng）。
//
// 算法口径参考 dsh-see-now（Apache-2.0）：HSV 加权差在 64×36 网格上算，
// 变化分 0–255；静止画面几乎零分。这里重写实现，不拷贝代码。
// 灵溪原有 raid 循环是「无脑每 5 秒截一次 + 问模型」；本模块只负责前置判定，
// 接线在调用方，默认不启用，不影响现有团本指挥。

import { decodePng } from './pixels.js';

/* —— 纯函数区（可单测，无状态）—— */

/** RGB(0–255) → HSV，返回 [h(0–360), s(0–1), v(0–1)]。 */
export function rgbToHsv(r, g, b) {
  const R = r / 255, G = g / 255, B = b / 255;
  const max = Math.max(R, G, B), min = Math.min(R, G, B), d = max - min;
  let h = 0;
  if (d) {
    if (max === R) h = ((G - B) / d) % 6;
    else if (max === G) h = (B - R) / d + 2;
    else h = (R - G) / d + 4;
    h *= 60;
    if (h < 0) h += 360;
  }
  return [h, max ? d / max : 0, max];
}

/**
 * 把 {width,height,channels,data} 降采样成 HSV 网格。
 * 每格最多取 4×4 个采样点求均色，兼顾速度与抗噪；返回 Float32Array [h,s,v]*n。
 */
export function gridOf(img, gw = 64, gh = 36) {
  const W = Math.max(1, Math.round(Number(img?.width) || 0));
  const H = Math.max(1, Math.round(Number(img?.height) || 0));
  const C = Math.max(1, Math.min(4, Math.round(Number(img?.channels) || 3)));
  const data = img?.data;
  if (!data || data.length < W * H * C) throw new Error('图像像素数据不完整');
  const out = new Float32Array(gw * gh * 3);
  for (let gy = 0; gy < gh; gy++) {
    const y0 = Math.floor(gy * H / gh), y1 = Math.max(y0 + 1, Math.floor((gy + 1) * H / gh));
    for (let gx = 0; gx < gw; gx++) {
      const x0 = Math.floor(gx * W / gw), x1 = Math.max(x0 + 1, Math.floor((gx + 1) * W / gw));
      const sx = Math.max(1, Math.floor((x1 - x0) / 4));
      const sy = Math.max(1, Math.floor((y1 - y0) / 4));
      let sr = 0, sg = 0, sb = 0, n = 0;
      for (let y = y0; y < y1; y += sy) {
        for (let x = x0; x < x1; x += sx) {
          const p = (y * W + x) * C;
          sr += data[p];
          sg += C >= 3 ? data[p + 1] : data[p];
          sb += C >= 3 ? data[p + 2] : data[p];
          n++;
        }
      }
      const [h, s, v] = rgbToHsv(sr / n, sg / n, sb / n);
      const i = (gy * gw + gx) * 3;
      out[i] = h; out[i + 1] = s; out[i + 2] = v;
    }
  }
  return { w: gw, h: gh, srcW: W, srcH: H, data: out };
}

/** 两帧网格的变化分。色相走环形距离，避免红↔紫被当成 300° 巨变。 */
export function scoreOf(prev, curr, { weights, cellThreshold } = {}) {
  const w = weights ?? { h: 0.3, s: 0.2, v: 0.5 };
  const ct = Number.isFinite(Number(cellThreshold)) ? Math.max(0, Math.min(1, Number(cellThreshold))) : 0.12;
  const n = Math.min(prev?.data?.length ?? 0, curr?.data?.length ?? 0) / 3;
  if (!n || !Number.isInteger(n)) return { score: 0, avg: 0, ratio: 0, cells: 0 };
  let sum = 0, changed = 0;
  for (let i = 0; i < n; i++) {
    const p = i * 3;
    let dh = Math.abs(prev.data[p] - curr.data[p]);
    if (dh > 180) dh = 360 - dh;
    dh /= 180;
    const ds = Math.abs(prev.data[p + 1] - curr.data[p + 1]);
    const dv = Math.abs(prev.data[p + 2] - curr.data[p + 2]);
    const d = dh * w.h + ds * w.s + dv * w.v;
    sum += d;
    if (d >= ct) changed++;
  }
  const avg = sum / n;
  const ratio = changed / n;
  // 纯加权平均：ratio 只作观测，不进分数（二值化会把色相小差异放大成整屏巨变）
  const score = Math.round(255 * avg);
  return { score, avg: +avg.toFixed(4), ratio: +ratio.toFixed(4), cells: n };
}

/* —— 带状态的门控 —— */

/**
 * makeFrameGate({...}) → { evaluate(input, atMs), reset(), state() }
 * input 可以是 PNG Buffer 或已解码的 {width,height,channels,data}。
 * atMs 可注入便于单测；不给就用 now()。
 */
export function makeFrameGate(opts = {}) {
  const {
    gridW = 64, gridH = 36,
    decode = decodePng,
    suddenThreshold = 40,
    minDiff = 6,
    accumulateThreshold = 120,
    cooldownMs = 8000,
    decayPerTick = 0,
    cellThreshold = 0.12,
    weights = { h: 0.3, s: 0.2, v: 0.5 },
    now = () => Date.now(),
  } = opts;
  let baseline = null;
  let accumulated = 0;
  let lastTrigger = -Infinity;

  function toGrid(input) {
    if (Buffer.isBuffer(input) || input instanceof Uint8Array) return gridOf(decode(input), gridW, gridH);
    return gridOf(input, gridW, gridH);
  }

  function evaluate(input, atMs) {
    const t = Number.isFinite(Number(atMs)) ? Number(atMs) : now();
    const curr = toGrid(input);
    if (!baseline || baseline.srcW !== curr.srcW || baseline.srcH !== curr.srcH) {
      const mode = !baseline ? 'first' : 'reset';
      baseline = curr;
      accumulated = 0;
      return { score: 0, pass: false, mode, avg: 0, ratio: 0, cells: curr.w * curr.h, accumulated: 0 };
    }
    const { score, avg, ratio, cells } = scoreOf(baseline, curr, { weights, cellThreshold });
    baseline = curr;

    // 冷却期内不放行，但仍更新基线（否则冷却结束后拿老帧比会虚高）
    if (t - lastTrigger < cooldownMs) {
      accumulated = Math.max(0, accumulated - decayPerTick);
      return { score, pass: false, mode: 'cooldown', avg, ratio, cells, accumulated: Math.round(accumulated) };
    }
    if (score >= suddenThreshold) {
      accumulated = 0;
      lastTrigger = t;
      return { score, pass: true, mode: 'sudden', avg, ratio, cells, accumulated: 0 };
    }
    if (score >= minDiff) {
      accumulated += score;
      if (accumulated >= accumulateThreshold) {
        accumulated = 0;
        lastTrigger = t;
        return { score, pass: true, mode: 'accumulate', avg, ratio, cells, accumulated: 0 };
      }
      return { score, pass: false, mode: 'gather', avg, ratio, cells, accumulated: Math.round(accumulated) };
    }
    accumulated = Math.max(0, accumulated - decayPerTick);
    return { score, pass: false, mode: 'still', avg, ratio, cells, accumulated: Math.round(accumulated) };
  }

  function reset() {
    baseline = null;
    accumulated = 0;
    lastTrigger = -Infinity;
  }

  function state() {
    return { hasBaseline: !!baseline, accumulated: Math.round(accumulated), lastTrigger };
  }

  return Object.freeze({ evaluate, reset, state });
}

export default makeFrameGate;
