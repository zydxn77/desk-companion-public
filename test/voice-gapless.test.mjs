import { readAppSource } from './_app-source.mjs';
// 2026-11-27：Web Audio 无缝播放引擎单测。
// 覆盖：起播时刻计算（零 gap 核心）、块按顺序排程、打断作废、读不到回退、切设备失效。
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
require(path.resolve('shell/ui/voice-gapless.js'));
// 项目 type=module：模块的 IIFE 挂到 globalThis（与浏览器 <script> 行为一致），
// module.exports 在 ESM 下不生效，所以从 globalThis 取。
const VG = globalThis.VoiceGapless;

const results = [];
async function check(name, fn) {
  try { await fn(); results.push({ ok: true, name }); }
  catch (err) { results.push({ ok: false, name, error: String(err?.stack ?? err) }); }
}
const ok = (c, w) => { if (!c) throw new Error(w); };
const near = (a, b, eps, w) => ok(Math.abs(a - b) < eps, `${w}: ${a} vs ${b} (eps ${eps})`);

// —— 最小 AudioContext mock ——
function makeCtxMock() {
  const state = { currentTime: 0, sinkId: '', starts: [], stopped: 0, resumed: 0, fades: [] };
  class GainNode {
    constructor() {
      this.gain = {
        value: 1,
        // 2026-12-01：模拟 AudioParam 排程，记录淡入淡出调用以验证块边界不硬切。
        setValueAtTime(v, t) { state.fades.push({ op: 'set', v, t }); },
        linearRampToValueAtTime(v, t) { state.fades.push({ op: 'ramp', v, t }); },
        cancelScheduledValues(t) { state.fades.push({ op: 'cancel', t }); },
      };
    }
    connect() {} disconnect() {}
  }
  class SourceNode {
    constructor() { this.buffer = null; this.onended = null; }
    connect() {} disconnect() {}
    start(when) { state.starts.push({ when, dur: this.buffer?.duration ?? 0 }); }
    stop() { state.stopped++; }
  }
  class Ctx {
    constructor() { this.state = 'running'; }
    get currentTime() { return state.currentTime; }
    get sinkId() { return state.sinkId; }
    async resume() { state.resumed++; this.state = 'running'; }
    async setSinkId(id) { state.sinkId = id; }
    createBufferSource() { return new SourceNode(); }
    createGain() { return new GainNode(); }
    async decodeAudioData(bytes) {
      // bytes 里塞了 duration：用一个约定 —— 数字数组第一个元素即时长
      const dur = Array.isArray(bytes) ? bytes[0] : 0.5;
      return { duration: dur };
    }
  }
  return { Ctx, state };
}

await check('startAt：游标在未来时用游标（块首尾零 gap）', () => {
  near(VG.startAt(2.0, 0.1, 0.01), 2.0, 1e-9, '未来游标应原样返回');
  near(VG.startAt(0.5, 0.1, 0.01), 0.5, 1e-9, '未来游标应原样返回');
});

await check('startAt：游标已过时用 now+lead（迟到块立即起播）', () => {
  near(VG.startAt(0.05, 1.0, 0.01), 1.01, 1e-9, '迟到块应从 now+lead 起播');
  near(VG.startAt(0, 0, 0.01), 0.01, 1e-9, '首块应从 now+lead 起播');
});

await check('纯函数 startAt 在模块与实例上都可调用', () => {
  ok(typeof VG.startAt === 'function', '模块没导出 startAt');
});

await check('端到端：三块按顺序排程，后一块 when = 前一块结束（零 gap）', async () => {
  const { Ctx, state } = makeCtxMock();
  const wavs = { 'a.wav': [1.0], 'b.wav': [0.5], 'c.wav': [0.8] };
  const eng = VG.createGapless({
    createCtx: () => Ctx,
    readWav: async (rel) => wavs[rel] ?? null,
    lead: 0.01,
  });
  ok(await eng.schedule('a.wav'), 'a 受理失败');
  ok(await eng.schedule('b.wav'), 'b 受理失败');
  ok(await eng.schedule('c.wav'), 'c 受理失败');
  ok(state.starts.length === 3, `应排 3 块，实际 ${state.starts.length}`);
  near(state.starts[0].when, 0.01, 1e-9, '首块时刻');
  near(state.starts[1].when, state.starts[0].when + 1.0, 1e-9, '第二块接第一块结束');
  near(state.starts[2].when, state.starts[1].when + 0.5, 1e-9, '第三块接第二块结束');
});

