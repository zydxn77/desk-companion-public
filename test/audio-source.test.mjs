import { readAppSource } from './_app-source.mjs';
// ① P1 音频输入抽象单测（2026-11-28）
// 验收原文：连续采 60s 不崩、拿到逐帧 PCM（16k/mono）。
// 真机 60s 要人按着麦克风；这里用假时钟 + mock AudioContext 把 60s 的帧全部泵出来，
// 验证的是「采集状态机 + 帧契约」在整段时长里不崩、不漏、不停错。
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
require(path.resolve('shell/ui/audio-source.js'));
const AS = globalThis.AudioSource;

const results = [];
async function check(name, fn) {
  try { await fn(); results.push({ ok: true, name }); }
  catch (err) { results.push({ ok: false, name, error: String(err?.stack ?? err) }); }
}
const ok = (c, w) => { if (!c) throw new Error(w); };
const eq = (a, b, w) => ok(a === b, `${w}: ${a} vs ${b}`);

// —— mock 浏览器音频栈 ——
function makeEnv() {
  const env = { nodes: [], track: null, ctx: null, pumps: 0 };
  const track = {
    label: 'Mock Mic (USB)',
    stopped: 0,
    endedCbs: [],
    addEventListener(type, cb) { if (type === 'ended') env.track.endedCbs.push(cb); },
    stop() { env.track.stopped++; },
  };
  env.track = track;
  const stream = {
    getAudioTracks: () => [track],
    getTracks: () => [track],
  };
  const node = () => ({ connected: [], connect(x) { this.connected.push(x); }, disconnect() { this.connected.length = 0; } });
  class FakeCtx {
    constructor(opts) {
      env.ctx = this;
      this.opts = opts;
      this.sampleRate = opts?.sampleRate ?? 16000;
      this.state = 'running';
      this.destination = node();
      this.closed = 0;
      this.resumed = 0;
    }
    createMediaStreamSource() { const n = node(); env.nodes.push(n); return n; }
    createScriptProcessor(size) { const n = node(); n.bufferSize = size; n.onaudioprocess = null; env.nodes.push(n); return n; }
    createGain() { const n = node(); n.gain = { value: 0 }; env.nodes.push(n); return n; }
    async resume() { this.resumed++; this.state = 'running'; }
    async close() { this.closed++; this.state = 'closed'; }
  }
  env.getUserMedia = async (c) => { env.constraints = c; return stream; };
  env.AudioContextCtor = FakeCtx;
  env.pump = (samples = 4096, value = 0.25) => {
    // 找「当前活着」的处理器：stop 会解绑旧的，重开后 nodes 里会有新旧两代。
    const procs = env.nodes.filter((n) => n.bufferSize && typeof n.onaudioprocess === 'function');
    if (!procs.length) return;   // 没有活处理器 = 已停，不产帧
    const proc = procs[procs.length - 1];
    const buf = new Float32Array(samples).fill(value);
    proc.onaudioprocess({ inputBuffer: { getChannelData: () => buf } });
    env.pumps++;
  };
  env.disconnectDevice = () => { for (const cb of env.track.endedCbs) cb(); };
  return env;
}

await check('模块契约：16k/mono 常量 + 3 个核心方法 + pull 预留', () => {
  eq(AS.SAMPLE_RATE, 16000, '采样率 16k');
  eq(AS.CHANNELS, 1, '单声道');
  const s = AS.createMicrophoneSource({});
  ok(typeof s.start === 'function' && typeof s.stop === 'function' && typeof s.onPCM === 'function', 'start/stop/onPCM 都在');
  ok(s.pull === null, 'pull 只预留、P1 不实现');
  eq(s.state, 'idle', '初始 idle');
});

await check('Int16 转换：边界不溢出、负值对称', () => {
  const p = AS.toPcm16([0, 0.5, 1, -1, 2, -2, NaN]);
  eq(p.length, 7, '逐样本输出');
  eq(p[0], 0, '0');
  eq(p[1], 16384, '0.5');
  eq(p[2], 32767, '1 不溢出');
  eq(p[3], -32768, '-1 不溢出');
  eq(p[4], 32767, '>1 截断');
  eq(p[5], -32768, '<-1 截断');
  eq(p[6], 0, 'NaN 落 0');
});

