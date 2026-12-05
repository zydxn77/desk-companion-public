// 音频输入抽象（① P1 · 2026-11-28）
//
// 为什么要这层：以前录音入口写死在渲染进程的 startVoice() 里（浏览器录音 + RMS 静音检测 +
// base64 上传），2026-11-26 F3 简化版把它整段拆了；于是 hub.voice → transcribeBase64
// 变成没有真实采集方喂数据的空壳。这里把「音频从哪来」抽成统一接口，麦克风只是第一个实现，
// 将来 P2 的外部设备（HTTP 长轮询 / WS / RTSP）按同一接口补 pull() 即可。
//
// 边界（与规划 v4 一致）：
//   - 本文件只负责「把声音变成 16k/mono Int16 PCM 帧」，不转写、不上传、不常驻偷录；
//   - start() 必须显式调用，stop() 必须真的停轨关 context；
//   - 不新开监听端口：外部设备由中枢主动连（P2 的 pull()），这里不碰网络。
//
// 独立性：依赖全注入（getUserMedia / AudioContextCtor / now），Node 里可直接 require 单测。
// 浏览器里挂 window.AudioSource；Node ESM 下从 globalThis 取（与 voice-queue.js 同款）。
//
// 复核加固（2026-11-28）：
//   * generation 令牌：每次 start 独占一个 gen，所有回调/清理都绑 gen —— 旧会话迟到的
//     ended、旧 stop 的 await 收尾都不能动新会话；
//   * start 全程持有本地资源句柄，任何一步失败都无条件停轨关 ctx —— 授权成功但建节点失败
//     时不会把麦留着（这是「显式 stop」的底线）；
//   * starting 态 + 复用的启动 Promise：授权等待期间重复 start 不会再开一路流；
//   * 每次 start 重置帧计数，stats() 只报本次会话。
(function (root) {
  'use strict';

  const SAMPLE_RATE = 16000;
  const CHANNELS = 1;
  const DEFAULT_BUFFER = 4096;   // 16k 下 256ms 一帧，60s ≈ 234 帧

  function clamp16(x) {
    const v = x < -1 ? -1 : (x > 1 ? 1 : x);
    return Math.round(v < 0 ? v * 32768 : v * 32767);
  }

  /** Float32 声道 → Int16 PCM（16k/mono）。单测可直接验这条转换。 */
  function toPcm16(input) {
    const src = input && typeof input.length === 'number' ? input : [];
    const out = new Int16Array(src.length);
    for (let i = 0; i < src.length; i++) out[i] = clamp16(Number(src[i]) || 0);
    return out;
  }

  function stopTracks(stream) {
    try { stream?.getTracks?.().forEach?.((t) => t.stop?.()); } catch { /* 忽略 */ }
  }

  function closeCtx(ctx) {
    try { if (ctx && ctx.state !== 'closed' && typeof ctx.close === 'function') return ctx.close(); } catch { /* 忽略 */ }
    return Promise.resolve();
  }

  function disconnectAll(nodes) {
    for (const n of nodes) {
      try { if (n) { n.onaudioprocess = null; n.disconnect?.(); } } catch { /* 忽略 */ }
    }
  }

  /**
   * 本机麦克风实现。
   * @param {object}  opts
   * @param {function} opts.getUserMedia    默认 navigator.mediaDevices.getUserMedia
   * @param {function} opts.AudioContextCtor 默认 window.AudioContext / webkitAudioContext
   * @param {number}   opts.bufferSize      默认 4096
   * @param {function} opts.now             默认 Date.now（单测注入假时钟）
   * @param {function} opts.onError         采集出错/断流回调（不抛异常到 UI）
   */
  function createMicrophoneSource(opts = {}) {
    const O = opts || {};
    let state = 'idle';   // idle | starting | running | stopped | error
    let gen = 0;          // 会话代：所有异步回调都绑它，旧会话不能动新会话
    let startPromise = null;

    let stream = null;
    let ctx = null;
    let nodes = [];       // src / proc / sink，统一断开

    let listeners = [];
    let frameCount = 0;
    let sampleCount = 0;
    let startedAt = 0;
    let stoppedAt = 0;
    let deviceLabel = '';
    let errorText = '';

    const now = () => (typeof O.now === 'function' ? O.now() : Date.now());
    const report = (msg) => { try { O.onError?.(msg); } catch { /* 回调自身错误忽略 */ } };

    function emit(frame) {
      for (const cb of listeners.slice()) {
        try { cb(frame); } catch { /* 一个订阅者炸了不影响采集 */ }
      }
    }

    function resolveGetUserMedia() {
      if (typeof O.getUserMedia === 'function') return O.getUserMedia;
      const md = typeof navigator !== 'undefined' ? navigator.mediaDevices : null;
      if (md && typeof md.getUserMedia === 'function') return md.getUserMedia.bind(md);
      return null;
    }

    function resolveCtx() {
      if (typeof O.AudioContextCtor === 'function') return O.AudioContextCtor;
      if (typeof window === 'undefined') return null;
      return window.AudioContext || window.webkitAudioContext || null;
    }

    /**
     * 拆掉一次会话的全部资源。传 local 快照，绝不读共享变量 ——
     * 否则旧 stop 的 await 收尾会清掉期间新 start 建好的资源。
     */
    async function teardown(local) {
      disconnectAll(local.nodes);
      stopTracks(local.stream);
      await closeCtx(local.ctx);
    }

    function start(constraints) {
      // starting 期间复用同一个 Promise：授权弹窗还没点，就不会开第二路流。
      if (state === 'running' || state === 'starting') return startPromise ?? Promise.resolve(false);

      const myGen = ++gen;
      state = 'starting';
      errorText = '';

      startPromise = (async () => {
        // 本地句柄：任何失败都清这些，不依赖 state，杜绝「拿到麦却没关」。
        const local = { stream: null, ctx: null, nodes: [] };
        try {
          const gum = resolveGetUserMedia();
          const Ctor = resolveCtx();
          if (!gum || !Ctor) throw new Error('没有 getUserMedia 或 AudioContext');

          // 关掉浏览器的「智能」处理：我们要原始 PCM，不是被 AEC/降噪改过的声音。
          const need = constraints || {
            audio: {
              channelCount: CHANNELS,
              echoCancellation: false,
              noiseSuppression: false,
              autoGainControl: false,
            },
            video: false,
          };
          local.stream = await gum(need);
          if (myGen !== gen) { await teardown(local); return false; }   // 等待授权期间被 stop
          if (!local.stream || typeof local.stream.getAudioTracks !== 'function') throw new Error('getUserMedia 没返回音频流');
          const track = local.stream.getAudioTracks()[0];
          if (!track) throw new Error('音频流里没有 track');

          local.ctx = new Ctor({ sampleRate: SAMPLE_RATE, latencyHint: 'interactive' });
          // 采样率不达标就别假装是 16k —— 下游 ASR 会按错倍速解读。
          if (Number(local.ctx.sampleRate) !== SAMPLE_RATE) {
            throw new Error(`AudioContext 采样率是 ${local.ctx.sampleRate}，要求的 16000`);
          }
          const srcNode = local.ctx.createMediaStreamSource(local.stream);
          const procNode = local.ctx.createScriptProcessor(Number(O.bufferSize) || DEFAULT_BUFFER, CHANNELS, CHANNELS);
          const sinkNode = local.ctx.createGain();
          sinkNode.gain.value = 0;   // 静音：只为了让 onaudioprocess 持续触发
          local.nodes = [srcNode, procNode, sinkNode];

          frameCount = 0; sampleCount = 0;   // 本次会话重新计数
          procNode.onaudioprocess = (e) => {
            if (myGen !== gen || state !== 'running') return;
            const buf = e?.inputBuffer?.getChannelData?.(0);
            if (!buf) return;
            const pcm = toPcm16(buf);
            if (!pcm.length) return;
            frameCount++;
            sampleCount += pcm.length;
            emit({
              pcm,
              sampleRate: SAMPLE_RATE,
              channels: CHANNELS,
              samples: pcm.length,
              t: now(),
              seq: frameCount,
            });
          };

          srcNode.connect(procNode);
          procNode.connect(sinkNode);
          sinkNode.connect(local.ctx.destination);
          if (local.ctx.state === 'suspended' && typeof local.ctx.resume === 'function') await local.ctx.resume();
          if (myGen !== gen) { await teardown(local); return false; }   // resume 期间被 stop

          // 断流收尾：只停自己这一代，旧设备迟到的 ended 不会停新会话。
          track.addEventListener?.('ended', () => {
            if (myGen !== gen || state !== 'running') return;
            stop();
            report('音频设备已断开');
          });

          stream = local.stream;
          ctx = local.ctx;
          nodes = local.nodes;
          deviceLabel = String(track.label || '');
          startedAt = now();
          stoppedAt = 0;
          state = 'running';
          return true;
        } catch (err) {
          // 关键：无条件清本地资源，哪怕 state 还是 starting/idle。
          await teardown(local);
          if (myGen === gen) {
            errorText = `启动: ${String(err?.message ?? err)}`;
            state = 'error';
            report(errorText);
          }
          return false;
        } finally {
          if (myGen === gen) startPromise = null;
        }
      })();
      return startPromise;
    }

    async function stop() {
      // 先自增代：让在途 start 发现自己过期，自行清理；不等授权弹窗。
      gen++;
      const local = { stream, ctx, nodes };
      stream = null; ctx = null; nodes = [];
      state = 'stopped';
      stoppedAt = now();
      await teardown(local);
      return true;
    }

    function onPCM(cb) {
      if (typeof cb !== 'function') return () => {};
      listeners.push(cb);
      return () => { listeners = listeners.filter((f) => f !== cb); };
    }

    function stats() {
      const t = now();
      return {
        state,
        sampleRate: SAMPLE_RATE,
        channels: CHANNELS,
        bufferSize: Number(O.bufferSize) || DEFAULT_BUFFER,
        frames: frameCount,
        samples: sampleCount,
        seconds: frameCount ? Number((sampleCount / SAMPLE_RATE).toFixed(3)) : 0,
        elapsedMs: (state === 'running' && startedAt) ? t - startedAt
          : (stoppedAt && startedAt ? stoppedAt - startedAt : 0),
        deviceLabel,
        error: errorText,
      };
    }

    return Object.freeze({
      start, stop, onPCM, stats,
      get state() { return state; },
      // P2 的出站拉流（HTTP 长轮询 / WS / RTSP）按同一接口补；P1 只预留语义，不实现。
      pull: null,
    });
  }

  const api = Object.freeze({
    SAMPLE_RATE,
    CHANNELS,
    DEFAULT_BUFFER,
    createMicrophoneSource,
    toPcm16,
  });

  root.AudioSource = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
