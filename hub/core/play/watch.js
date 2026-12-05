// 基础陪玩看图循环 —— 2026-12-05
//
// 做什么：画面明显变化 → 频控放行 → 问模型一句解说 → 不是 [SILENT] 就 TTS 说出来。
// 和团本指挥分开：不录机制、不做选择题、共用帧差门控但独立开关/独立频控。
// 安全线：只读屏幕 + 说话，不碰键鼠。默认关，不擅自盯屏。
//
// 依赖全注入，可单测；循环自己不起定时器，由中枢 setInterval 调 tick。

/**
 * makePlayWatcher({...}) → { tick, stats, reset }
 * 依赖：
 *   runtime    getter → { watching, game }
 *   screenshot async () => { path, text? }
 *   readPng    (path) => Buffer
 *   gate       makeFrameGate 实例（可 null = 不门控）
 *   pacer      makePlayPacer 实例
 *   askBrain   async (prompt, opts) => string
 *   speak      (text, opts) => void
 *   buildPrompt / parse 纯函数
 *   intervalMs 轮询间隔（配合中枢 1s tick）
 */
export function makePlayWatcher({
  runtime,
  screenshot,
  readPng,
  gate = null,
  pacer,
  askBrain,
  speak,
  buildPrompt,
  parse,
  intervalMs = 5000,
  now = () => Date.now(),
  log = () => {},
} = {}) {
  if (!runtime || typeof runtime !== 'object') throw new Error('play watcher 缺 runtime');
  if (typeof screenshot !== 'function' || typeof askBrain !== 'function' || typeof speak !== 'function') {
    throw new Error('play watcher 缺 screenshot/askBrain/speak');
  }
  if (!pacer || typeof pacer.allow !== 'function') throw new Error('play watcher 缺 pacer');

  let lastTick = 0;
  let wasWatching = false;
  let busy = false;
  const stats = {
    ticks: 0, shots: 0, gateBlocked: 0, gatePassed: 0, throttled: 0,
    modelCalls: 0, silent: 0, spoken: 0, errors: 0, lastGate: null,
  };

  function reset() {
    try { gate?.reset?.(); } catch { /* 忽略 */ }
    try { pacer?.reset?.(); } catch { /* 忽略 */ }
    stats.lastGate = null;
  }

  async function tick() {
    stats.ticks++;
    const rt = runtime;

    // 关 → reset，下次开不拿旧帧/旧额度比
    if (wasWatching && !rt.watching) reset();
    wasWatching = rt.watching;

    if (!rt.watching) return { skipped: 'off' };
    const t = now();
    if (t - lastTick < intervalMs) return { skipped: 'interval' };
    if (busy) return { skipped: 'busy' };
    busy = true;
    lastTick = t;

    try {
      const shot = await screenshot();
      if (!shot?.path) return { skipped: 'no-shot' };
      stats.shots++;

      // ① 帧差：画面没变就不问模型
      if (gate) {
        try {
          const g = gate.evaluate(await readPng(shot.path), t);
          stats.lastGate = { score: g.score, mode: g.mode, pass: g.pass };
          if (!g.pass) {
            stats.gateBlocked++;
            log('info', 'play', `帧差拦下[${g.mode}] 分=${g.score}：画面没变`);
            return { skipped: 'frame', gate: stats.lastGate };
          }
          stats.gatePassed++;
        } catch (err) {
          // 门控读图失败：退回原流程（宁可多问一句，不能哑掉）
          log('warn', 'play', `帧差失败，继续判定：${String(err?.message ?? err)}`);
        }
      }

      // ② 频控：挡在问模型之前，省 token
      const allow = pacer.allow(t);
      if (!allow.ok) {
        stats.throttled++;
        log('info', 'play', `频控拦下[${allow.reason}]：今日 ${pacer.state(t).count}/${pacer.state(t).cap} 次`);
        return { skipped: allow.reason };
      }

      // ③ 问模型一句解说
      const prompt = buildPrompt({ ocr: shot.text ?? '', game: rt.game ?? '' });
      stats.modelCalls++;
      const answer = await askBrain(prompt, {
        images: [shot.path],
        channel: 'play',
        session: 'play:watch',
        routeMode: 'chat_only',   // 只做短评，不让模型顺手调工具
      });

      // ④ SILENT 不出声、不计数；正常短评才 TTS + 记账
      const text = parse(answer);
      if (!text) {
        stats.silent++;
        log('info', 'play', '模型选择沉默：[SILENT]');
        return { skipped: 'silent' };
      }
      speak(text, { stream: false });
      pacer.record(t);
      stats.spoken++;
      log('info', 'play', `解说：${text}`);
      return { spoken: text };
    } catch (err) {
      stats.errors++;
      log('warn', 'play', `陪玩一轮失败：${String(err?.message ?? err)}`);
      return { error: String(err?.message ?? err) };
    } finally {
      busy = false;
    }
  }

  return Object.freeze({ tick, stats, reset });
}

export default makePlayWatcher;
