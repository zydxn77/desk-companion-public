// 团本/陪玩看图循环的可注入实现 —— 2026-12-05
//
// 做什么：把原来内联在 hub/index.js 的看图循环抽成模块，在「截图之后、判定之前」
//         插一道帧差门控：画面没变就跳过规则匹配和模型调用（省 token、省 OCR/取色）。
// 不做什么：不碰键鼠、不碰网络实现、不自己起定时器；依赖全部注入，便于单测。
//
// 安全线沿用原循环：只读屏幕 + 说话。门控失败一律退回原流程（宁可多问，不可漏报）。
// watching 从开变关会 reset 门控，下次重开不拿旧帧比。

import { readFile } from 'node:fs/promises';

/**
 * makeRaidWatchLoop({...}) → { tick, stats, resetGate }
 * 依赖：
 *   raider     makeRaider 实例（runtime / beginTick / endTick / load / prompt / commitCue / decide）
 *   screenshot async () => { path, text? } —— 现有 desktop.screenshot()
 *   makeProbe  (path) => probe —— 现有 makeRaidProbe
 *   scan       async ({cues, ocr, probe, now}) => hit|null —— 现有 scanCues
 *   askBrain   async (prompt, opts) => string —— 现有 registry.askBrain
 *   speak      (text, opts) => void —— 现有 speakAloud
 *   gate       makeFrameGate 实例；null 表示不启用门控
 *   now        时钟注入，便于单测
 *   log        (level, tag, msg) => void
 *   readPng    可选，(path) => Buffer，默认 readFile
 */
export function makeRaidWatchLoop({
  raider,
  screenshot,
  makeProbe,
  scan,
  askBrain,
  speak,
  gate = null,
  enabled = true,
  now = () => Date.now(),
  log = () => {},
  readPng = (p) => readFile(p),
} = {}) {
  if (!raider || typeof raider.load !== 'function' || typeof raider.beginTick !== 'function') throw new Error('raid watch loop 缺 raider');
  if (typeof screenshot !== 'function' || typeof scan !== 'function') throw new Error('raid watch loop 缺 screenshot/scan');

  let lastTick = 0;
  let wasWatching = false;
  const stats = {
    ticks: 0, shots: 0, gateBlocked: 0, gatePassed: 0, gateErrors: 0,
    ruleHits: 0, modelCalls: 0, modelHits: 0, errors: 0,
    lastGate: null,
  };

  function resetGate() {
    try { gate?.reset?.(); } catch { /* 忽略 */ }
    stats.lastGate = null;
  }

  /** 跑一轮。返回 { skipped?:string, hit? }，不抛异常。 */
  async function tick() {
    stats.ticks++;
    const rt = raider.runtime;

    // 关 → 开 是新一轮，清掉旧基线，避免拿上次关掉前的画面比
    if (wasWatching && !rt.watching) resetGate();
    wasWatching = rt.watching;

    if (!rt.watching || !rt.bossId) return { skipped: 'off' };
    const t = now();
    if (t - lastTick < rt.intervalMs) return { skipped: 'interval' };
    if (!raider.beginTick()) return { skipped: 'busy' };
    lastTick = t;

    try {
      const shot = await screenshot();
      if (!shot?.path) return { skipped: 'no-shot' };
      stats.shots++;
      const ocr = String(shot.text ?? '');

      // —— 帧差门控：画面没变就不 OCR/不查规则/不问模型 ——
      if (enabled && gate) {
        try {
          const buf = await readPng(shot.path);
          const g = gate.evaluate(buf, t);
          stats.lastGate = { score: g.score, mode: g.mode, pass: g.pass, accumulated: g.accumulated };
          if (!g.pass) {
            stats.gateBlocked++;
            log('info', 'raid', `帧差拦下[${g.mode}] 分=${g.score}：画面没变，跳过判定`);
            return { skipped: 'frame', gate: stats.lastGate };
          }
          stats.gatePassed++;
          log('info', 'raid', `帧差放行[${g.mode}] 分=${g.score}：开始判定`);
        } catch (err) {
          // 门控自身失败不能挡住原有看图链路：退回原行为
          stats.gateErrors++;
          log('warn', 'raid', `帧差失败，退回原流程：${String(err?.message ?? err)}`);
        }
      }

      const archive = await raider.load(rt.bossId);
      const cues = archive?.cues ?? [];

      // ① DBM 式确定性检测：OCR 关键词 → 取色 → 模板。命中就喊，零 token。
      const hit = await scan({ cues, ocr, probe: makeProbe(shot.path), now: t });
      if (hit) {
        const cue = raider.commitCue(hit.cue);   // 同一条冷却内不重复喊
        if (cue) {
          stats.ruleHits++;
          log('info', 'raid', `规则命中[${hit.layer}]：${cue.name} → ${cue.say}`);
          speak(cue.say, { stream: true });
          return { hit: cue, layer: hit.layer };
        }
        return { skipped: 'cooldown' };
      }

      // ② 规则没中，才退回模型（只有还留着 hint 的机制需要它）
      const needsModel = cues.some((c) => c.enabled !== false && !(c.match ?? []).length && !c.color && !c.image);
      if (!needsModel) return { skipped: 'no-model-needed' };
      const prompt = await raider.prompt({ ocr });
      if (!prompt) return { skipped: 'no-prompt' };
      stats.modelCalls++;
      const answer = await askBrain(prompt, {
        images: [shot.path],
        channel: 'raid',
        session: 'raid:watch',
        routeMode: 'chat_only',   // 只做选择题，不让模型顺手调工具
      });
      const cue = await raider.decide({ answer, ocr });
      if (cue) {
        stats.modelHits++;
        log('info', 'raid', `模型命中：${cue.name} → ${cue.say}`);
        speak(cue.say, { stream: true });
        return { hit: cue, layer: 'model' };
      }
      return { skipped: 'no-hit' };
    } catch (err) {
      stats.errors++;
      log('warn', 'raid', `看图一轮失败：${String(err?.message ?? err)}`);
      return { error: String(err?.message ?? err) };
    } finally {
      raider.endTick();
    }
  }

  return Object.freeze({ tick, stats, resetGate });
}

export default makeRaidWatchLoop;