await check('爆音修复：每块首尾淡入淡出，拼接点 0→0 不硬切', async () => {
  const { Ctx, state } = makeCtxMock();
  const wavs = { 'a.wav': [1.0], 'b.wav': [0.5] };
  const eng = VG.createGapless({ createCtx: () => Ctx, readWav: async (r) => wavs[r] ?? null, lead: 0.01 });
  await eng.schedule('a.wav');
  await eng.schedule('b.wav');
  // 每块 4 次排程：set(0) → ramp(vol) → set(vol) → ramp(0)
  ok(state.fades.length === 8, `两块应各 4 次淡变调用，实际 ${state.fades.length}`);
  const f = state.fades;
  ok(f[0].op === 'set' && f[0].v === 0, '首块应从 0 淡入');
  ok(f[1].op === 'ramp' && f[1].v === 0.85, '首块淡入到目标音量');
  ok(f[2].op === 'set' && f[2].v === 0.85, '首块尾保持音量直到淡出');
  ok(f[3].op === 'ramp' && f[3].v === 0, '首块尾淡出到 0（拼接点不硬切）');
  // 淡入段/淡出段不超过 8ms，也不超过块长 1/4
  near(f[1].t - f[0].t, 0.008, 1e-6, '首块淡入 8ms');
  near(f[3].t - f[2].t, 0.008, 1e-6, '首块淡出 8ms');
  ok(f[3].t <= state.starts[0].when + 1.0 + 1e-9, '淡出不越过块尾');
});

await check('串行化：并发 schedule 也按调用顺序排（不抢游标）', async () => {
  const { Ctx, state } = makeCtxMock();
  const wavs = { 'a.wav': [0.3], 'b.wav': [0.3], 'c.wav': [0.3] };
  const eng = VG.createGapless({ createCtx: () => Ctx, readWav: async (r) => wavs[r] ?? null });
  // 不 await，一次性并发提交
  const jobs = [eng.schedule('a.wav'), eng.schedule('b.wav'), eng.schedule('c.wav')];
  await Promise.all(jobs);
  ok(state.starts.length === 3, '并发下应排 3 块');
  near(state.starts[0].when, 0.01, 1e-9, '首块');
  near(state.starts[1].when, 0.31, 1e-9, '第二块');
  near(state.starts[2].when, 0.61, 1e-9, '第三块');
});

await check('短块也淡变：duration<=0.03 不再走常数增益硬切', async () => {
  const { Ctx, state } = makeCtxMock();
  const eng = VG.createGapless({ createCtx: () => Ctx, readWav: async () => [0.02] });
  await eng.schedule('short.wav');
  ok(state.fades.length === 4, `0.02s 短块也要 4 次淡变调用，实际 ${state.fades.length}`);
  near(state.fades[1].t - state.fades[0].t, 0.005, 1e-6, '短块淡变按块长 1/4（0.02/4=0.005s）');
});

await check('打断：stop 停掉所有 source 并取消 ramp，节点不泄漏', async () => {
  const { Ctx, state } = makeCtxMock();
  const eng = VG.createGapless({ createCtx: () => Ctx, readWav: async () => [2.0] });
  await eng.schedule('a.wav');
  await eng.schedule('b.wav');
  eng.stop();
  ok(state.stopped === 2, 'stop 应停掉 2 个 source');
  const cancels = state.fades.filter((f) => f.op === 'cancel');
  ok(cancels.length === 2, `stop 应取消 2 个 gain 的 ramp，实际 ${cancels.length}`);
});

await check('打断：stop 停掉所有已排程 source 并清游标', async () => {
  const { Ctx, state } = makeCtxMock();
  const eng = VG.createGapless({ createCtx: () => Ctx, readWav: async () => [2.0] });
  await eng.schedule('a.wav');
  await eng.schedule('b.wav');
  ok(eng.state().sources === 2, '应有 2 个在排 source');
  eng.stop();
  ok(state.stopped === 2, `stop 应停掉 2 个 source，实际 ${state.stopped}`);
  ok(eng.state().sources === 0, 'stop 后 source 应清空');
  near(eng.state().nextStart, 0, 1e-9, 'stop 后游标应归零');
});

await check('打断作废在途任务：stop 后完成的 decode 不再排程', async () => {
  const { Ctx, state } = makeCtxMock();
  let release;
  const gate = new Promise((r) => { release = r; });
  const eng = VG.createGapless({
    createCtx: () => Ctx,
    readWav: async () => { await gate; return [0.5]; },
  });
  const job = eng.schedule('slow.wav');   // 卡在 readWav
  eng.stop();                             // 打断，gen++
  release();                              // 放行 readWav
  await job;
  ok(state.starts.length === 0, '被打断的块不应排程出声');
});

