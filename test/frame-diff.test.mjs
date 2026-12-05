// 帧差门控单测：真 PNG buffer → decodePng → 网格 → HSV 变化分 → 门控判定
import test from 'node:test';
import assert from 'node:assert/strict';
import { deflateSync } from 'node:zlib';
import {
  makeFrameGate, gridOf, scoreOf, rgbToHsv,
} from '../hub/core/raid/frame-diff.js';
import { decodePng } from '../hub/core/raid/pixels.js';

/* —— 最小 PNG 编码器（8bit RGB，无隔行）—— */
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
function crc32(buf) {
  let c = 0xffffffff;
  for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function chunk(tag, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(tag, 'ascii'), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}
/** paint(x,y) -> [r,g,b]；返回 PNG Buffer */
function png(w, h, paint) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; ihdr[9] = 2; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  const raw = Buffer.alloc((w * 3 + 1) * h);
  for (let y = 0; y < h; y++) {
    const row = y * (w * 3 + 1);
    raw[row] = 0; // filter: none
    for (let x = 0; x < w; x++) {
      const [r, g, b] = paint(x, y);
      const p = row + 1 + x * 3;
      raw[p] = r & 255; raw[p + 1] = g & 255; raw[p + 2] = b & 255;
    }
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0)),
  ]);
}
const solid = (r, g, b) => png(64, 36, () => [r, g, b]);
const half = (a, b) => png(64, 36, (x) => (x < 32 ? a : b));

/* —— 纯函数 —— */

test('rgbToHsv 基本色相正确', () => {
  const near = (a, b, msg) => assert.ok(Math.abs(a - b) < 1, `${msg}: ${a} vs ${b}`);
  near(rgbToHsv(255, 0, 0)[0], 0, '红');
  near(rgbToHsv(0, 255, 0)[0], 120, '绿');
  near(rgbToHsv(0, 0, 255)[0], 240, '蓝');
  assert.equal(rgbToHsv(0, 0, 0)[2], 0, '黑明度为 0');
  assert.ok(rgbToHsv(255, 255, 255)[1] < 0.001, '白饱和度为 0');
});

test('gridOf 输出尺寸固定且首格取到左上颜色', () => {
  const px = (fn) => {
    const d = new Uint8Array(64 * 36 * 3);
    for (let y = 0; y < 36; y++) for (let x = 0; x < 64; x++) {
      const [r, g, b] = fn(x, y); const p = (y * 64 + x) * 3;
      d[p] = r; d[p + 1] = g; d[p + 2] = b;
    }
    return d;
  };
  const g = gridOf({ width: 64, height: 36, channels: 3, data: px((x) => (x < 32 ? [255, 0, 0] : [0, 0, 255])) }, 8, 4);
  assert.equal(g.data.length, 8 * 4 * 3);
  assert.ok(g.data[0] < 1, '左上红格色相接近 0');
  assert.ok(g.data[7 * 3] > 200, '右上蓝格色相接近 240');
});

test('同帧得 0 分，整屏换色得高分', () => {
  const g1 = gridOf(decodePng(png(64, 36, (x) => (x < 32 ? [200, 30, 30] : [30, 30, 200]))));
  const g2 = gridOf(decodePng(png(64, 36, (x) => (x < 32 ? [30, 30, 200] : [200, 30, 30]))));
  assert.equal(scoreOf(g1, g1).score, 0);
  const flip = scoreOf(g1, g2);
  assert.ok(flip.score > 20, `整屏翻转分数应明显，实际 ${flip.score}`);
  assert.ok(flip.ratio > 0.5, `翻转应影响多数格，实际 ${flip.ratio}`);
});

test('色相环形距离：红→紫不算巨变', () => {
  const red = gridOf({ width: 8, height: 8, channels: 3, data: Array.from({ length: 8 * 8 * 3 }, (_, i) => (i % 3 === 0 ? 255 : 0)) });
  const purple = gridOf({ width: 8, height: 8, channels: 3, data: Array.from({ length: 8 * 8 * 3 }, (_, i) => (i % 3 === 0 ? 160 : i % 3 === 2 ? 255 : 0)) });
  const score = scoreOf(red, purple).score;
  assert.ok(score < 60, `红→紫应比红→绿温和，实际 ${score}`);
});

