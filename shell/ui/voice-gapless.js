// 语音无缝播放引擎（Web Audio 采样级排程）—— 2026-11-27
//
// 为什么要换掉旧的逐块 new Audio()：
//   对比页把流式块拼成一个 wav 用单个 Audio 播 = 流畅；程序逐块 Audio 接力 = 顿。
//   根因在播放端：每块 new Audio + onended 事件 + await setSinkId 串接，事件延迟
//   和异步切换就是块间那一下顿。这里改成「一个 AudioContext + 多个 AudioBufferSourceNode」，
//   用 start(when) 把每块精确排在上一块的结束时刻，块首尾采样级相接，几乎没有 gap。
//
// 输出设备：AudioContext.setSinkId() 一次切到虚拟声卡（Electron 45 已验证可用）。
// 数据：渲染端 file:// 不能 fetch 本地文件，走 window.desk.readVoiceWav(rel) 读字节。
//
// 独立性：不碰 DOM。ctx / 数据源全部依赖注入，Node 里可直接 require 做单测。
// 降级：任何一步失败 → schedule() 返回 false，让调用方回退旧的逐块 Audio 路径。
(function (root) {
  'use strict';

  /**
   * 计算下一块的起播时刻（纯函数，可单测）。
   * @param {number} nextStart 游标：理想起播时刻（上一块的结束时刻）
   * @param {number} now       AudioContext.currentTime
   * @param {number} lead      最小提前量（秒），避免排在已过去的时刻
   * @returns {number} 实际起播时刻
   */
  function startAt(nextStart, now, lead) {
    const floor = now + lead;
    // 游标在未来（下一块提前排好）→ 用游标，块首尾精确相接；
    // 游标已过（本块迟到/解码慢）→ 立刻从 now+lead 起播，尽量少 gap。
    return nextStart > floor ? nextStart : floor;
  }

  /**
   * 创建无缝播放引擎。
   * @param {object} deps
   *   deps.createCtx()        -> AudioContext 构造器（懒建，注入以便测试）
   *   deps.readWav(rel)       -> Promise<ArrayBuffer|null>（读本地 wav 字节）
   *   deps.getSinkId()        -> string（当前选中的输出设备 id，空=系统默认）
   *   deps.getMonitorSinkId?() -> string|null（本地监听设备 id；null/undefined=不启用双路，
   *                              ''=启用且走系统默认，字符串=启用且切到该设备）
   *                              VB-CABLE 方案下主路送队友、这一路让本机也听到 TTS。
   *   deps.getTeamGain?()      -> number（队友那一路的线性增益倍数，默认 1）；
   *                              CABLE 模式没有 VM 的 B1 推子，队友音量靠它实现，本地监听路不受影响。
   *   deps.onWarn?(msg)        -> 可选，失败提示
   *   deps.onSinkResult?(r)    -> 可选，每次切输出设备的真实回执（试听要用）
   *   deps.onEnd?()            -> 排程的一批全部播完
   *   deps.lead?               -> 首块/迟到块的最小提前量（秒），默认 0.01
   */
  function createGapless(deps) {
    const createCtx = deps.createCtx;
    const readWav = deps.readWav;
    const getSinkId = deps.getSinkId || (() => '');
    const getMonitorSinkId = deps.getMonitorSinkId || (() => null);  // null = 不启用双路（VM/普通模式）
    const getTeamGain = deps.getTeamGain || (() => 1);                // 队友路增益，CABLE 模式用
    const onWarn = deps.onWarn || (() => {});
    const onSinkResult = deps.onSinkResult || (() => {});
    const onEnd = deps.onEnd || (() => {});
    const lead = Number.isFinite(deps.lead) ? deps.lead : 0.01;

    let ctx = null;
    let sinkApplied = '';        // 已经切到的设备 id
    let nextStart = 0;           // 排程游标（AudioContext 时间轴）
    let gen = 0;                 // 代际：打断时 ++，在途任务据此作废
    const sources = new Set();   // 已排程的 source，供 stop 精确掐断
    const gains = new Map();     // source → gain：stop 时 onended 被置空，得在这里补 disconnect 防节点泄漏
    let endTimer = null;
    // 灵溪静音总闸：所有块 gain 先汇到 masterGain 再进 destination。
    // 切静音只改这一个节点 —— 已经排好的块也立刻静音/恢复，不用逐块改已经排程的淡变 AudioParam。
    let masterGain = null;
    let masterValue = 1;

    // —— 第二路：本地监听（VB-CABLE 方案下队友从 CABLE Output 听、自己从系统扬声器听）——
    // 两个 AudioContext 不能共用一个 AudioBuffer 实例？可以：decodeAudioData 得到的 AudioBuffer
    // 能跨 ctx 复用（同一份 PCM）。所以只 decode 一次，两路各建 BufferSource + Gain 排程。
    let monitorCtx = null;
    let monitorMasterGain = null;
    let monitorSinkApplied = '';
    let monitorNextStart = 0;
    const monitorSources = new Set();
    const monitorGains = new Map();

    function ensureCtx() {
      if (ctx) return ctx;
      const Ctor = createCtx();
      if (!Ctor) return null;
      ctx = new Ctor();
      try {
        masterGain = ctx.createGain();
        masterGain.gain.value = masterValue;
        masterGain.connect(ctx.destination);
      } catch { masterGain = null; }   // mock / 老浏览器：退回直连 destination
      return ctx;
    }

    function ensureMonitorCtx() {
      if (monitorCtx) return monitorCtx;
      const Ctor = createCtx();
      if (!Ctor) return null;
      monitorCtx = new Ctor();
      try {
        monitorMasterGain = monitorCtx.createGain();
        monitorMasterGain.gain.value = masterValue;
        monitorMasterGain.connect(monitorCtx.destination);
      } catch { monitorMasterGain = null; }
      return monitorCtx;
    }

    /** 本地监听路切设备（独立 ctx 独立 setSinkId；失败不阻断，仍走系统默认） */
    async function applyMonitorSink() {
      const c = ensureMonitorCtx();
      if (!c) return false;
      if (c.state === 'suspended') { try { await c.resume(); } catch { /* 等手势 */ } }
      const want = getMonitorSinkId();
      if (want === '') { monitorSinkApplied = ''; return true; }  // 明确走系统默认
      if (want === monitorSinkApplied) return true;
      if (typeof c.setSinkId !== 'function') return true;         // 不支持就走默认
      try {
        await c.setSinkId(want);
        monitorSinkApplied = (c.sinkId === want) ? want : '';
      } catch { monitorSinkApplied = ''; }
      return true;   // 切失败不阻断播报
    }

    async function applySink() {
      const c = ensureCtx();
      if (!c) return false;
      // 自动播放策略：挂起状态先 resume（按住 F3、点按钮等手势后一般已解锁）
      if (c.state === 'suspended') { try { await c.resume(); } catch { /* 等下一次手势 */ } }
      const want = getSinkId();
      // 没选设备 = 明确走系统默认，也算一次有效回执（试听要能区分「默认」和「切失败」）
      if (!want) {
        onSinkResult({ ok: true, default: true, want: '', got: String(c.sinkId || 'default') });
        return true;
      }
      // 已经切过就不再重复 setSinkId；但试听仍要拿到回执。
      if (want === sinkApplied) {
        onSinkResult({ ok: true, want, got: c.sinkId });
        return true;
      }
      if (typeof c.setSinkId !== 'function') {
        const err = '浏览器不支持 setSinkId（现在走系统默认）';
        sinkApplied = '';
        onSinkResult({ ok: false, want, got: String(c.sinkId || 'default'), err });
        onWarn(err);
        return true;   // 切设备失败不阻断正常播报；试听会据回执报错
      }
      try {
        await c.setSinkId(want);
        if (c.sinkId === want) {
          sinkApplied = want;
          onSinkResult({ ok: true, want, got: c.sinkId });
        } else {
          const err = '语音没切到虚拟声卡（现在走系统默认）';
          sinkApplied = '';
          onSinkResult({ ok: false, want, got: String(c.sinkId || 'default'), err });
          onWarn(err);
        }
      } catch (e) {
        const err = e?.message || e?.name || 'setSinkId 失败（现在走系统默认）';
        sinkApplied = '';
        onSinkResult({ ok: false, want, got: String(c.sinkId || 'default'), err });
        onWarn(err);
      }
      return true;   // 切设备失败不阻断正常播报；试听会据回执报错
    }

    /** 用户改了输出设备：下次排程重新切一次（两路都失效） */
    function invalidateSink() { sinkApplied = ''; monitorSinkApplied = ''; }

    function clearEndTimer() {
      if (endTimer) { clearTimeout(endTimer); endTimer = null; }
    }

    function armEndTimer(myGen) {
      clearEndTimer();
      // 留 250ms 兜底：中枢可能还在落盘后续块，别在块间误报 idle
      endTimer = setTimeout(() => {
        endTimer = null;
        if (sources.size === 0 && gen === myGen) onEnd();
      }, 250);
    }

    /**
     * 把一个块排进时间轴。成功返回 true；任何失败返回 false（让调用方回退旧路径）。
     * 用 promise 链串行化：中枢逐块 emit，必须按调用顺序 decode+排程，不能并发抢游标。
     */
    let chain = Promise.resolve(true);
    function schedule(rel, volume = 0.85) {
      // 必须在调用瞬间捕获 gen：等 promise 链执行才捕获的话，中途 stop() 已把 gen++，
      // 会拿到新 gen 导致「打断作废」判定失效（实测踩到）。
      const myGen = gen;
      const job = chain.then(() => _doSchedule(rel, volume, myGen)).catch(() => false);
      chain = job.then(() => true, () => true);   // 上一个失败不影响后续块
      return job;
    }

    async function _doSchedule(rel, volume, myGen) {
      clearEndTimer();
      let c;
      try {
        c = ensureCtx();
        if (!c) return false;
        await applySink();
        if (myGen !== gen) return true;   // 期间被打断，丢弃这一块（算受理，不回退）

        const bytes = await readWav(rel);
        if (!bytes) return false;         // 读不到 → 回退旧路径（它用 <audio src> 自己加载）
        if (myGen !== gen) return true;

        const buf = await c.decodeAudioData(bytes);
        if (myGen !== gen) return true;

        const when = startAt(nextStart, c.currentTime, lead);
        // 诊断：块是否按游标精确相接（真实壳日志可见）
        console.log('[gapless] sched', rel.split('/').pop(), 'dur=' + buf.duration.toFixed(3), 'when=' + when.toFixed(3), 'cursor=' + nextStart.toFixed(3));
        const src = c.createBufferSource();
        const gain = c.createGain();
        const baseVol = Number.isFinite(volume) ? volume : 0.85;
        // 主路 = 队友听到的那一路：CABLE 模式下乘队友音量（dB→线性），VM 模式 getTeamGain()=1 不受影响。
        // 本地监听路用 baseVol，不带队友增益——对应 VM 时代「只调 B1、不碰 A1 本地监听」的语义。
        const teamMul = getTeamGain();
        const vol = Math.max(0, Math.min(4, baseVol * (Number.isFinite(teamMul) ? teamMul : 1)));
        // 【2026-12-01 爆音修复】TTS 每块是独立合成的语音片段，首尾采样不为 0。
        // 原来 gain 全程常数 = 块边界硬切，波形跳变经 VoiceMeeter 虚拟声卡放大成 click/爆音
        // （队友从 B1 听到的正是这种"电音爆音"）。改成每块首尾 8ms 淡入淡出，拼接点 0→0。
        // 短块按比例缩短淡变，最长不超过块长的 1/4，避免整块被淡没。
        const g = gain.gain;
        if (typeof g.setValueAtTime === 'function' && typeof g.linearRampToValueAtTime === 'function' && buf.duration > 0) {
          // 只要时长>0 就淡变：单字/语气词短块（如 0.02s 的「嗯」）也会硬切爆音，
          // 淡变上限取块长 1/4，短块自动按比例缩短，不会把整块淡没。
          const fade = Math.min(0.008, buf.duration / 4);
          g.setValueAtTime(0, when);
          g.linearRampToValueAtTime(vol, when + fade);
          g.setValueAtTime(vol, when + buf.duration - fade);
          g.linearRampToValueAtTime(0, when + buf.duration);
        } else {
          // mock / 老浏览器没有 AudioParam 排程接口：退回常数增益，不影响出声。
          g.value = vol;
        }
        src.buffer = buf;
        src.connect(gain);
        gain.connect(masterGain || c.destination);

        sources.add(src);
        gains.set(src, { gain, ctx: c });
        nextStart = when + buf.duration;   // 游标推到本块结束，下一块精确接上

        src.onended = () => {
          sources.delete(src);
          gains.delete(src);
          try { src.disconnect(); gain.disconnect(); } catch { /* 已释放 */ }
          if (sources.size === 0 && monitorSources.size === 0 && gen === myGen) armEndTimer(myGen);
        };
        src.start(when);

        // —— 第二路：本地监听 ——
        // 只有显式注入 getMonitorSinkId（VB-CABLE 队友模式）才排；普通模式/VM 模式完全不走这里，
        // 老单测没注入 → 默认 null → 行为与改造前逐字一致。
        const monitorWant = getMonitorSinkId();
        if (monitorWant !== null && monitorWant !== undefined) {
          const mc = await ensureMonitorCtx();
          if (mc) {
            await applyMonitorSink();
            if (myGen !== gen) return true;
            const mwhen = startAt(monitorNextStart, mc.currentTime, lead);
            const msrc = mc.createBufferSource();
            const mgain = mc.createGain();
            const mg = mgain.gain;
            if (typeof mg.setValueAtTime === 'function' && typeof mg.linearRampToValueAtTime === 'function' && buf.duration > 0) {
              const fade = Math.min(0.008, buf.duration / 4);
              mg.setValueAtTime(0, mwhen);
              mg.linearRampToValueAtTime(baseVol, mwhen + fade);
              mg.setValueAtTime(baseVol, mwhen + buf.duration - fade);
              mg.linearRampToValueAtTime(0, mwhen + buf.duration);
            } else {
              mg.value = baseVol;
            }
            msrc.buffer = buf;   // 与主路复用同一份解码结果
            msrc.connect(mgain);
            mgain.connect(monitorMasterGain || mc.destination);
            monitorSources.add(msrc);
            monitorGains.set(msrc, { gain: mgain, ctx: mc });
            monitorNextStart = mwhen + buf.duration;
            msrc.onended = () => {
              monitorSources.delete(msrc);
              monitorGains.delete(msrc);
              try { msrc.disconnect(); mgain.disconnect(); } catch { /* 已释放 */ }
              if (sources.size === 0 && monitorSources.size === 0 && gen === myGen) armEndTimer(myGen);
            };
            msrc.start(mwhen);
          }
        }
        return true;
      } catch {
        // 解码/排程失败：若已排进时间轴的块还在，就别回退（否则双份声音）；
        // 一块都没排成才回退旧路径。
        return sources.size > 0;
      }
    }

    /** 打断：停掉所有已排程块、清游标、作废水在途任务。 */
    function stop() {
      gen++;
      clearEndTimer();
      nextStart = 0;
      for (const s of sources) {
        try { s.onended = null; s.stop(); } catch { /* 已播完 */ }
      }
      // onended 被置空了，它里面的 gain.disconnect() 不会跑；在这里补上，
      // 并取消还没生效的 ramp 自动化，避免反复打断时 GainNode 在 destination 上堆积。
      for (const [s, { gain, ctx: c }] of gains) {
        try { gain.gain.cancelScheduledValues?.(c.currentTime); } catch { /* 忽略 */ }
        try { s.disconnect(); gain.disconnect(); } catch { /* 已释放 */ }
      }
      gains.clear();
      sources.clear();
      // 第二路同样精确掐断 + 补 disconnect（onended 被置空了）
      for (const s of monitorSources) {
        try { s.onended = null; s.stop(); } catch { /* 已播完 */ }
      }
      for (const [s, { gain, ctx: c }] of monitorGains) {
        try { gain.gain.cancelScheduledValues?.(c.currentTime); } catch { /* 忽略 */ }
        try { s.disconnect(); gain.disconnect(); } catch { /* 已释放 */ }
      }
      monitorGains.clear();
      monitorSources.clear();
      monitorNextStart = 0;
    }

    function state() {
      return {
        hasCtx: !!ctx, sinkApplied, nextStart, gen, sources: sources.size,
        monitor: { hasCtx: !!monitorCtx, sinkApplied: monitorSinkApplied, nextStart: monitorNextStart, sources: monitorSources.size },
      };
    }

    /**
     * 灵溪静音总闸：0 = 音量归零（不是停播），1 = 恢复。
     * 已排程的块和之后新排的块都跟着变，队列/打断/播完回调一概不动。
     */
    function setMasterGain(v) {
      masterValue = Math.max(0, Math.min(1, Number(v) || 0));
      for (const [node, c] of [[masterGain, ctx], [monitorMasterGain, monitorCtx]]) {
        if (!node || !c) continue;
        try {
          const now = c.currentTime;
          if (typeof node.gain.setTargetAtTime === 'function') node.gain.setTargetAtTime(masterValue, now, 0.006);
          else node.gain.value = masterValue;
        } catch { try { node.gain.value = masterValue; } catch { /* 已释放 */ } }
      }
    }

    return { schedule, stop, invalidateSink, state, setMasterGain };
  }

  root.VoiceGapless = { createGapless, startAt };
})(typeof window !== 'undefined' ? window : globalThis);

if (typeof module !== 'undefined' && module.exports) module.exports = globalThis.VoiceGapless;
