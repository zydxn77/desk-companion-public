import { readAppSource } from './_app-source.mjs';
// 2026-12-01：VB-CABLE 队友语音方案单测。
// 覆盖：设备识别（CABLE Input 播放端 / CABLE Output 录音端）、双路输出引擎行为、
//       队友音量软件增益、app.js 开关接线（默认 cable、不拉 VM、还原不碰 VM）。
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
require(path.resolve('shell/ui/team-mode.js'));
require(path.resolve('shell/ui/voice-gapless.js'));
const TM = globalThis.TeamMode;
const VG = globalThis.VoiceGapless;

const results = [];
async function check(name, fn) {
  try { await fn(); results.push({ ok: true, name }); }
  catch (err) { results.push({ ok: false, name, error: String(err?.stack ?? err) }); }
}
const ok = (c, w) => { if (!c) throw new Error(w); };

const outs = (...labels) => labels.map((l, i) => ({ kind: 'audiooutput', deviceId: 'o' + i, label: l }));
const ins = (...labels) => labels.map((l, i) => ({ kind: 'audioinput', deviceId: 'i' + i, label: l }));

// ——— 设备识别 ———
await check('pickCableSink 认 CABLE Input（播放端），排除 Output 与 VAIO/AUX', () => {
  const vaio = { kind: 'audiooutput', deviceId: 'vaio', label: 'Voicemeeter Input (VB-Audio)' };
  const aux = { kind: 'audiooutput', deviceId: 'aux', label: 'Voicemeeter AUX Input' };
  const spk = { kind: 'audiooutput', deviceId: 'spk', label: '扬声器 Realtek' };
  const cableOut = { kind: 'audioinput', deviceId: 'cable-out', label: 'CABLE Output (VB-Audio Virtual Cable)' };
  const cableIn = { kind: 'audiooutput', deviceId: 'cable-in', label: 'CABLE Input (VB-Audio Virtual Cable)' };
  const sink = TM.pickCableSink([vaio, aux, spk, cableOut, cableIn]);
  ok(sink.id === 'cable-in', '应选 CABLE Input，得到 ' + sink.id);
  ok(/CABLE Input/i.test(sink.label), 'label 应是 CABLE Input');
  ok(TM.pickCableSink([vaio, aux, spk, cableOut, { ...cableIn, kind: 'audioinput' }]).id === '', 'CABLE Input 若伪装成 input 不应被当播放端');
});

await check('pickCableSink 大小写/空格宽容，但不误认 CABLE Output', () => {
  const d = [...outs('  cable input  '), ...outs('CABLE Output')];
  ok(TM.pickCableSink(d).id === 'o0', '前导空格 + 小写应认出');
  ok(TM.pickCableSink([...outs('CABLE Output')]).id === '', '只有 Output 时应返回空');
});

await check('pickCableSink 没装 VB-CABLE 时返回空（供 app 提示装驱动）', () => {
  const d = [...outs('扬声器 Realtek'), ...outs('Voicemeeter Input')];
  ok(TM.pickCableSink(d).id === '', '没装时应为空');
});

await check('pickCableMic 认 CABLE Output（录音端，仅提示用）', () => {
  const micReal = { kind: 'audioinput', deviceId: 'mic-real', label: '麦克风 Realtek' };
  const cableOut = { kind: 'audioinput', deviceId: 'cable-out', label: 'CABLE Output (VB-Audio Virtual Cable)' };
  const mic = TM.pickCableMic([micReal, cableOut]);
  ok(mic.id === 'cable-out', '应选 CABLE Output，得到 ' + mic.id);
  ok(TM.pickCableMic([micReal]).id === '', '没装时为空');
});

// ——— 双路输出引擎 ———
function makeDualCtxMock() {
  const ctxs = [];
  class GainNode {
    constructor() {
      this.gain = {
        value: 1, peaks: [],
        setValueAtTime() {},
        linearRampToValueAtTime(v) { this.peaks.push(v); },
        cancelScheduledValues() {},
      };
    }
    connect() {} disconnect() {}
  }
  class SourceNode {
    constructor() { this.buffer = null; this.onended = null; }
    connect() {} disconnect() {}
    start(when) { this._when = when; }
    stop() { this._stopped = true; }
  }
  class Ctx {
    constructor() {
      this.state = 'running'; this.currentTime = 0; this.sinkId = '';
      this.starts = []; this.gains = [];
      ctxs.push(this);
    }
    async resume() {}
    async setSinkId(id) { this.sinkId = id; }
    createBufferSource() { const s = new SourceNode(); this._lastSrc = s; return s; }
    createGain() { const g = new GainNode(); this.gains.push(g); return g; }
    async decodeAudioData() { return { duration: 0.2 }; }
  }
  return { Ctx, ctxs };
}

await check('未注入 getMonitorSinkId 时只建 1 个 ctx（老行为不变）', async () => {
  const { Ctx, ctxs } = makeDualCtxMock();
  const eng = VG.createGapless({
    createCtx: () => Ctx, readWav: async () => [0.2], getSinkId: () => 'cable-in',
  });
  await eng.schedule('a.wav', 0.8);
  ok(ctxs.length === 1, '只应有 1 个 ctx，实际 ' + ctxs.length);
});

