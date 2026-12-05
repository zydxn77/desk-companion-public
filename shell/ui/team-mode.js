// 队友模式（2026-11-29）—— 一键让灵溪在 游戏 / QQ 电话 / 微信电话 里替你说话。
// 【2026-12-01 方案反转：TTS 走 AUX，游戏/系统声走 VAIO】
//   问题：原来 TTS 和游戏声都进「Voicemeeter Input」(VAIO)，VM 分不出谁是谁，
//         字幕采 B2 时要么收不到游戏声、要么把 TTS 转成了文字。
//   解法：让两者走不同的虚拟输入条带——
//     - 游戏声音（游戏自己的设置里输出设备选 Voicemeeter Input）→ VAIO 条带
//       Banana Strip[3] / Potato Strip[5]：A1=自己听、B1=0(不给队友)、B2=1(给字幕)。
//     - 灵溪 TTS（App 语音输出切到 Voicemeeter AUX Input）→ AUX 条带
//       Banana Strip[4] / Potato Strip[6]：A1=自己听、B1=1(给队友)、B2=0(不进字幕)。
//   Windows 系统默认扬声器保持 Realtek 不动（电脑上其他人照常用），字幕采 Out B2 只收游戏声。
//   标准版没有 AUX/B2：保持老行为（VAIO 0-2 全开 A1+B1，字幕靠 onSpeak 屏蔽）。
//
// 这个文件只放「状态判断 / 目标值」纯逻辑，方便单测（window.TeamMode）。
// DOM / IPC / 设备枚举都在 app.js 里做 —— 这里不碰浏览器 API。
(function (root) {
  'use strict';

  // 版本探测在 tools/vm_route.py 的 detect 里（VBVMR_GetVoicemeeterType）。
  //   官方 strip 布局：basic 3 条(2 物理+1 虚拟)、banana 5 条(3+2)、potato 8 条(5+3)。
  //   basic（标准版）：VAIO=Strip[2]，没有 AUX/B2。全开 0-2 覆盖所有输入（老行为）。
  //   banana：VAIO=Strip[3]、AUX=Strip[4]；游戏声走 VAIO、TTS 走 AUX，有 B2。
  //   potato：VAIO=Strip[5]、AUX=Strip[6]、VAIO3=Strip[7]；游戏声走 VAIO、TTS 走 AUX，有 B2。
  // 隔离关键（2026-12-01 反转）：
  //   - 游戏声所在的 VAIO 条：B1=0（不串给队友）、B2=1（给字幕采）；
  //   - TTS 所在的 AUX 条：B1=1（给队友）、B2=0（不漏进字幕）。
  // 系统默认扬声器保持 Realtek，不动；只在游戏/App 里各自选对应虚拟设备。
  const EDITIONS = {
    basic: { strips: [0, 1, 2], auxStrip: null, captionBus: '', clearB2: false },
    banana: { strips: [3], auxStrip: 4, captionBus: 'B2', clearB2: true },
    potato: { strips: [5], auxStrip: 6, captionBus: 'B2', clearB2: true },
  };
  // 默认（也是本机标准版）行为：保持原样，老调用方与老测试不受影响。
  const STRIPS = EDITIONS.basic.strips;
  function routesFor(edition) {
    const e = EDITIONS[edition] ? edition : 'basic';
    const cfg = EDITIONS[e];
    const strips = cfg.strips;
    const keys = [];
    const on = {};
    const off = {};
    // VAIO 条（游戏声音，游戏内输出设备 = Voicemeeter Input）：
    //   标准版没有 B2：老行为，A1=自己听、B1=给队友；
    //   Banana/Potato：A1=自己听、B1=0(不给队友)、B2=1(给字幕采)。
    for (const n of strips) {
      keys.push(`Strip[${n}].A1`, `Strip[${n}].B1`);
      if (cfg.clearB2) keys.push(`Strip[${n}].B2`);
      on[`Strip[${n}].A1`] = 1;
      on[`Strip[${n}].B1`] = cfg.clearB2 ? 0 : 1;
      if (cfg.clearB2) on[`Strip[${n}].B2`] = 1;
      off[`Strip[${n}].A1`] = 1;    // 兜底保住外放
      off[`Strip[${n}].B1`] = 0;
      if (cfg.clearB2) off[`Strip[${n}].B2`] = 0;
    }
    // AUX 条（灵溪 TTS，App 语音输出 = Voicemeeter AUX Input）：
    //   A1=自己听、B1=给队友、B2=0(不漏进字幕)。
    const auxStrip = cfg.auxStrip;
    if (auxStrip != null) {
      keys.push(`Strip[${auxStrip}].A1`, `Strip[${auxStrip}].B1`, `Strip[${auxStrip}].B2`);
      on[`Strip[${auxStrip}].A1`] = 1;
      on[`Strip[${auxStrip}].B1`] = 1;
      on[`Strip[${auxStrip}].B2`] = 0;
      off[`Strip[${auxStrip}].A1`] = 1;
      off[`Strip[${auxStrip}].B1`] = 0;
      off[`Strip[${auxStrip}].B2`] = 0;
    }
    return { edition: e, strips, auxStrip, ROUTE_KEYS: keys, ROUTE_ON: on, ROUTE_OFF: off, captionBus: cfg.captionBus };
  }
  const ROUTE_KEYS = routesFor('basic').ROUTE_KEYS;
  const ROUTE_ON = routesFor('basic').ROUTE_ON;
  const ROUTE_OFF = routesFor('basic').ROUTE_OFF;

  // 关闭时按「进入前的实际值」还原，不用默认目标值 —— 用户原来的路由不该被猜。
  // A1 一律保底为 1（本地外放出口，关掉队友后仍要有声音）；B1 按快照还原。
  function routeFromSnapshot(s, keys) {
    if (!s || typeof s !== 'object') return {};
    const out = {};
    const ks = Array.isArray(keys) && keys.length ? keys : ROUTE_KEYS;
    for (const k of ks) {
      if (typeof s[k] === 'number') out[k] = s[k];
    }
    // A1 一律保底 1（本地外放出口，关掉队友后仍要有声音）；用传入 keys 对应的 strip。
    for (const k of ks) if (/\.A1$/.test(k)) out[k] = 1;
    return out;
  }

  // 语音输出设备（灵溪 TTS）：
  //   标准版 →「Voicemeeter Input」(VAIO，Strip[2])；
  //   Banana/Potato →「Voicemeeter AUX Input」(AUX)，与游戏声(VAIO)分开，字幕才不会把 TTS 转成文字。
  // 旧驱动的「In 1」保留作兼容兜底；VAIO3 一律排除。
  function pickTeamSink(devices, edition) {
    const outs = (devices || []).filter((d) => d && d.kind === 'audiooutput');
    const isVaio3 = (label) => /vaio\s*3/i.test(label || '');
    const wantAux = edition === 'banana' || edition === 'potato';
    const labelRe = wantAux
      ? /voicemeeter\s+aux\s+input\b/i
      : /voicemeeter\s+input\b/i;
    const primary = outs.find((d) => labelRe.test(d.label || '') && !isVaio3(d.label));
    if (primary) return { id: primary.deviceId || '', label: primary.label || '' };
    // 标准版（VAIO）：旧驱动回退到「Voicemeeter In 1」。
    if (!wantAux) {
      const legacy = outs.find((d) => /voicemeeter\s*in\s*1\b/i.test(d.label || '')
        && !isVaio3(d.label) && !/in\s*[2-5]\b/i.test(d.label || ''));
      return { id: legacy?.deviceId || '', label: legacy?.label || '' };
    }
    // AUX 模式：绝不回退到 VAIO / In 1 —— 那样 TTS 会落进 VAIO(B1=0/B2=1)，
    // 队友听不到、字幕却把 TTS 转成文字，正是这次要修的 bug。返回空让 app.js 报错中止。
    return { id: '', label: '' };
  }

  // 兼容旧名字：pickVaioSink 固定选 VAIO（游戏声设备识别用），pickAuxSink 固定选 AUX（TTS）。
  const pickVaioSink = (devices) => pickTeamSink(devices, 'basic');
  const pickAuxSink = (devices) => pickTeamSink(devices, 'banana');

  // 【2026-12-01 VB-CABLE 方案】队友语音不经过 VoiceMeeter：
  //   VB-CABLE 是纯驱动（装一次常在、不用拉起任何程序），系统里出现一对设备：
  //     CABLE Input  = 播放端，App 把 TTS 用 setSinkId 送进去；
  //     CABLE Output = 录音端，游戏/语音软件把它当麦克风选上，就听到 TTS。
  //   与 VM 不同，CABLE 没有 A1/B1/B2 总线，本地监听要靠播放端双路输出（见 voice-gapless）。
  // 只认播放端的 CABLE Input，排除 CABLE Output（录音端）与 VB-Audio 其它设备（VAIO/AUX/In N）。
  const CABLE_IN_RE = /^cable\s*input\b/i;
  function pickCableSink(devices) {
    const outs = (devices || []).filter((d) => d && d.kind === 'audiooutput');
    const hit = outs.find((d) => CABLE_IN_RE.test((d.label || '').trim()));
    return hit ? { id: hit.deviceId || '', label: hit.label || '' } : { id: '', label: '' };
  }
  // 游戏/语音软件要选的麦克风设备（CABLE Output），仅用于提示文案，不做 setSinkId。
  const CABLE_OUT_RE = /^cable\s*output\b/i;
  function pickCableMic(devices) {
    const ins = (devices || []).filter((d) => d && d.kind === 'audioinput');
    const hit = ins.find((d) => CABLE_OUT_RE.test((d.label || '').trim()));
    return hit ? { id: hit.deviceId || '', label: hit.label || '' } : { id: '', label: '' };
  }

  // 【2026-12-01 队友模式「关键命令」】平时打字原样念给队友；
  // 以命令前缀开头则改走大脑：问一句 → 她想好答案 → 自动 TTS 念给队友（AUX→B1）。
  // 前缀固定为 "?" / "？"（问号）—— 打字快、不跟正常说话撞、语义直观「问她」。
  // 返回 { ask: true, question } 表示走大脑；{ ask: false } 表示原样念。
  const ASK_PREFIX_RE = /^\s*[?？]\s*/;
  function parseTeamAsk(text, enabled) {
    const s = String(text ?? '');
    if (!enabled) return { ask: false, question: '' };
    const m = s.match(ASK_PREFIX_RE);
    if (!m) return { ask: false, question: '' };
    const question = s.slice(m[0].length).trim();
    return { ask: true, question };
  }

  // 进入前把要改的两样存成快照，关掉时逐个还原（不猜用户原来的设置）。
  // 代说按钮与队友模式已解耦：快照里不再存/还原 speakMode。
  function makeSnapshot(s, keys) {
    const snap = {
      voiceSinkId: s.voiceSinkId ?? '',
      voiceSinkLabel: s.voiceSinkLabel ?? '',
      vmEdition: s.vmEdition || 'basic',
    };
    const ks = Array.isArray(keys) && keys.length ? keys : ROUTE_KEYS;
    for (const k of ks) snap[k] = typeof s[k] === 'number' ? s[k] : 0;
    return snap;
  }

  // 快照是否值得存（全空也要能正确还原成「系统默认」）
  function validSnapshot(s) {
    return !!s && typeof s === 'object' && Object.prototype.hasOwnProperty.call(s, 'voiceSinkId');
  }

  root.TeamMode = {
    STRIPS, ROUTE_KEYS, ROUTE_ON, ROUTE_OFF, EDITIONS, routesFor,
    pickTeamSink, pickVaioSink, pickAuxSink, pickCableSink, pickCableMic,
    makeSnapshot, validSnapshot, routeFromSnapshot,
    parseTeamAsk,
  };
})(typeof window !== 'undefined' ? window : globalThis);

if (typeof module !== 'undefined' && module.exports) module.exports = globalThis.TeamMode;
