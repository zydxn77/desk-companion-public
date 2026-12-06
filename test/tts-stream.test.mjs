// TTS 流式播报单测：验证逐句合成、逐句发 notice（带 stream 标记给渲染端队列）。
// 用 mock 合成服务，不拉 GSVI（那要几十秒且占显存），不碰真机音频。
import assert from 'node:assert/strict';
import ttsAdapter from '../hub/adapters/tts/index.js';
import { normalizeForSpeech } from '../hub/core/tts/speech-text.js';

let passed = 0;
function check(name, fn) { try { fn(); console.log('✅', name); passed++; } catch (e) { console.error('❌', name, e.message); process.exitCode = 1; } }
async function checkAsync(name, fn) { try { await fn(); console.log('✅', name); passed++; } catch (e) { console.error('❌', name, e.message); process.exitCode = 1; } }

function mockCtx({ text = '', playback = 'shell', chunk = 12 } = {}) {
  const synthCalls = [];
  const metrics = [];
  const notices = [];
  const svc = {
    health: async () => true,
    info: () => ({ model: 'mock' }),
    stopService: async () => true,
    warm: async () => true,
    synth: async (t) => {
      synthCalls.push(t);
      return { ok: true, file: `voice-dyn/mock-${synthCalls.length}.wav`, abs: `C:/no-such-file-${synthCalls.length}.wav` };
    },
  };
  const ctx = {
    config: { playback, maxChars: 120, streamChunkChars: chunk, probeMs: 100000 },
    services: { tts: svc },
    log: () => {},
    affect: null,
    emit: (e) => {
      if (e.type === 'notice') notices.push(e);
      if (e.type === 'metric') metrics.push(e);
    },
  };
  return { svc, synthCalls, metrics, notices, ctx };
}

await checkAsync('stream=true：逐句合成、逐句发 notice，全部带 stream 标记', async () => {
  const a = mockCtx();
  const adapter = Object.create(ttsAdapter);
  adapter._svc = a.svc;
  const r = await adapter.onAction({
    id: 'tts.speak', payload: { text: '第一句。第二句！第三句？', stream: true },
  }, a.ctx);
  assert.equal(r.ok, true);
  assert.equal(r.parts, 3, '三句应合成三次');
  assert.deepEqual(a.synthCalls, ['第一句。', '第二句！', '第三句？']);
  const audio = a.notices.filter((e) => e.payload?.playAudio);
  assert.equal(audio.length, 3, '三句各发一条播放通知');
  assert.ok(audio.every((e) => e.payload.stream === true), '都要带 stream 标记，渲染端才排队不打断');
  assert.deepEqual(audio.map((e) => e.payload.text), ['第一句。', '第二句！', '第三句？']);
  assert.ok(audio.every((e) => e.payload.voice === true));
});

await checkAsync('stream=true：超长指挥语按气口切成多段，段段送出', async () => {
  const a = mockCtx();
  const adapter = Object.create(ttsAdapter);
  adapter._svc = a.svc;
  const text = '所有人分散到三个角，法师准备冰法，治疗注意群疗，坦克拉住boss！';
  const r = await adapter.onAction({ id: 'tts.speak', payload: { text, stream: true } }, a.ctx);
  assert.ok(r.parts >= 2, `应切成多段，实际 ${r.parts}`);
  assert.equal(a.synthCalls.join(''), normalizeForSpeech(text), '合成文本应归一化且不丢字');
  const audio = a.notices.filter((e) => e.payload?.playAudio);
  assert.equal(audio.map((e) => e.payload.text).join(''), text, '气泡仍显示原文');
  assert.equal(audio.length, r.parts);
});