/* —— 门控状态机 —— */

test('首帧只建基线不触发', () => {
  const gate = makeFrameGate();
  const r = gate.evaluate(solid(10, 20, 30), 0);
  assert.equal(r.mode, 'first');
  assert.equal(r.pass, false);
  assert.equal(gate.state().hasBaseline, true);
});

test('连续同帧一直静默', () => {
  const gate = makeFrameGate();
  gate.evaluate(solid(10, 20, 30), 0);
  for (const t of [1000, 5000, 20000]) {
    const r = gate.evaluate(solid(10, 20, 30), t);
    assert.equal(r.mode, 'still');
    assert.equal(r.pass, false);
    assert.equal(r.score, 0);
  }
});

test('突然大变：sudden 立即放行', () => {
  const gate = makeFrameGate();
  gate.evaluate(solid(20, 20, 20), 0);
  const r = gate.evaluate(solid(240, 30, 30), 1000);
  assert.equal(r.mode, 'sudden');
  assert.equal(r.pass, true);
  assert.ok(r.score >= 40);
});

test('攒够小变化：accumulate 放行并清零', () => {
  const gate = makeFrameGate({ suddenThreshold: 100, minDiff: 2, accumulateThreshold: 30, cooldownMs: 0 });
  gate.evaluate(solid(100, 100, 100), 0);
  // 每帧换一点点色，单帧分数低于 sudden 但高于 minDiff
  let passed = null;
  for (let i = 1; i <= 20 && !passed; i++) {
    const r = gate.evaluate(solid(100 + i * 6, 100, 100), i * 1000);
    if (r.pass) passed = { ...r, at: i };
  }
  assert.ok(passed, '累积若干帧后应触发');
  assert.equal(passed.mode, 'accumulate');
  assert.ok(passed.at > 1, '不应在第一帧就触发');
  assert.equal(gate.state().accumulated, 0, '触发后累积清零');
});

test('冷却期内不放行，但仍更新基线', () => {
  const gate = makeFrameGate({ cooldownMs: 10000 });
  gate.evaluate(solid(20, 20, 20), 0);
  assert.equal(gate.evaluate(solid(240, 30, 30), 1000).pass, true);
  const during = gate.evaluate(solid(20, 240, 20), 2000);
  assert.equal(during.pass, false);
  assert.equal(during.mode, 'cooldown');
  // 冷却结束后，若又发生大变，应能再次触发
  const after = gate.evaluate(solid(240, 30, 30), 12000);
  assert.equal(after.pass, true);
  assert.equal(after.mode, 'sudden');
});

test('分辨率变化：重置基线不触发', () => {
  const gate = makeFrameGate();
  gate.evaluate(solid(20, 20, 20), 0);
  const other = png(32, 18, () => [240, 30, 30]);
  const r = gate.evaluate(other, 1000);
  assert.equal(r.mode, 'reset');
  assert.equal(r.pass, false);
  assert.equal(gate.state().accumulated, 0);
});

test('reset 清掉基线与冷却', () => {
  const gate = makeFrameGate({ cooldownMs: 100000 });
  gate.evaluate(solid(20, 20, 20), 0);
  gate.evaluate(solid(240, 30, 30), 1000);
  gate.reset();
  const s = gate.state();
  assert.equal(s.hasBaseline, false);
  assert.equal(s.accumulated, 0);
  const r = gate.evaluate(solid(240, 30, 30), 2000);
  assert.equal(r.mode, 'first');
});

test('非法输入给出可读错误', () => {
  assert.throws(() => gridOf({ width: 4, height: 4, channels: 3 }), /像素数据不完整/);
  assert.throws(() => makeFrameGate().evaluate(Buffer.from('not a png'), 0), /PNG/);
});