await check('start：关掉浏览器 AEC/降噪，拿 16k/mono 原始流', async () => {
  const env = makeEnv();
  const s = AS.createMicrophoneSource({ getUserMedia: env.getUserMedia, AudioContextCtor: env.AudioContextCtor });
  eq(await s.start(), true, '启动成功');
  eq(env.ctx.opts.sampleRate, 16000, 'AudioContext 用 16k');
  eq(env.constraints.audio.channelCount, 1, '请求单声道');
  eq(env.constraints.audio.echoCancellation, false, '关 AEC');
  eq(env.constraints.audio.noiseSuppression, false, '关降噪');
  await s.stop();
});

await check('连续采 60s：234 帧不崩、每帧 4096 样本、全 16k/mono', async () => {
  const env = makeEnv();
  let clock = 1_000_000;
  const s = AS.createMicrophoneSource({
    getUserMedia: env.getUserMedia, AudioContextCtor: env.AudioContextCtor,
    now: () => clock,
  });
  const frames = [];
  const off = s.onPCM((f) => frames.push(f));
  eq(await s.start(), true, '启动');
  const startClock = clock;
  // 60s / 256ms ≈ 234 帧；假时钟按帧推进，模拟真实时长
  for (let i = 0; i < 234; i++) { clock += 256; env.pump(4096); }
  const st = s.stats();
  eq(frames.length, 234, '拿到 234 帧');
  eq(st.frames, 234, '统计帧数一致');
  eq(st.samples, 234 * 4096, '样本数 = 帧数 × 4096');
  eq(st.elapsedMs, 234 * 256, '跨满 60s');
  eq(st.seconds, Number((234 * 4096 / 16000).toFixed(3)), '时长按 16k 算');
  ok(frames.every((f) => f.sampleRate === 16000 && f.channels === 1), '每帧都是 16k/mono');
  ok(frames.every((f) => f.pcm instanceof Int16Array && f.pcm.length === 4096), '每帧 Int16 4096 样本');
  ok(frames.every((f, i) => f.seq === i + 1), '帧序号连续');
  ok(frames[0].t > startClock, '帧带时间戳');
  off();
  await s.stop();
});

await check('stop：停轨、关 context、解绑后不再产帧', async () => {
  const env = makeEnv();
  const s = AS.createMicrophoneSource({ getUserMedia: env.getUserMedia, AudioContextCtor: env.AudioContextCtor });
  let frames = 0;
  s.onPCM(() => frames++);
  await s.start();
  env.pump(); env.pump();
  eq(frames, 2, '停前拿到 2 帧');
  await s.stop();
  eq(s.state, 'stopped', '状态 stopped');
  eq(env.track.stopped, 1, 'track 真停了');
  eq(env.ctx.closed, 1, 'AudioContext 真关了');
  env.pump(); env.pump();
  eq(frames, 2, '停后不再产帧');
});

await check('断流收尾：设备被拔自动落 stopped，不留半死状态', async () => {
  const env = makeEnv();
  let err = '';
  const s = AS.createMicrophoneSource({
    getUserMedia: env.getUserMedia, AudioContextCtor: env.AudioContextCtor,
    onError: (m) => { err = m; },
  });
  await s.start();
  eq(s.state, 'running', '先跑着');
  env.disconnectDevice();
  eq(s.state, 'stopped', '拔设备落 stopped');
  ok(err.includes('断开'), '回调告知断流原因');
  await s.stop();
});

await check('失败降级：没有 getUserMedia 时返回 false + error，不抛到 UI', async () => {
  const s = AS.createMicrophoneSource({ getUserMedia: null, AudioContextCtor: null });
  let thrown = false;
  try {
    // onError 是构造时读的，这里用不带环境的新实例验证不抛
    const r = await s.start();
    eq(r, false, '启动失败返回 false');
  } catch { thrown = true; }
  ok(!thrown, '不抛异常');
  eq(s.state, 'error', '落 error 态');
  ok(s.stats().error.includes('getUserMedia'), '错误可读');
});

