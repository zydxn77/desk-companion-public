// TTS 适配器测试（2026-11-14 换成 GSVI 之后重写）
//
// 之前这份测的是 VoiceStudio 桥（假 HTTP 后端）。后端换掉之后，适配器不再自己发 HTTP，
// 而是用中枢经 `ctx.services.tts` 交给它的那**一个** GSVI 实例 —— 所以这里给一个假实现：
// 能报 health、能给 info、能 synth 出一段真 wav 落盘、能 warm、能 stop。
//
//   node test/tts.test.mjs
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createHub } from '../hub/index.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
async function check(name, fn) {
  try { await fn(); results.push({ ok: true, name }); }
  catch (err) { results.push({ ok: false, name, error: String(err?.stack ?? err) }); }
}
const ok = (c, w) => { if (!c) throw new Error(w); };

// 1 秒静音 WAV（适配器要从头里读时长）
function makeWav(seconds = 1) {
  const rate = 24000;
  const dataSize = rate * 2 * seconds;
  const buf = Buffer.alloc(44 + dataSize);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write('WAVE', 8, 'ascii');
  buf.write('fmt ', 12, 'ascii');
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(rate, 24);
  buf.writeUInt32LE(rate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36, 'ascii');
  buf.writeUInt32LE(dataSize, 40);
  return buf;
}

const tmpRoot = await mkdtemp(path.join(tmpdir(), 'tts-test-'));
const voiceDir = path.join(tmpRoot, 'voice');
await (await import('node:fs/promises')).mkdir(voiceDir, { recursive: true });

// —— 假 GSVI：行为跟真的对齐（懒启动、合成落盘、busy 串行）——
const synthCalls = [];
let up = true;          // 服务在不在
let warmed = 0;
let stopped = 0;
const fakeGsvi = {
  health: async () => up,
  info: () => ({ model: '测试音色', emotion: '默认', baseUrl: 'http://127.0.0.1:9880', lastError: '' }),
  warm: async () => { warmed += 1; up = true; return true; },
  stopService: async () => { stopped += 1; up = false; },
  synth: async (text, opts = {}) => {
    const clean = opts.raw ? String(text).trim().slice(0, opts.maxChars ?? 120) : String(text);
    if (!clean) return { ok: false, error: opts.raw ? '没有要念的字' : '没有可念的正文' };
    if (!up) return { ok: false, error: '合成服务没起来' };
    synthCalls.push({ text: clean, raw: !!opts.raw });
    const name = `spoken-${Date.now()}-${synthCalls.length}.wav`;
    const abs = path.join(voiceDir, name);
    await writeFile(abs, makeWav(1));
    return { ok: true, file: `voice-dyn/${name}`, abs, ms: 3 };
  },
};