await checkAsync('stream=false（默认）：shell 下传 onChunk，服务不回调时回退整段一条', async () => {
  const a = mockCtx();
  let gotOpts = null;
  a.svc.synth = async (t, opts) => {
    gotOpts = opts;
    a.synthCalls.push(t);
    return { ok: true, file: `voice-dyn/mock-${a.synthCalls.length}.wav`, abs: `C:/no-such-file-${a.synthCalls.length}.wav` };
  };
  const adapter = Object.create(ttsAdapter);
  adapter._svc = a.svc;
  await adapter.onAction({ id: 'tts.speak', payload: { text: '短句。' } }, a.ctx);
  assert.deepEqual(a.synthCalls, ['短句。']);
  assert.equal(typeof gotOpts.onChunk, 'function', '短句也要把 onChunk 传下去，才有 0.2s 开口');
  const audio = a.notices.filter((e) => e.payload?.playAudio);
  assert.equal(audio.length, 1, '没回调就只发一条整段通知');
  assert.equal(audio[0].payload.text, '短句。');
});

await checkAsync('stream=false 短句：onChunk 逐块回调，首块即发、文字只带一次', async () => {
  const a = mockCtx();
  a.svc.synth = async (_t, opts) => {
    for (let i = 0; i < 2; i++) {
      opts.onChunk?.({ file: `voice-dyn/short${i}.wav`, abs: `C:/short${i}.wav`, ms: 260, index: i, first: i === 0 });
    }
    return { ok: true, file: 'voice-dyn/short0.wav', abs: 'C:/short0.wav', ms: 800, chunks: 2 };
  };
  const adapter = Object.create(ttsAdapter);
  adapter._svc = a.svc;
  const r = await adapter.onAction({ id: 'tts.speak', payload: { text: '阿锦，我在。' } }, a.ctx);
  assert.equal(r.ok, true);
  assert.equal(r.chunks, 2);
  const audio = a.notices.filter((e) => e.payload?.playAudio);
  assert.deepEqual(audio.map((e) => e.payload.playAudio), ['voice-dyn/short0.wav', 'voice-dyn/short1.wav']);
  assert.deepEqual(audio.map((e) => e.payload.text), ['阿锦，我在。', ''], '面板不刷屏');
  assert.ok(audio.every((e) => e.payload.stream === true));
  const states = a.metrics.filter((m) => m.payload?.id === 'voice.state').map((m) => m.payload.value);
  assert.equal(states.at(-1), 'speaking', '播放队列没放完前不要提前收 idle');
});

await checkAsync('非 shell 短句：不传 onChunk，仍走整段本地播', async () => {
  const a = mockCtx({ playback: 'none' });
  let gotOpts = null;
  a.svc.synth = async (_t, opts) => {
    gotOpts = opts;
    return { ok: true, file: 'voice-dyn/x.wav', abs: 'C:/no-such-file.wav' };
  };
  const adapter = Object.create(ttsAdapter);
  adapter._svc = a.svc;
  await adapter.onAction({ id: 'tts.speak', payload: { text: '甲。' } }, a.ctx);
  assert.equal(gotOpts.onChunk, undefined);
  const audio = a.notices.filter((e) => e.payload?.playAudio);
  assert.equal(audio.length, 0, '非 shell 本地播，不给壳发 playAudio');
  assert.ok(a.notices.some((e) => e.payload?.text === '甲。'), '气泡仍然出字');
});

await checkAsync('非 shell 播放：流式不依赖渲染端，逐句本地播完再返回', async () => {
  const a = mockCtx({ playback: 'none' });
  const adapter = Object.create(ttsAdapter);
  adapter._svc = a.svc;
  const r = await adapter.onAction({ id: 'tts.speak', payload: { text: '甲。乙。', stream: true } }, a.ctx);
  assert.equal(r.parts, 2);
  // none 模式不往渲染端送音频（没壳可放），但仍逐句合成、状态最后收 idle
  assert.equal(a.notices.filter((e) => e.payload?.playAudio).length, 0);
  const states = a.metrics.filter((m) => m.payload?.id === 'voice.state').map((m) => m.payload.value);
  assert.ok(states.includes('speaking') && states.includes('idle'));
});

await checkAsync('合成全失败：状态收 idle 并抛错，不会永远停在 speaking', async () => {
  const a = mockCtx();
  const svc = { ...a.svc, synth: async () => ({ ok: false, error: '合成服务没起来' }) };
  const adapter = Object.create(ttsAdapter);
  adapter._svc = svc;
  let err = '';
  try { await adapter.onAction({ id: 'tts.speak', payload: { text: '甲。乙。', stream: true } }, a.ctx); }
  catch (e) { err = e.message; }
  assert.ok(err.includes('合成失败'), err);
  const states = a.metrics.filter((m) => m.payload?.id === 'voice.state').map((m) => m.payload.value);
  assert.equal(states.at(-1), 'idle');
});

