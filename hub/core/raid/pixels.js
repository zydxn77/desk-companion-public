// 截图像素工具 —— DBM 式「取色 / 模板比对」的底座（2026-11-25）
//
// 做什么：用 Node 内置 zlib 解 PNG（8bit，RGB/RGBA），提供
//         区域取色命中率 + 灰度签名归一化相关的模板比对（粗到细两级）。
// 不做什么：不碰网络、不碰键鼠、不写文件；纯计算。
// 为什么自己写：项目零图像库依赖，装 sharp/canvas 太重；算法从 I:/摇曳游戏窗口.pyw
//              已验证的纯 Python 版移植过来（实测全屏模板 0.3s 左右）。
//
// 只在「某条机制真的配了 color / image」时才解码，普通 OCR 关键词路径完全不碰这里。

import { inflateSync } from 'node:zlib';

const PAETH = (a, b, c) => {
  const p = a + b - c;
  const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
  return pa <= pb && pa <= pc ? a : (pb <= pc ? b : c);
};

/** 解 8bit PNG（colorType 0 灰 / 2 RGB / 6 RGBA，非隔行）。返回 {width,height,channels,data}。 */
export function decodePng(buf) {
  const b = Buffer.isBuffer(buf) ? buf : Buffer.from(buf ?? []);
  if (b.length < 33 || b.readUInt32BE(0) !== 0x89504e47) throw new Error('不是 PNG 文件');
  let pos = 8, w = 0, h = 0, depth = 0, type = 0, interlace = 0;
  const idat = [];
  while (pos + 8 <= b.length) {
    const len = b.readUInt32BE(pos);
    const tag = b.toString('ascii', pos + 4, pos + 8);
    if (pos + 12 + len > b.length) throw new Error('PNG 数据截断');
    const data = b.subarray(pos + 8, pos + 8 + len);
    if (tag === 'IHDR') {
      w = data.readUInt32BE(0); h = data.readUInt32BE(4);
      depth = data[8]; type = data[9]; interlace = data[12];
    } else if (tag === 'IDAT') idat.push(data);
    else if (tag === 'IEND') break;
    pos += 12 + len;
  }
  if (!w || !h) throw new Error('PNG 缺 IHDR');
  if (depth !== 8) throw new Error(`只支持 8bit PNG（收到 ${depth}bit）`);
  if (interlace) throw new Error('不支持隔行 PNG');
  const channels = type === 6 ? 4 : type === 2 ? 3 : type === 0 ? 1 : 0;
  if (!channels) throw new Error(`不支持 PNG colorType ${type}`);

  const raw = inflateSync(Buffer.concat(idat));
  const stride = w * channels;
  if (raw.length < (stride + 1) * h) throw new Error('PNG 像素数据不完整');
  const out = Buffer.allocUnsafe(stride * h);
  let rp = 0;
  for (let y = 0; y < h; y++) {
    const filter = raw[rp++];
    const row = y * stride, prev = row - stride;
    for (let i = 0; i < stride; i++) {
      const x = raw[rp++];
      const a = i >= channels ? out[row + i - channels] : 0;
      const up = y > 0 ? out[prev + i] : 0;
      const ul = y > 0 && i >= channels ? out[prev + i - channels] : 0;
      let v;
      switch (filter) {
        case 0: v = x; break;
        case 1: v = x + a; break;
        case 2: v = x + up; break;
        case 3: v = x + ((a + up) >> 1); break;
        case 4: v = x + PAETH(a, up, ul); break;
        default: throw new Error(`未知 PNG filter ${filter}`);
      }
      out[row + i] = v & 0xff;
    }
  }
  return { width: w, height: h, channels, data: out };
}

const clampInt = (n, lo, hi) => Math.max(lo, Math.min(hi, Math.round(Number(n) || 0)));

/** 取区域里接近目标色的像素比例。spec={x,y,w,h,rgb:[r,g,b],tol,ratio}。 */
export function sampleColor(img, spec = {}) {
  const { width: W, height: H, channels: C, data } = img;
  const x = clampInt(spec.x ?? 0, 0, W - 1);
  const y = clampInt(spec.y ?? 0, 0, H - 1);
  const rw = clampInt(spec.w ?? 1, 1, W - x);
  const rh = clampInt(spec.h ?? 1, 1, H - y);
  const rgb = Array.isArray(spec.rgb) ? spec.rgb : [255, 0, 0];
  const tol = clampInt(spec.tol ?? 40, 0, 255);
  const need = Math.max(0, Math.min(1, Number(spec.ratio ?? 0.5) || 0.5));
  let hitCount = 0, total = 0, sr = 0, sg = 0, sb = 0;
  for (let yy = y; yy < y + rh; yy++) {
    for (let xx = x; xx < x + rw; xx++) {
      const p = (yy * W + xx) * C;
      const r = data[p], g = C >= 3 ? data[p + 1] : data[p], bl = C >= 3 ? data[p + 2] : data[p];
      sr += r; sg += g; sb += bl;
      if (Math.abs(r - rgb[0]) <= tol && Math.abs(g - rgb[1]) <= tol && Math.abs(bl - rgb[2]) <= tol) hitCount++;
      total++;
    }
  }
  const ratio = total ? hitCount / total : 0;
  return {
    hit: ratio >= need,
    ratio: Math.round(ratio * 1000) / 1000,
    need,
    avg: total ? [Math.round(sr / total), Math.round(sg / total), Math.round(sb / total)] : [0, 0, 0],
    region: [x, y, rw, rh],
  };
}

