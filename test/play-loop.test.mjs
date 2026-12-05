// 基础陪玩循环验证：静止不出声、画面变化才解说、SILENT 不出声、频控上限、重置。
// 真 PNG → 帧差门控 → 频控 → 假模型 → 解析 → 假播报；不碰真桌面/真中枢/真 TTS。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { deflateSync } from 'node:zlib';
import { makeFrameGate } from '../hub/core/raid/frame-diff.js';
import { makePlayPacer, buildCommentaryPrompt, parseCommentary } from '../hub/core/play/index.js';
import { makePlayWatcher } from '../hub/core/play/watch.js';

/* —— 最小 PNG 编码器 —— */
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
  frames, answer = '漂亮！', watching = true, minGapMs = 0, dailyCap = 20,
  gateEnabled = true, nowStart = Date.UTC(2026, 11, 5, 10, 0, 0),
} = {}) {
  let nowMs = nowStart;
  let fi = 0;
  const rt = { watching, game: '测试游戏' };
  const calls = { ask: 0, speak: [], prompts: [] };
  const gate = gateEnabled ? makeFrameGate({ cooldownMs: 0 }) : null;
  const pacer = makePlayPacer({ minGapMs, dailyCap, now: () => nowMs });
  const watcher = makePlayWatcher({
    runtime: rt,
    screenshot: async () => ({ path: `frame-${fi}`, text: '' }),
    readPng: async () => frames[Math.min(fi, frames.length - 1)],
    gate, pacer,
    askBrain: async (prompt) => { calls.ask++; calls.prompts.push(prompt); return answer; },
    speak: (text) => { calls.speak.push(text); },
    buildPrompt: buildCommentaryPrompt,
    parse: parseCommentary,
    intervalMs: 1000,
    now: () => nowMs,
    log: () => {},
  });
  async function step() {
    const r = await watcher.tick();
    nowMs += 1500; fi++;
    return r;
  }
  return { watcher, calls, step, rt, gate, pacer };
}

test('静止画面连跑 5 轮：不截图判定、不问模型、不出声', async () => {
  const ctx = makeCtx({ frames: [solid(40, 60, 80)] });
  for (let i = 0; i < 5; i++) await ctx.step();
  assert.equal(ctx.calls.ask, 0);
  assert.equal(ctx.calls.speak.length, 0);
  assert.equal(ctx.watcher.stats.gateBlocked, 5);
});

test('画面变化才解说：拦一放一，只出声一次', async () => {
  const ctx = makeCtx({ frames: [solid(200, 30, 30), solid(30, 30, 200)] });
  const r1 = await ctx.step();
  assert.equal(r1.skipped, 'frame');
  const r2 = await ctx.step();
  assert.equal(r2.spoken, '漂亮！');
  assert.equal(ctx.calls.ask, 1);
  assert.deepEqual(ctx.calls.speak, ['漂亮！']);
  assert.equal(ctx.watcher.stats.gatePassed, 1);
});

test('模型回 [SILENT]：不出声、不计数、不消耗额度', async () => {
  const ctx = makeCtx({ frames: [solid(200, 30, 30), solid(30, 30, 200)], answer: '[SILENT]' });
  await ctx.step();
  const r = await ctx.step();
  assert.equal(r.skipped, 'silent');
  assert.equal(ctx.calls.speak.length, 0);
  assert.equal(ctx.watcher.stats.silent, 1);
  assert.equal(ctx.pacer.state().count, 0, 'SILENT 不该记账');
});

test('保守频控：变化但间隔不够 → 不问模型', async () => {
  // 两种差异极大的纯色交替，保证每轮帧差都放行；但 minGap=30s，只该问一次
  const a = solid(200, 30, 30), b = solid(30, 30, 200);
  const frames = [a, b, a, b, a, b];
  const ctx = makeCtx({ frames, minGapMs: 30_000, dailyCap: 20 });
  for (let i = 0; i < 5; i++) await ctx.step();
  assert.ok(ctx.watcher.stats.gatePassed >= 2, '帧差应放行过');
  assert.ok(ctx.calls.ask <= 1, '频控应挡住后续问模型');
  assert.ok(ctx.calls.speak.length <= 1);
});

test('每天上限：到顶后不再问模型', async () => {
  // 交替大色差帧 + 冷却 0 = 每轮帧差都放行；dailyCap=3 应卡在 3 次
  const a = solid(200, 30, 30), b = solid(30, 30, 200);
  const frames = [];
  for (let i = 0; i < 30; i++) frames.push(i % 2 ? b : a);
  const ctx = makeCtx({ frames, minGapMs: 0, dailyCap: 3 });
  for (let i = 0; i < 20; i++) await ctx.step();
  assert.equal(ctx.calls.speak.length, 3, '正好 3 次上限');
  assert.equal(ctx.watcher.stats.throttled > 0, true);
});

test('没开陪玩：不截图不问模型，也不建基线', async () => {
  const ctx = makeCtx({ frames: [solid(40, 60, 80)], watching: false });
  const r = await ctx.step();
  assert.equal(r.skipped, 'off');
  assert.equal(ctx.calls.ask, 0);
  assert.equal(ctx.gate.state().hasBaseline, false);
});

test('关掉再开：门控和频控都重置，不拿旧帧旧额度比', async () => {
  const ctx = makeCtx({ frames: [solid(200, 30, 30), solid(30, 30, 200)], minGapMs: 30_000 });
  await ctx.step(); await ctx.step();
  assert.equal(ctx.pacer.state().count, 1);
  ctx.rt.watching = false;
  await ctx.step();                       // 关 → reset
  assert.equal(ctx.gate.state().hasBaseline, false);
  assert.equal(ctx.pacer.state().count, 0);
  ctx.rt.watching = true;
  const r = await ctx.step();             // 重开 → 首帧建基线
  assert.equal(r.skipped, 'frame');
  assert.equal(ctx.calls.speak.length, 1, '重开没多喊');
});

test('解说提示词作为 askBrain 的 prompt 传入，带 game 和 SILENT 出口', async () => {
  const ctx = makeCtx({ frames: [solid(200, 30, 30), solid(30, 30, 200)] });
  await ctx.step(); await ctx.step();
  assert.equal(ctx.calls.prompts.length, 1);
  assert.match(ctx.calls.prompts[0], /测试游戏/);
  assert.match(ctx.calls.prompts[0], /\[SILENT\]/);
});

test('中枢已接基础陪玩：动作/指标/工具/配置都在位', () => {
  const idx = readFileSync(new URL('../hub/index.js', import.meta.url), 'utf8');
  const acts = readFileSync(new URL('../hub/actions.js', import.meta.url), 'utf8');
  const ui = readFileSync(new URL('../shell/ui/app.js', import.meta.url), 'utf8');
  const html = readFileSync(new URL('../shell/ui/index.html', import.meta.url), 'utf8');
  const cfg = JSON.parse(readFileSync(new URL('../config/hub.json', import.meta.url), 'utf8'));
  assert.match(idx, /makePlayPacer.*core\/play\/index\.js/);
  assert.match(idx, /makePlayWatcher\(\{/);
  assert.match(idx, /id: 'play\.companion'/);
  assert.match(idx, /case 'play_watch'/);
  assert.match(acts, /id === 'hub\/playCompanion'/);
  assert.match(ui, /playCompanionBtn/);
  assert.match(ui, /hub\/playCompanion/);
  assert.match(html, /id="playCompanionBtn"/);
  assert.equal(cfg.play.enabled, true);
  assert.equal(cfg.play.minGapSec, 30);
  assert.equal(cfg.play.dailyCap, 20);
});