await check('复核加固①：授权成功但建 ctx 失败，必须关掉麦（不留泄漏）', async () => {
  const env = makeEnv();
  class BrokenCtx extends env.AudioContextCtor {
    createMediaStreamSource() { throw new Error('建节点失败'); }
  }
  let err = '';
  const s = AS.createMicrophoneSource({
    getUserMedia: env.getUserMedia, AudioContextCtor: BrokenCtx,
    onError: (m) => { err = m; },
  });
  const r = await s.start();
  eq(r, false, '启动失败');
  eq(s.state, 'error', '落 error');
  eq(env.track.stopped, 1, '关键：授权拿到的 track 必须被 stop');
  ok(err.includes('建节点失败'), '错误可读');
});

await check('复核加固②：授权等待期间重复 start 只开一路流', async () => {
  const env = makeEnv();
  let calls = 0;
  let release;
  const gum = () => {
    calls++;
    return new Promise((res) => { release = () => res({ getAudioTracks: () => [env.track], getTracks: () => [env.track] }); });
  };
  const s = AS.createMicrophoneSource({ getUserMedia: gum, AudioContextCtor: env.AudioContextCtor });
  const p1 = s.start();
  const p2 = s.start();
  ok(p1 === p2, '第二次 start 复用同一个 Promise');
  eq(calls, 1, 'getUserMedia 只调一次');
  release();
  eq(await p1, true, '启动成功');
  await s.stop();
});

await check('复核加固③：重开会话计数重置；旧 ended 不误伤', async () => {
  const env = makeEnv();
  const s = AS.createMicrophoneSource({ getUserMedia: env.getUserMedia, AudioContextCtor: env.AudioContextCtor });
  await s.start();
  env.pump(); env.pump();
  eq(s.stats().frames, 2, '第一段 2 帧');
  const oldEnded = env.track.endedCbs.slice();
  await s.stop();
  await s.start();
  eq(s.stats().frames, 0, '重开后帧计数归零');
  env.pump();
  eq(s.stats().frames, 1, '新会话从 1 开始');
  // 旧设备迟到的 ended：gen 已变，不能停新会话
  for (const cb of oldEnded) cb();
  eq(s.state, 'running', '旧 ended 不误伤新会话');
  await s.stop();
});

await check('复核加固④：AudioContext 采样率不是 16k 时拒绝并关麦', async () => {
  const env = makeEnv();
  class WrongRateCtx extends env.AudioContextCtor {
    constructor(opts) { super(opts); this.sampleRate = 48000; }
  }
  const s = AS.createMicrophoneSource({ getUserMedia: env.getUserMedia, AudioContextCtor: WrongRateCtx });
  const r = await s.start();
  eq(r, false, '采样率不符要拒绝');
  eq(env.track.stopped, 1, '拒绝时也要关麦');
  eq(s.stats().state, 'error', '落 error');
});

await check('订阅者异常不影响采集；退订后再不收帧', async () => {
  const env = makeEnv();
  const s = AS.createMicrophoneSource({ getUserMedia: env.getUserMedia, AudioContextCtor: env.AudioContextCtor });
  let good = 0;
  s.onPCM(() => { throw new Error('订阅者炸了'); });
  const off = s.onPCM(() => good++);
  await s.start();
  env.pump(); env.pump();
  eq(good, 2, '正常订阅者照收');
  off();
  env.pump();
  eq(good, 2, '退订后不再收');
  await s.stop();
});

await check('静态装配：index.html 引了脚本、app.js 有会话管理', () => {
  const html = readFileSync(path.resolve('shell/ui/index.html'), 'utf8');
  ok(/<script src="audio-source\.js"><\/script>/.test(html), 'index.html 要在 app.js 前引入 audio-source.js');
  const app = readAppSource();
  ok(app.includes('createMicrophoneSource'), 'app.js 要能创建麦克风源');
});

const failed = results.filter((r) => !r.ok);
for (const r of results) console.log(`${r.ok ? '✓' : '✗'} ${r.name}${r.error ? `\n    ${r.error.split('\n')[0]}` : ''}`);
console.log(`\n${results.length - failed.length}/${results.length} 通过`);
process.exit(failed.length ? 1 : 0);