await checkAsync('onChunk 逐块回调：每块发一条 notice，文本只在首块，块时不累加重复', async () => {
  const a = mockCtx();
  const adapter = Object.create(ttsAdapter);
  // 模拟 provider 流式：synth 内部回调 3 块，返回首块信息（和真实 synthStreamRef 契约一致）
  const svc = {
    ...a.svc,
    synth: async (_t, opts) => {
      for (let i = 0; i < 3; i++) {
        opts.onChunk?.({ file: `voice-dyn/c${i}.wav`, abs: `C:/c${i}.wav`, ms: 400, index: i, first: i === 0 });
      }
      return { ok: true, file: 'voice-dyn/c0.wav', abs: 'C:/c0.wav', ms: 1200, chunks: 3 };
    },
  };
  adapter._svc = svc;
  const r = await adapter.onAction({ id: 'tts.speak', payload: { text: '第一句。', stream: true } }, a.ctx);
  assert.equal(r.ok, true);
  assert.equal(r.parts, 1);
  const audio = a.notices.filter((e) => e.payload?.playAudio);
  assert.equal(audio.length, 3, '三块应发三条播放通知，首块就能起播');
  assert.deepEqual(audio.map((e) => e.payload.playAudio), ['voice-dyn/c0.wav', 'voice-dyn/c1.wav', 'voice-dyn/c2.wav']);
  assert.deepEqual(audio.map((e) => e.payload.text), ['第一句。', '', ''], '文本只在首块带，后面不刷屏');
  assert.ok(audio.every((e) => e.payload.stream === true), '每块都要带 stream 标记');
  // 12-05 修：气泡只认首块文字，首块必须报整段估算时长；否则按 400ms 一块倒计时，语音还没播完气泡就没了。
  assert.equal(audio[0].payload.durationMs, Math.max(900, '第一句。'.length * 190), '首块带整段时长，气泡才能停到语音播完');
  assert.ok(audio.slice(1).every((e) => e.payload.durationMs === 400), '后续块仍用自己时长（不重画气泡）');
});

await checkAsync('onChunk 存在但服务回退整段（未回调）：仍按老行为发一条，不丢声音', async () => {
  const a = mockCtx();
  const adapter = Object.create(ttsAdapter);
  a.svc.synth = async (_t, opts) => {
    assert.equal(typeof opts.onChunk, 'function', 'shell 流式要传 onChunk 下去');
    // 故意不回调：模拟旧 api.py 的 /stream 404 → provider 回退整段
    return { ok: true, file: 'voice-dyn/whole.wav', abs: 'C:/no-such-file.wav' };
  };
  adapter._svc = a.svc;
  const r = await adapter.onAction({ id: 'tts.speak', payload: { text: '回退测试。', stream: true } }, a.ctx);
  assert.equal(r.ok, true);
  const audio = a.notices.filter((e) => e.payload?.playAudio);
  assert.equal(audio.length, 1, '没回调就只发一条整段通知');
  assert.equal(audio[0].payload.text, '回退测试。');
});

await checkAsync('非 shell 播放不传 onChunk：避免逐块本地起多个播放器', async () => {
  const a = mockCtx({ playback: 'none' });
  let gotOpts = null;
  a.svc.synth = async (_t, opts) => {
    gotOpts = opts;
    return { ok: true, file: 'voice-dyn/x.wav', abs: 'C:/no-such-file.wav' };
  };
  const adapter = Object.create(ttsAdapter);
  adapter._svc = a.svc;
  await adapter.onAction({ id: 'tts.speak', payload: { text: '甲。', stream: true } }, a.ctx);
  assert.equal(gotOpts.onChunk, undefined, '非 shell 不该传 onChunk');
});

console.log(`tts-stream: ${passed}/10 通过`);
