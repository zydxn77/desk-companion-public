// 帧差门控接进 raid 循环的验证：真 PNG 序列喂循环，断言「只在变化时报警」。
// 不碰真桌面/真中枢/真模型：截图、扫描、大脑、播报全部注入假实现。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { deflateSync } from 'node:zlib';
import { makeFrameGate } from '../hub/core/raid/frame-diff.js';
import { makeRaidWatchLoop } from '../hub/core/raid/watch-loop.js';

/* —— 最小 PNG 编码器（8bit RGB）—— */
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
function png(w, h, paint) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; ihdr[9] = 2;
  const raw = Buffer.alloc((w * 3 + 1) * h);
  for (let y = 0; y < h; y++) {
    const row = y * (w * 3 + 1);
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

/* —— 假循环上下文 —— */
function makeCtx({
  frames, gate = makeFrameGate({ cooldownMs: 0 }), enabled = true,
  watching = true, readPngOverride = null,
} = {}) {
  let nowMs = 1000;
  let fi = 0;
  const calls = { scan: 0, askBrain: 0, speak: [] };
  const cue = { id: 'cue_x', name: '测试机制', say: '快散开', enabled: true };
  const rt = { watching, bossId: 'boss', intervalMs: 1000 };
  const raider = {
    get runtime() { return { ...rt }; },  // 真实 makeRaider 的 runtime 是 getter
    beginTick: () => true,
    endTick: () => {},
    load: async () => ({ cues: [cue] }),
    prompt: async () => 'prompt',
    commitCue: (c) => c,
    decide: async () => cue,
  };
  const loop = makeRaidWatchLoop({
    raider,
    screenshot: async () => ({ path: `frame-${fi}`, text: '' }),
    readPng: readPngOverride ?? (async () => frames[Math.min(fi, frames.length - 1)]),
    scan: async () => { calls.scan++; return { cue, layer: 'ocr' }; },
    askBrain: async () => { calls.askBrain++; return 'cue_x'; },
    speak: (text) => { calls.speak.push(text); },
    makeProbe: () => ({}),
    gate, enabled, now: () => nowMs, log: () => {},
  });
  async function step() {
    const r = await loop.tick();
    nowMs += 1500;
    fi++;
    return r;
  }
  return { loop, calls, step, gate, cue, rt };
}

test('静止画面连跑 4 轮：只有首帧建基线，全程不扫描/不喊', async () => {
  const still = solid(40, 60, 80);
  const ctx = makeCtx({ frames: [still] });
  for (let i = 0; i < 4; i++) await ctx.step();
  assert.equal(ctx.calls.scan, 0, '静止画面不该触发规则扫描');
  assert.equal(ctx.calls.askBrain, 0, '静止画面不该问模型');
  assert.equal(ctx.calls.speak.length, 0, '静止画面不该出声');
  assert.equal(ctx.loop.stats.gateBlocked, 4);
  assert.equal(ctx.loop.stats.gatePassed, 0);
});

test('画面突然变化：拦一放一，变化那轮才扫描并出声', async () => {
  const ctx = makeCtx({ frames: [solid(200, 30, 30), solid(30, 30, 200)] });
  const r1 = await ctx.step();
  assert.equal(r1.skipped, 'frame');
  const r2 = await ctx.step();
  assert.equal(r2.hit?.id, 'cue_x');
  assert.equal(ctx.calls.scan, 1, '只有变化那轮扫描一次');
  assert.deepEqual(ctx.calls.speak, ['快散开'], '只有变化那轮出声一次');
  assert.equal(ctx.loop.stats.gatePassed, 1);
  assert.equal(ctx.loop.stats.gateBlocked, 1);
  assert.equal(ctx.calls.askBrain, 0, '规则命中就不问模型');
});

test('变化后恢复静止：冷却过后也不再重复喊', async () => {
  const ctx = makeCtx({ frames: [solid(200, 30, 30), solid(30, 30, 200)] });
  await ctx.step(); await ctx.step();          // 拦 → 放（喊一次）
  await ctx.step(); await ctx.step();          // 回到同色帧，静止
  assert.equal(ctx.calls.speak.length, 1, '总共只喊一次');
  assert.equal(ctx.calls.scan, 1);
});

test('关闭门控（enabled=false）：每轮都判定，退回老行为', async () => {
  const still = solid(40, 60, 80);
  const ctx = makeCtx({ frames: [still], enabled: false });
  for (let i = 0; i < 3; i++) await ctx.step();
  assert.equal(ctx.calls.scan, 3, '关闭门控后每轮都扫描');
  assert.equal(ctx.calls.speak.length, 3, '关闭门控后每轮都出声');
  assert.equal(ctx.loop.stats.gateBlocked, 0);
});

test('门控传 null：同样退回老行为', async () => {
  const ctx = makeCtx({ frames: [solid(40, 60, 80)], gate: null });
  await ctx.step(); await ctx.step();
  assert.equal(ctx.calls.scan, 2);
  assert.equal(ctx.loop.stats.gatePassed, 0);
});

test('没开陪玩：不截图不判定，门控不建基线', async () => {
  const ctx = makeCtx({ frames: [solid(40, 60, 80)], watching: false });
  const r = await ctx.step();
  assert.equal(r.skipped, 'off');
  assert.equal(ctx.calls.scan, 0);
  assert.equal(ctx.gate.state().hasBaseline, false);
});

test('关掉再开：门控重置，不拿旧帧比', async () => {
  const ctx = makeCtx({ frames: [solid(40, 60, 80)] });
  await ctx.step();
  assert.equal(ctx.gate.state().hasBaseline, true);
  ctx.rt.watching = false;
  await ctx.step();                       // 关 → resetGate
  assert.equal(ctx.gate.state().hasBaseline, false, '关掉时应清空基线');
  ctx.rt.watching = true;
  await ctx.step();                       // 重开 → 首帧建基线，不喊
  assert.equal(ctx.calls.speak.length, 0);
  assert.equal(ctx.gate.state().hasBaseline, true);
});

test('门控读图失败：退回原流程，不把看图链路卡死', async () => {
  const ctx = makeCtx({
    frames: [solid(40, 60, 80)],
    readPngOverride: async () => { throw new Error('PNG 坏了'); },
  });
  const r = await ctx.step();
  assert.equal(ctx.loop.stats.gateErrors, 1);
  assert.equal(r.hit?.id, 'cue_x', '门控失败仍走原判定');
  assert.equal(ctx.calls.speak.length, 1);
});

test('中枢已接新循环：不再内联截图/判定，门控配置就位', () => {
  const src = readFileSync(new URL('../hub/index.js', import.meta.url), 'utf8');
  assert.match(src, /import \{ makeFrameGate \} from '\.\/core\/raid\/frame-diff\.js'/);
  assert.match(src, /import \{ makeRaidWatchLoop \} from '\.\/core\/raid\/watch-loop\.js'/);
  assert.match(src, /makeRaidWatchLoop\(\{/);
  assert.match(src, /fd\.enabled === false \? null : makeFrameGate/);
  assert.doesNotMatch(src, /const hit = await scanCues\(\{ cues, ocr, probe: makeRaidProbe\(shot\.path\)/);
});