await check('注入 getMonitorSinkId 后建第 2 路 ctx，两块各排 2 个 source', async () => {
  const { Ctx, ctxs } = makeDualCtxMock();
  const eng = VG.createGapless({
    createCtx: () => Ctx, readWav: async () => [0.2], getSinkId: () => 'cable-in',
    getMonitorSinkId: () => '',   // 启用双路，走系统默认
  });
  await eng.schedule('a.wav', 0.8);
  await eng.schedule('b.wav', 0.8);
  ok(ctxs.length === 2, '应有 2 个 ctx（主路 + 监听路），实际 ' + ctxs.length);
  const st = eng.state();
  ok(st.sources === 2, '主路应排 2 块');
  ok(st.monitor.sources === 2, '监听路应排 2 块');
});

await check('队友增益只作用主路：getTeamGain=2 时主路峰值是监听路的 2 倍', async () => {
  const { Ctx, ctxs } = makeDualCtxMock();
  const eng = VG.createGapless({
    createCtx: () => Ctx, readWav: async () => [0.2], getSinkId: () => 'cable-in',
    getMonitorSinkId: () => '', getTeamGain: () => 2,
  });
  await eng.schedule('a.wav', 0.5);
  ok(ctxs.length === 2, '应有 2 路');
  // gains[0] 现在是静音总闸（只有 value，没有排程峰值），块增益要按「有 peaks」找，别依赖节点顺序。
  const mainGain = ctxs[0].gains.find((g) => g.gain.peaks.length > 0);
  const monGain = ctxs[1].gains.find((g) => g.gain.peaks.length > 0);
  ok(mainGain && monGain, '没找到块增益节点');
  const mainPeak = Math.max(...mainGain.gain.peaks);
  const monPeak = Math.max(...monGain.gain.peaks);
  ok(Math.abs(mainPeak - 1.0) < 1e-6, '主路峰值应 = baseVol(0.5) × teamGain(2) = 1.0，实际 ' + mainPeak);
  ok(Math.abs(monPeak - 0.5) < 1e-6, '监听路峰值应 = baseVol(0.5)，不受队友增益影响，实际 ' + monPeak);
});

await check('stop() 同时停两路并清游标', async () => {
  const { Ctx, ctxs } = makeDualCtxMock();
  const eng = VG.createGapless({
    createCtx: () => Ctx, readWav: async () => [0.2], getSinkId: () => 'cable-in',
    getMonitorSinkId: () => '',
  });
  await eng.schedule('a.wav', 0.8);
  eng.stop();
  const st = eng.state();
  ok(st.sources === 0 && st.monitor.sources === 0, 'stop 后两路 source 都应清空');
  ok(st.nextStart === 0 && st.monitor.nextStart === 0, 'stop 后两路游标都应归零');
});

await check('invalidateSink() 让两路下次都重切设备', () => {
  const { Ctx, ctxs } = makeDualCtxMock();
  const eng = VG.createGapless({
    createCtx: () => Ctx, readWav: async () => [0.2], getSinkId: () => 'cable-in',
    getMonitorSinkId: () => 'monitor-dev',
  });
  // 先排一块让两路都建 ctx 并切设备
  eng.schedule('a.wav', 0.8).then(() => {
    const c0 = ctxs[0], c1 = ctxs[1];
    ok(c0 && c1, '两路 ctx 都建好');
    eng.invalidateSink();
    const st = eng.state();
    ok(st.sinkApplied === '' && st.monitor.sinkApplied === '', '两路 sinkApplied 都应清空');
  });
});

// ——— app.js 接线契约（静态） ———
const app = readAppSource();

await check('app.js 默认后端是 cable，且只有显式 vm 才走 VM', () => {
  ok(/TEAM_BACKEND_KEY\s*=\s*'teamBackend'/.test(app), '应有 teamBackend 键');
  ok(/getItem\(TEAM_BACKEND_KEY\)\s*===\s*'vm'\s*\?\s*'vm'\s*:\s*'cable'/.test(app), '默认应是 cable');
});

await check('app.js CABLE 开流程不碰 VM：无 vmStart/vmRoute，切 CABLE Input + 开双路', () => {
  const m = app.match(/async function connectCableForTeam[\s\S]*?\n}/);
  ok(m, '应有 connectCableForTeam');
  const body = m[0];
  ok(!/vmStart|vmRoute/.test(body), 'CABLE 开流程不应调用 VM');
  ok(/pickCableSink/.test(body), '应识别 CABLE Input');
  ok(/setTeamMonitor\(true\)/.test(body), '应开本地监听双路（持久化开关）');
  ok(/setVoiceSink\(sink\.id/.test(body), '应把 TTS 切到 CABLE Input');
});

