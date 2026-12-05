// VAD 断句（游戏语音字幕用）
//
// 为什么需要：队友语音是从 VoiceMeeter 虚拟声卡持续流进来的，不能像「转文字」那样
// 点一下录 60 秒。要「说完一句出一句、不限总时长」，就得在逐帧 PCM 上做静音检测：
// 说话开始攒帧，连续静音到阈值就断一句交给转写，断完接着听下一句，永不停。
//
// 边界（与 audio-source 同一风格）：
//   * 纯函数、依赖全注入（now / onUtterance），Node 里可直接 require 单测；
//   * 不采集、不转写、不上传 —— 只回答「这一帧算不算话、该不该断句」；
//   * maxUtteranceMs 是安全上限（默认 30s），防止一直有人说话攒爆内存就强制断一句，
//     这不是「限制录音时长」—— 断完立刻接着听，会话本身无限长；
//   * setMuted(true) 期间丢帧不攒（灵溪自己说话时屏蔽，避免把她的声音转成字幕）。
(function (root) {
  'use strict';

  const DEFAULTS = Object.freeze({
    threshold: 300,          // RMS 阈值：超过算「有声」。游戏底噪大就调高
    silenceMs: 800,          // 连续静音超过这个时长断一句
    minSpeechMs: 350,        // 短于此时长的不算一句（咳嗽/按键音），直接丢
    maxUtteranceMs: 30000,   // 单句安全上限，到点强制断（断完继续听，不是总时长限制）
    maxFrames: 512,          // 单句帧数上限兜底（512 帧 ≈ 128s @ 256ms/帧）
  });

  /** 一帧 Int16 PCM 的 RMS（整数），空帧返回 0。 */
  function rms(pcm) {
    if (!pcm || !pcm.length) return 0;
    let sum = 0;
    for (let i = 0; i < pcm.length; i++) {
      const v = pcm[i] || 0;
      sum += v * v;
    }
    return Math.sqrt(sum / pcm.length);
  }

  /**
   * @param {object} opts
   * @param {function} opts.onUtterance 断句回调：(frames:Int16Array[], info) => void
   * @param {function} [opts.now]      时钟注入（单测用假时钟）
   */
  function createVad(opts = {}) {
    const cfg = { ...DEFAULTS, ...(opts || {}) };
    const now = typeof opts.now === 'function' ? opts.now : Date.now;
    const emit = typeof opts.onUtterance === 'function' ? opts.onUtterance : () => {};
    const drop = typeof opts.onDrop === 'function' ? opts.onDrop : () => {};

    let speaking = false;
    let frames = [];
    let startedAt = 0;
    let lastVoiceAt = 0;
    let muted = false;
    let generation = 0;

    function reset() {
      generation += 1;
      speaking = false;
      frames = [];
      startedAt = 0;
      lastVoiceAt = 0;
    }

    function setMuted(v) {
      const next = !!v;
      if (next === muted) return;
      muted = next;
      if (muted && speaking) reset();  // 她开口了：丢掉攒到一半的半句
    }

    // 断一句。force=true 时忽略最小时长（收尾/超长保护）
    function flush(force = false) {
      if (!frames.length) { speaking = false; return; }
      const out = frames;
      const dur = Math.max(0, (lastVoiceAt || now()) - startedAt);
      frames = [];
      speaking = false;
      if (!force && dur < cfg.minSpeechMs) {
        try { drop(out, { durationMs: dur, frames: out.length, muted }); } catch { /* 回调自己负责 */ }
        return;
      }
      try { emit(out, { durationMs: dur, frames: out.length, muted }); } catch { /* 回调自己负责 */ }
    }

    /**
     * 喂一帧。frame 可以是 Int16Array，也可以是 {pcm, t}。
     * 返回本次是否处于「说话中」。
     */
    function feed(frame, t) {
      if (muted) return false;
      const pcm = frame && frame.pcm ? frame.pcm : frame;
      if (!pcm || !pcm.length) return speaking;
      const ts = Number.isFinite(t) ? t : (Number.isFinite(frame?.t) ? frame.t : now());
      const level = rms(pcm);

      if (level >= cfg.threshold) {
        if (!speaking) { speaking = true; frames = []; startedAt = ts; }
        lastVoiceAt = ts;
        frames.push(pcm);
        // 安全上限：一直有人说就强制断，断完立刻重新进入说话态接着攒
        if ((ts - startedAt) >= cfg.maxUtteranceMs || frames.length >= cfg.maxFrames) {
          flush(true);
          speaking = true; frames = [pcm]; startedAt = ts; lastVoiceAt = ts;
        }
        return true;
      }

      if (speaking) {
        if (ts - lastVoiceAt >= cfg.silenceMs) flush();
      }
      return speaking;
    }

    /** 收尾：把攒着的半句吐出来（关窗/停采时用）。 */
    function end() { flush(true); reset(); }

    return Object.freeze({
      feed, flush, end, reset, setMuted,
      get speaking() { return speaking; },
      get muted() { return muted; },
      get pendingFrames() { return frames.length; },
      config: () => ({ ...cfg }),
    });
  }

  const api = Object.freeze({ createVad, rms, DEFAULTS });
  root.Vad = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
