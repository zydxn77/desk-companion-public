// 唤醒词判定（2026-12-05）
//
// 做什么：把「本地识别出来的一段文字」判成「他是不是在喊灵溪」。
// 不做什么：不采音频、不跑模型、不上传、不碰麦克风 —— 这些分别由 audio-source.js
//          和主进程的 asr:transcribe 负责，本文件只收文本、出布尔。
//
// 为什么要单独一层：唤醒词最怕「电视里说了句灵溪就炸醒」和「喊一次连触发三次」。
// 这两件事都是纯逻辑（二次确认 + 冷却），跟音频链路无关，单独成文件才能 Node 单测。
//
// 边界（与 vad.js / audio-source.js 同风格）：
//   * 依赖全注入（now / emit），Node 里直接 require 就能测；
//   * 状态只有 armed / cooldown / pending 三个，不藏定时器；
//   * 命中只回调一次，冷却期内同一段文字不再触发。
(function (root) {
  'use strict';

  const DEFAULTS = Object.freeze({
    // 同音/常见误转写都算命中：ASR 常把「灵溪」听成「灵犀」「零溪」，英文拼写也可能出
    words: ['灵溪', '灵犀', '零溪', 'lingxi'],
    confirmMs: 300,           // 首次命中后要再持续这么久才算真唤醒（挡一闪而过的噪声）
    cooldownMs: 3000,         // 唤醒后冷却，挡「灵溪灵溪灵溪」连触发
    minTextLen: 1,            // 空文本不算
  });

  /** 归一化：去空白和常见标点，避免「灵 溪」「灵溪！」漏判。 */
  function normalize(text) {
    return String(text ?? '')
      .replace(/[\s\u3000,，.。!！?？~～、;；:：'"“”‘’()（）\[\]【】-]/g, '')
      .toLowerCase();
  }

  /**
   * @param {object} opts
   * @param {string[]} [opts.words]     命中词
   * @param {number}  [opts.confirmMs]  二次确认时长
   * @param {number}  [opts.cooldownMs] 冷却时长
   * @param {function} opts.now         时钟注入（单测用假时钟）
   * @param {function} opts.onWake      真命中回调 ({ text, word, at }) => void
   */
  function createWakeWord(opts = {}) {
    const O = opts || {};
    const cfg = { ...DEFAULTS, ...O };
    const words = (Array.isArray(cfg.words) && cfg.words.length ? cfg.words : DEFAULTS.words)
      .map(normalize).filter(Boolean);
    const now = typeof O.now === 'function' ? O.now : Date.now;
    const emit = typeof O.onWake === 'function' ? O.onWake : () => {};

    let armed = true;
    let pendingWord = '';
    let pendingAt = 0;
    let lastWakeAt = 0;
    let hasWoken = false;   // 和 lastWakeAt=0 解耦：假时钟从 0 起也能正确判冷却

    function hitWord(text) {
      const n = normalize(text);
      if (n.length < cfg.minTextLen) return '';
      for (const w of words) if (n.includes(w)) return w;
      return '';
    }

    /**
     * 喂一段识别文本。同一段文本要连续喂几次（识别 partial 会逐步出字），
     * 每次喂都在维护「pending」；只有持续到 confirmMs 才真触发。
     */
    function feed(text) {
      if (!armed) return false;
      const t = now();
      if (hasWoken && t - lastWakeAt < cfg.cooldownMs) { cancel(); return false; }
      const w = hitWord(text);
      if (!w) { cancel(); return false; }
      if (pendingWord !== w) { pendingWord = w; pendingAt = t; return false; }
      if (t - pendingAt < cfg.confirmMs) return false;
      // 真命中：先锁冷却，再回调（回调里如果重入 feed 也不会再触发）
      lastWakeAt = t;
      hasWoken = true;
      pendingWord = ''; pendingAt = 0;
      try { emit({ text: String(text ?? ''), word: w, at: t }); } catch { /* 回调自己负责 */ }
      return true;
    }

    /**
     * 整句识别用：一段音频只出一次文本，用这段音频的时长当确认依据。
     * 和 feed() 的区别是这里不需要重复喂同一个词，一次调用就判定。
     */
    function feedOnce(text, durationMs = 0) {
      if (!armed) return false;
      const t = now();
      if (hasWoken && t - lastWakeAt < cfg.cooldownMs) return false;
      const w = hitWord(text);
      if (!w) return false;
      if ((Number(durationMs) || 0) < cfg.confirmMs) return false;
      lastWakeAt = t;
      hasWoken = true;
      try { emit({ text: String(text ?? ''), word: w, at: t }); } catch { /* 回调自己负责 */ }
      return true;
    }

    function cancel() { pendingWord = ''; pendingAt = 0; }

    function setArmed(v) {
      armed = !!v;
      if (!armed) cancel();
      return armed;
    }

    function reset() {
      cancel();
      lastWakeAt = 0;
      hasWoken = false;
      return true;
    }

    return Object.freeze({
      feed, feedOnce, cancel, reset, setArmed,
      normalize,
      get armed() { return armed; },
      get cooling() { return hasWoken && now() - lastWakeAt < cfg.cooldownMs; },
      get pending() { return pendingWord; },
      config: () => ({ ...cfg, words: words.slice() }),
    });
  }

  const api = Object.freeze({ createWakeWord, normalize, DEFAULTS });
  root.WakeWord = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