/** 灰度（亮度加权），用于模板比对。 */
function grayOf(img) {
  const { width: W, height: H, channels: C, data } = img;
  const g = new Uint8Array(W * H);
  for (let i = 0, p = 0; i < g.length; i++, p += C) {
    g[i] = C === 1 ? data[p] : (data[p] * 77 + data[p + 1] * 150 + data[p + 2] * 29) >> 8;
  }
  return { w: W, h: H, data: g };
}

function resizeGray(g, nw, nh) {
  const out = new Uint8Array(nw * nh);
  for (let y = 0; y < nh; y++) {
    const sy = Math.min(g.h - 1, Math.floor(y * g.h / nh));
    for (let x = 0; x < nw; x++) {
      const sx = Math.min(g.w - 1, Math.floor(x * g.w / nw));
      out[y * nw + x] = g.data[sy * g.w + sx];
    }
  }
  return { w: nw, h: nh, data: out };
}

/** 均匀抽样 + 去均值，得到比对签名（与摇曳脚本同算法）。 */
function signature(g, limit = 48) {
  const step = Math.max(1, Math.floor(Math.sqrt((g.w * g.h) / limit)));
  const pts = [];
  for (let y = 0; y < g.h; y += step) for (let x = 0; x < g.w; x += step) pts.push([x, y, g.data[y * g.w + x]]);
  if (pts.length > limit) {
    const keep = [];
    for (let i = 0; i < limit; i++) keep.push(pts[Math.floor(i * pts.length / limit)]);
    pts.length = 0; pts.push(...keep);
  }
  const vals = pts.map((p) => p[2]);
  const mean = vals.reduce((a, b) => a + b, 0) / (vals.length || 1);
  let normSq = 0;
  const centered = pts.map(([x, y, v]) => { const c = v - mean; normSq += c * c; return [x, y, c]; });
  return { pts: centered, norm: Math.sqrt(normSq), tsum: centered.reduce((a, p) => a + p[2], 0) };
}

/** 在特定偏移处算归一化相关系数（0..1）。 */
function scoreAt(g, ox, oy, sig) {
  const tw = 0; // 占位，实际范围已在 sig.pts 里
  void tw;
  let ssum = 0, s2 = 0, total = 0;
  const pts = sig.pts;
  for (let i = 0; i < pts.length; i++) {
    const x = ox + pts[i][0], y = oy + pts[i][1];
    if (x < 0 || y < 0 || x >= g.w || y >= g.h) return 0;
    const v = g.data[y * g.w + x];
    ssum += v; s2 += v * v; total += v * pts[i][2];
  }
  const n = pts.length || 1;
  const mean = ssum / n;
  const snormSq = s2 - mean * ssum;
  if (snormSq < 25 || sig.norm * sig.norm < 25) return 0; // 纯色块不算特征
  return Math.max(0, Math.min(1, (total - mean * sig.tsum) / (Math.sqrt(snormSq) * sig.norm)));
}

/**
 * 全屏找模板：先缩略粗扫拿候选，再回原图精修。
 * 返回 {hit,score,x,y,w,h}。threshold 默认 0.86。
 */
export function templateMatch(screen, template, { threshold = 0.86 } = {}) {
  const s = grayOf(screen), t = grayOf(template);
  if (t.w > s.w || t.h > s.h) return { hit: false, score: 0, reason: '模板比屏幕还大' };
  const need = Math.max(0.5, Math.min(0.99, Number(threshold) || 0.86));
  const tsig = signature(t, 48);
  if (tsig.norm < 5) return { hit: false, score: 0, reason: '模板是纯色块，没特征' };

  const factor = Math.min(1, 320 / Math.max(s.w, s.h));
  const small = factor < 1 ? resizeGray(s, Math.max(8, Math.round(s.w * factor)), Math.max(8, Math.round(s.h * factor))) : s;
  // 不缩放时用模板原尺寸；缩放时才保底 6px（否则小模板缩没了我方粗扫窗口被撑大，会把正确位置排除在范围外）
  const ctw = factor < 1 ? Math.max(6, Math.round(t.w * factor)) : t.w;
  const cth = factor < 1 ? Math.max(6, Math.round(t.h * factor)) : t.h;
  const ct = factor < 1 ? resizeGray(t, ctw, cth) : t;
  const csig = factor < 1 ? signature(ct, 48) : tsig;

  // 粗扫：取分数最高的若干个候选点
  const cands = [];
  for (let y = 0; y + cth <= small.h; y++) {
    for (let x = 0; x + ctw <= small.w; x++) {
      const sc = scoreAt(small, x, y, csig);
      if (sc >= need * 0.9) cands.push({ sc, x: x / factor, y: y / factor });
    }
  }
  if (!cands.length) return { hit: false, score: 0, reason: '粗扫无候选' };
  cands.sort((a, b) => b.sc - a.sc);

  let best = { score: 0, x: 0, y: 0 };
  for (const c of cands.slice(0, 8)) {
    const ox = clampInt(c.x, 0, s.w - t.w), oy = clampInt(c.y, 0, s.h - t.h);
    // 候选点附近 ±6px 再精修
    for (let dy = -6; dy <= 6; dy += 3) {
      for (let dx = -6; dx <= 6; dx += 3) {
        const px = clampInt(ox + dx, 0, s.w - t.w), py = clampInt(oy + dy, 0, s.h - t.h);
        const sc = scoreAt(s, px, py, tsig);
        if (sc > best.score) best = { score: sc, x: px, y: py };
      }
    }
  }
  return {
    hit: best.score >= need,
    score: Math.round(best.score * 1000) / 1000,
    need,
    x: best.x, y: best.y, w: t.w, h: t.h,
  };
}

export const _internals = { grayOf, resizeGray, signature, scoreAt };
