// 语音回放历史（2026-12-04）—— ↑↓ 翻历史时重播「当时响过的那段声音」。
//
// 两条并行数组：lines = 用户发过的话（老 sentLines 的语义不变），
// voices[i] = 这句话发出后真正播过的语音（可能有多条：她的回复 / 代说念的原话）。
// 语音按 turnId 归并：流式一句会切成 ~10 块 wav，同一次发声只占一个索引。
//
// 保留策略：文字 200 条、语音 200 条、24 小时，先到为准；每次合成（attach）都清一遍。
// 纯逻辑、不碰 Electron，方便单测（test/voice-history.test.mjs）。

export const VOICE_REL_RE = /^voice-dyn\/[A-Za-z0-9._-]+\.wav$/i;
export const SENT_HISTORY_MAX = 200;
export const VOICE_TTL_MS = 24 * 60 * 60 * 1000;

// 问句一律新生成：答案每次都可能不同，不能拿上次的音频糊弄。
export const isQuestionText = (text) => /^\s*[?？]/.test(String(text ?? ''));

const ATTACH_WINDOW_MS = 10 * 60 * 1000;   // 超过 10 分钟没发话 → 这次是她自己开口，不挂历史
const SAME_TURN_MS = 30 * 1000;            // 没 turnId 的老引擎：30 秒内的块算同一条

export function makeVoiceHistory({
  now = () => Date.now(),
  max = SENT_HISTORY_MAX,
  ttlMs = VOICE_TTL_MS,
} = {}) {
  const lines = [];    // { text, at }
  const voices = [];   // 与 lines 对齐：Array<Array<{index,turnId,text,files,at}>>
  let seq = 0;

  // 每次合成后自动刷新：先按时间淘汰，再按总条数淘汰。
  function prune() {
    const cutoff = now() - ttlMs;
    for (let i = 0; i < voices.length; i += 1) {
      voices[i] = voices[i].filter((v) => v.at > cutoff);
    }
    const flat = [];
    for (let i = 0; i < voices.length; i += 1) {
      for (const v of voices[i]) flat.push({ i, v });
    }
    flat.sort((a, b) => a.v.at - b.v.at);
    for (const { i, v } of flat.slice(0, Math.max(0, flat.length - max))) {
      const p = voices[i].indexOf(v);
      if (p >= 0) voices[i].splice(p, 1);
    }
  }

  return {
    /** 记一句发出去的话，返回它在 lines 里的下标（连续重复不新增行）。 */
    push(text) {
      const t = String(text ?? '').trim();
      if (!t) return -1;
      const at = now();
      const last = lines.length - 1;
      if (last >= 0 && lines[last].text === t) {
        lines[last].at = at;   // 重复发同一句：刷新挂载窗口，不刷屏
        prune();
        return last;
      }
      lines.push({ text: t, at });
      voices.push([]);
      if (lines.length > max) { lines.shift(); voices.shift(); }
      prune();
      return lines.length - 1;
    },

    /**
     * 一条 notice 带一块 wav → 挂到最近那句发出去的话上。
     * 返回挂上的语音条目（含 index），不该挂时返回 null。
     */
    attach(rel, { turnId = '', text = '', proactive = false, at = now() } = {}) {
      const file = String(rel ?? '');
      if (!VOICE_REL_RE.test(file) || proactive) return null;
      const li = lines.length - 1;
      if (li < 0 || at - lines[li].at > ATTACH_WINDOW_MS) return null;

      const tid = String(turnId ?? '');
      let v = tid ? voices[li].find((x) => x.turnId === tid) : null;
      if (!v && !tid) v = voices[li].find((x) => at - x.at <= SAME_TURN_MS);
      if (!v) {
        v = { index: ++seq, turnId: tid, text: String(text ?? ''), files: [], at };
        voices[li].push(v);
      }
      if (!v.files.includes(file)) v.files.push(file);
      v.at = at;
      prune();
      return v;
    },

    /** ↑↓ 的 histIdx（0 = 最近一条）→ 这条历史对应的语音条目数组。 */
    atHistIdx(idx) {
      const li = lines.length - 1 - Number(idx);
      if (!Number.isInteger(li) || li < 0 || li >= voices.length) return [];
      return voices[li].slice();
    },

    /**
     * 发送时复用判定：这句文字此前是否合成过可直接播放的语音。
     * 2026-12-04：交互从「翻到就播」改成「选中→发送→灵溪决定」，
     * 所以按文字找最近一次真实发声（同句多次取最新），命中即播旧音频，不再合成。
     * 问句（？开头）一律返回 null → 强制走中枢流式新生成。
     */
    findByText(text) {
      const t = String(text ?? '').trim();
      if (!t || isQuestionText(t)) return null;
      for (let li = lines.length - 1; li >= 0; li -= 1) {
        if (lines[li].text !== t) continue;
        const list = voices[li];
        if (!list?.length) continue;
        // 同句多次发声：只取最近一次（早先那次的声音不该被翻出来混播）
        let hit = null;
        for (const v of list) {
          if (v.files.some((f) => VOICE_REL_RE.test(f))) hit = v;
        }
        if (!hit) continue;
        const files = hit.files.filter((f) => VOICE_REL_RE.test(f));
        return { index: hit.index, text: hit.text || t, files: files.slice(), at: hit.at };
      }
      return null;
    },

    /** 全局语音索引 → 条目（重播口按索引查）。 */
    byIndex(index) {
      const n = Number(index);
      for (const list of voices) {
        const v = list.find((x) => x.index === n);
        if (v) return v;
      }
      return null;
    },

    /** 纯文字历史（老 sent:history 的返回值，不动）。 */
    history() { return lines.map((x) => x.text); },

    /** 给快捷栏 / 面板的并行快照：history[i] 对应 voices[i]。 */
    snapshot(limit = max) {
      const n = Math.max(0, Math.min(limit, lines.length));
      return {
        history: lines.slice(-n).map((x) => x.text),
        voices: voices.slice(-n).map((list) => list.map((x) => ({
          index: x.index, at: x.at, text: x.text, files: x.files.slice(),
        }))),
      };
    },

    size() { return lines.length; },
  };
}