await check('app.js 关队友 CABLE 分支不碰 VM 路由/字幕总线', () => {
  const m = app.match(/async function turnTeamModeOff[\s\S]*?\n}/);
  ok(m, '应有 turnTeamModeOff');
  const body = m[0];
  const cableBranch = body.match(/if \(snap\?\.backend !== 'vm' && teamBackend !== 'vm'\) \{[\s\S]*?return;\s*\}/);
  ok(cableBranch, '应有 CABLE 早退分支');
  const codeOnly = cableBranch[0].split('\n').filter((l) => !/^\s*\/\//.test(l)).join('\n');
  ok(!/vmRoute|captionUseBus/.test(codeOnly), 'CABLE 分支代码不应碰 VM 路由/字幕总线');
  ok(/setTeamMonitor\(false\)/.test(body), '关队友应关双路监听（持久化开关）');
});

await check('app.js 注入 getMonitorSinkId / getTeamGain 给无缝引擎', () => {
  ok(/getMonitorSinkId:\s*\(\)\s*=>\s*\(localStorage\.getItem\('teamMonitor'\)\s*===\s*'on'/.test(app), '应注入实时读 localStorage 的 getMonitorSinkId');
  ok(/getTeamGain:\s*\(\)/.test(app), '应注入 getTeamGain');
  ok(/Math\.pow\(10,\s*teamVolDb\(\)\s*\/\s*20\)/.test(app), '队友 dB 应转线性增益');
});

await check('app.js CABLE 模式队友音量写 localStorage，不写 VM 推子', () => {
  const m = app.match(/async function writeTeamBusGain[\s\S]*?\n}/);
  ok(m, '应有 writeTeamBusGain');
  ok(/teamBackend !== 'vm'[\s\S]*?setTeamVolDb\(v\)[\s\S]*?return true/.test(m[0]), 'CABLE 模式只记偏好不写 VM');
});

await check('app.js 启动保底 / 重启自愈在 CABLE 模式跳过 VM', () => {
  ok(/async function ensureVmExternalRoute\(\)[\s\S]*?if \(teamBackend !== 'vm'\) return;/.test(app), 'VM 外放保底应跳过 CABLE');
  ok(/async function selfHealTeamSink\(\)[\s\S]*?teamBackend !== 'vm'[\s\S]*?pickCableSink/.test(app), '重启自愈应走 CABLE');
});

await check('toggleTeamMode 按 backend 分派，CABLE 不拉 VM', () => {
  const m = app.match(/async function toggleTeamMode\(\)[\s\S]*?\n}/);
  ok(m, '应有 toggleTeamMode');
  ok(/teamBackend === 'vm'[\s\S]*?connectVmForTeam/.test(m[0]), 'VM 后端走 connectVmForTeam');
  ok(/connectCableForTeam/.test(m[0]), 'CABLE 后端走 connectCableForTeam');
});

await check('队友音量端到端：db 改队友路峰值、自己监听路不变、队友关时不生效', async () => {
  // 复现 app.js:clampTeamDb + 注入的 getTeamGain（读 localStorage 的实时值）
  function clampTeamDb(v) {
    const n = Number(v);
    if (!Number.isFinite(n)) return 0;
    return Math.max(-12, Math.min(12, Math.round(n * 2) / 2));
  }
  const gainFor = (teamMonitor, db) => {
    const store = { teamMonitor, teamVolDb: String(db) };
    const localStorage = { getItem: (k) => (Object.prototype.hasOwnProperty.call(store, k) ? store[k] : null) };
    const teamBackend = 'cable';
    const teamVolDb = () => clampTeamDb(localStorage.getItem('teamVolDb'));
    return () => (localStorage.getItem('teamMonitor') === 'on' && teamBackend === 'cable'
      ? Math.pow(10, teamVolDb() / 20) : 1);
  };
  const peakOf = async (getTeamGain) => {
    const { Ctx, ctxs } = makeDualCtxMock();
    const eng = VG.createGapless({
      createCtx: () => Ctx, readWav: async () => [0.2], getSinkId: () => 'cable-in',
      getMonitorSinkId: () => '', getTeamGain,
    });
    await eng.schedule('a.wav', 0.85);
    const main = Math.max(...ctxs[0].gains.find((g) => g.gain.peaks.length > 0).gain.peaks);
    const mon = Math.max(...ctxs[1].gains.find((g) => g.gain.peaks.length > 0).gain.peaks);
    return { main, mon };
  };
  const neg = await peakOf(gainFor('on', -6));
  const zero = await peakOf(gainFor('on', 0));
  const pos = await peakOf(gainFor('on', 6));
  const off = await peakOf(gainFor('off', 6));
  ok(neg.main < zero.main && zero.main < pos.main, '队友路峰值应随 db 单调变化');
  ok(Math.abs(neg.mon - 0.85) < 1e-6 && Math.abs(pos.mon - 0.85) < 1e-6, '自己监听路不应被队友音量改变');
  ok(Math.abs(off.main - zero.main) < 1e-6, '队友模式关时队友音量不应生效');
});

const bad = results.filter((r) => !r.ok);
for (const r of results) console.log(`${r.ok ? '✓' : '✗'} ${r.name}${r.ok ? '' : '\n  ' + r.error}`);
console.log(`\nteam-cable: ${results.length - bad.length}/${results.length} 通过`);
if (bad.length) process.exitCode = 1;