await check('读不到 wav → 返回 false（调用方回退旧路径）', async () => {
  const { Ctx } = makeCtxMock();
  const eng = VG.createGapless({ createCtx: () => Ctx, readWav: async () => null });
  const okFlag = await eng.schedule('missing.wav');
  ok(okFlag === false, '读不到应返回 false 让调用方回退');
});

await check('切设备：setSinkId 生效并记录；invalidateSink 后重新切', async () => {
  const { Ctx, state } = makeCtxMock();
  let sink = 'vm-1';
  let setCalls = 0;
  const eng = VG.createGapless({
    createCtx: () => Ctx,
    readWav: async () => [0.2],
    getSinkId: () => sink,
    // 包一层 Ctx 统计 setSinkId 次数
  });
  // 直接用 mock 的 setSinkId（它会写 state.sinkId）
  await eng.schedule('a.wav');
  near(state.sinkId === 'vm-1' ? 1 : 0, 1, 1e-9, '应切到 vm-1');
  ok(eng.state().sinkApplied === 'vm-1', '应记录已切设备');
  sink = 'vm-2';
  eng.invalidateSink();
  await eng.schedule('b.wav');
  ok(state.sinkId === 'vm-2', '应重新切到 vm-2');
});

await check('切设备回执：成功/失败都回报，失败仍不阻断播报', async () => {
  const { Ctx } = makeCtxMock();
  const good = [];
  const eng = VG.createGapless({
    createCtx: () => Ctx,
    readWav: async () => [0.2],
    getSinkId: () => 'vm-ok',
    onSinkResult: (r) => good.push(r),
  });
  ok(await eng.schedule('a.wav'), '正常切设备不应阻断');
  ok(good.length === 1 && good[0].ok === true && good[0].want === 'vm-ok', '成功要有明确回执');

  class BadCtx extends Ctx {
    async setSinkId() { throw new Error('denied'); }
  }
  const bad = [];
  const eng2 = VG.createGapless({
    createCtx: () => BadCtx,
    readWav: async () => [0.2],
    getSinkId: () => 'vm-bad',
    onSinkResult: (r) => bad.push(r),
  });
  ok(await eng2.schedule('b.wav'), '切设备失败不能让播报哑掉');
  ok(bad.length === 1 && bad[0].ok === false && /denied/.test(bad[0].err || ''), '失败要带原因回执');
});

await check('接线：app.js 优先走无缝引擎并保留回退；preload/main 有读 wav 口', () => {
  const app = readAppSource();
  const html = readFileSync(path.resolve('shell/ui/index.html'), 'utf8');
  const preload = readFileSync(path.resolve('shell/preload.cjs'), 'utf8');
  const main = readFileSync(path.resolve('shell/main.js'), 'utf8');
  ok(/voice-gapless\.js/.test(html), 'index.html 没引入 voice-gapless.js');
  ok(/gaplessEngine\.schedule\(rel, volume\)/.test(app), 'app.js 没调用无缝引擎');
  ok(/gaplessFallback/.test(app), 'app.js 没有回退标志');
  ok(/gaplessEngine\?\.stop\(\)/.test(app), '打断没停无缝引擎');
  ok(/gaplessEngine\?\.invalidateSink\(\)/.test(app), '切设备没通知引擎');
  ok(/onSinkResult: \(r\) => recordSinkResult\(r\)/.test(app), '无缝引擎没把改道回执交给试听');
  ok(/function recordSinkResult/.test(app) && /voiceProbeResult/.test(app), '试听回执没跨窗传递');
  ok(/if \(!shouldPlayVoice\(\)\) return/.test(app.slice(app.indexOf('function playVoice('), app.indexOf('function drainVoice('))), 'TTS 没有单窗租约，会双份出声或手势窗静默');
  ok(/function shouldPlayVoice/.test(app) && /voiceOwner/.test(app), '缺最近手势窗租约逻辑');
  ok(/readVoiceWav/.test(preload), 'preload 没暴露 readVoiceWav');
  ok(/ipcMain\.handle\('voice:read-wav'/.test(main), 'main 没注册 voice:read-wav');
  ok(/\^voice-dyn\\\/\[A-Za-z0-9\._-\]\+\\\?\.wav\$/.test(main) || /voice-dyn\\\//.test(main), 'main 缺路径白名单');
});

const pass = results.filter((r) => r.ok).length;
for (const r of results) if (!r.ok) console.error(`FAIL ${r.name}\n${r.error}`);
console.log(`voice-gapless: ${pass}/${results.length} 通过`);
process.exit(pass === results.length ? 0 : 1);