let hub = null;
try {
  hub = await createHub({
    dataDir: path.join(tmpRoot, 'data'),
    adaptersDir: path.resolve('hub/adapters'),
    port: 0,
    token: 't',
    skipLock: true,
    exitOnShutdown: false,
    services: { tts: fakeGsvi },
    config: {
      adapters: {
        tts: { enabled: true, config: { probeMs: 2000, playback: 'none', maxChars: 120 } },
      },
    },
  });

  await sleep(1200);

  await check('启动后：探测到 GSVI，发 tts.state=online + 模型名', async () => {
    const metrics = hub.state.snapshot().state.tts?.metric ?? [];
    const state = metrics.find((r) => r.value.id === 'tts.state')?.value;
    const model = metrics.find((r) => r.value.id === 'tts.model')?.value;
    ok(state?.value === 'online', `tts.state 应 online，实际 ${state?.value}`);
    ok(String(model?.value ?? '').includes('测试音色'), `模型名应带音色，实际 ${model?.value}`);
  });

  await check('说一句：**原样念**（短句不被 speakable 筛掉）+ 气泡 voice:true + 灯回到 idle', async () => {
    const r = await hub.actions.request({
      id: 'tts.speak',
      payload: { text: '嗯，我在。' },
      correlationId: 'say1',
      origin: 'shell',
    });
    ok(r.state === 'done', `动作应 done，实际 ${r.state} ${r.error ?? ''}`);
    const sent = synthCalls.at(-1);
    ok(sent, '应调过 GSVI 合成');
    ok(sent.text === '嗯，我在。', `文本应原样传过去，实际 ${sent.text}`);
    ok(sent.raw === true, '应走 raw（不筛）');
    const voiceMetric = (hub.state.snapshot().state.tts?.metric ?? []).find((x) => x.value.id === 'voice.state');
    ok(voiceMetric?.value.value === 'idle', `说完应回到 idle，实际 ${voiceMetric?.value.value}`);
  });

  await check('超长文本按 maxChars 截断（别把服务拖死）', async () => {
    const long = '我'.repeat(400);
    const r = await hub.actions.request({ id: 'tts.speak', payload: { text: long }, correlationId: 'say-long', origin: 'shell' });
    ok(r.state === 'done', `应 done，实际 ${r.state} ${r.error ?? ''}`);
    ok(synthCalls.at(-1).text.length === 120, `应截到 120 字，实际 ${synthCalls.at(-1).text.length}`);
  });

  await check('游戏模式：卸模型（收进程）→ 装回来（warm）', async () => {
    const r1 = await hub.actions.request({ id: 'tts.unloadModel', correlationId: 'u1', origin: 'shell' });
    ok(r1.state === 'confirming', '危险动作应先要确认，实际 ' + r1.state);
    hub.actions.confirm('u1');
    await sleep(800);
    ok(stopped === 1, `应调用 stopService 一次，实际 ${stopped}`);
    const model = (hub.state.snapshot().state.tts?.metric ?? []).find((x) => x.value.id === 'tts.model')?.value;
    ok(model?.value === '已卸下', '卸完应显示已卸下，实际 ' + model?.value);

    const r2 = await hub.actions.request({ id: 'tts.loadModel', correlationId: 'u2', origin: 'shell' });
    ok(r2.state === 'done', '装回应 done，实际 ' + r2.state);
    ok(warmed === 1, `应调用 warm 一次，实际 ${warmed}`);
    await sleep(1200); // 等一轮探测把 online 打回来
    const state = (hub.state.snapshot().state.tts?.metric ?? []).find((x) => x.value.id === 'tts.state')?.value;
    ok(state?.value === 'online', `装回后应 online，实际 ${state?.value}`);
  });

  await check('服务没起：显示「待命」而不是报错', async () => {
    await fakeGsvi.stopService();
    await sleep(2600); // 等一轮 probeMs
    const state = (hub.state.snapshot().state.tts?.metric ?? []).find((x) => x.value.id === 'tts.state')?.value;
    ok(state?.value === '待命', `应显示待命，实际 ${state?.value}`);
    await fakeGsvi.warm();
  });

  await check('外部关掉再拉起：即使轮询错过中间态，状态也会同步回 online', async () => {
    // 2026-12-05 实测场景：任务管理器关掉 gsv-lite-server.py，ensure 又拉起来，
    // 轮询刚好没撞上那次 down（_online 一直 true），旧代码只在翻转时发 online，
    // 卡片就卡在「待命」。现在每次探测都同步，下轮必然纠正。
    up = true;
    await sleep(200);
    // 人为把缓存写成「待命」，模拟壳端只收到旧值的状态
    hub.bus.emitFromAdapter('tts', {
      type: 'metric', payload: { id: 'tts.state', label: '语音合成', value: '待命', level: 'off' },
    });
    const before = (hub.state.snapshot().state.tts?.metric ?? []).find((x) => x.value.id === 'tts.state')?.value;
    ok(before?.value === '待命', `前置状态应是待命，实际 ${before?.value}`);
    await sleep(2300); // 等一轮 probeMs=2000
    const after = (hub.state.snapshot().state.tts?.metric ?? []).find((x) => x.value.id === 'tts.state')?.value;
    ok(after?.value === 'online', `轮询后应纠正为 online，实际 ${after?.value}`);
  });

  await check('空文本被拒（动作以 failed 收尾，不悬挂）', async () => {
    const r = await hub.actions.request({ id: 'tts.speak', payload: {}, correlationId: 'say2', origin: 'shell' });
    ok(r.state === 'failed', `空文本应 failed，实际 ${r.state}`);
  });

  await check('合成失败时带原因回来（不是默默 done）', async () => {
    await fakeGsvi.stopService();  // synth 会返回「合成服务没起来」，但 speak 不会自动 warm
    const r = await hub.actions.request({ id: 'tts.speak', payload: { text: '这句念不出来' }, correlationId: 'say3', origin: 'shell' });
    ok(r.state === 'failed', `应 failed，实际 ${r.state}`);
    ok(/合成服务没起来|合成失败/.test(String(r.error ?? '')), `原因应可读，实际 ${r.error}`);
    await fakeGsvi.warm();
  });
} finally {
  const failed = results.filter((r) => !r.ok);
  for (const r of results) console.log(`${r.ok ? '✅' : '❌'} ${r.name}`);
  for (const r of failed) console.log(`\n${r.name}\n${r.error}\n`);
  console.log(`\n${results.length - failed.length}/${results.length} 通过`);
  try { await hub?.shutdown(0, 'test'); } catch {}
  await rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
  process.exit(failed.length ? 1 : 0);
}
