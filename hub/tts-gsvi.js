// GSVI（GPT-SoVITS）合成 —— 让桌面灵溪用自己的音色说话。
//
// 两套后台服务（同在 J:\gsvi游戏语音\GSVI，按音色分流）：
//   参考音克隆 → api.py@9881  POST /               { refer_wav_path, prompt_text, ... } → 直接回 wav 字节
//   模型音色   → gsvi.py@9880 POST /infer_single   { model_name, ... }                  → { msg, audio_url }
// 2026-11-25：api.py 的 /set_model 加载不了 v4 LoRA 权重（SynthesizerTrn 缺 cfm 属性），
// 所以模型音色改走 gsvi.py 原生接口——它按 model_name 直接加载 models/v4/<名字>/ 的权重。
//
// 产物落到 shell/assets/sounds/voice-dyn/（同源，渲染端才放得出来）。
// 2026-12-04：保留窗口与 ↑↓ 回放历史对齐 —— 200 条 / 24 小时，先到为准。
import fs from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { isGameOn } from './game-state.js';
import { drain } from './core/http-drain.js';
import { pickSceneVoice } from './core/tts/scene-voice.js';
import { normalizeForSpeech } from './core/tts/speech-text.js';

const KEEP_MAX = 2400;        // 200 条语音 × ~12 块（流式一句拆 ~10 块），总量上限防磁盘涨
const KEEP_AGE_MS = 24 * 60 * 60 * 1000;  // 与 shell/voice-history.js 的 24 小时回放窗口对齐

/** 32kHz 单声道 int16 的 wav 头（流式分块落盘用） */
function wavHeader(dataLen, sr = 32000) {
  const h = Buffer.alloc(44);
  h.write('RIFF', 0); h.writeUInt32LE(36 + dataLen, 4); h.write('WAVE', 8);
  h.write('fmt ', 12); h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22);
  h.writeUInt32LE(sr, 24); h.writeUInt32LE(sr * 2, 28); h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34);
  h.write('data', 36); h.writeUInt32LE(dataLen, 40);
  return h;
}

export function createGsvi({ config, appRoot, log }) {
  const cfg = config ?? {};
  const enabled = cfg.enabled !== false;
  // 2026-11-27 多音色：读服务端同一份 voices.json，拿到可切换的音色 id 清单。
  // 合成时把这些 id 通过请求体 voice 字段传给 GSV-Lite，服务端据此选权重；
  // 非音色 id（老 V4 模型名）仍按原逻辑走 modelService。
  const voicesFile = path.join(appRoot, 'vendor', 'gsvlite-models', 'voices.json');
  const voicesDir = path.dirname(voicesFile);
  // 2026-12-03：liteVoiceIds = 内部全部可用音色（自动场景判断要用隐藏的 18 条）；
  // menuVoiceIds = 菜单里给用户选的（隐藏项不列）。两者同源，别混用。
  let liteVoiceIds = [];
  let menuVoiceIds = [];
  // 2026-12-03：音色可自带参考音（自训模型要配它训练时的那句参考音+逐字稿）。
  // 切音色时一起换，否则仍用 chun 的参考音 → 权重换了但声音不像。
  const voiceRefs = {};
  // 2026-12-03 添加音色：清单可在运行时变更（hub/addVoice 写完 voices.json 后调这里）。
  // 启动时读一次 → 抽成函数，重复调用原地更新两个容器，闭包里的 pickRef/listVoices 自然吃到新值。
  function reloadVoices() {
    let raw;
    try { raw = JSON.parse(readFileSync(voicesFile, 'utf8')); }
    catch { return { ok: false, error: '音色清单读不到' }; }
    const ids = Object.keys(raw).filter((k) => !k.startsWith('_') && raw[k]?.gpt && raw[k]?.sovits);
    for (const k of Object.keys(voiceRefs)) delete voiceRefs[k];
    for (const id of ids) {
      const r = raw[id]?.reference;
      if (!r?.wav) continue;
      voiceRefs[id] = {
        wav: path.isAbsolute(r.wav) ? r.wav : path.join(voicesDir, r.wav),
        promptText: String(r.promptText ?? ''),
        promptLanguage: String(r.promptLanguage ?? 'zh'),
      };
    }
    liteVoiceIds = ids;
    // 场景音色已合并成菜单里的一个「自动场景」入口：其余 18 条只在内部按文本自动挑。
    menuVoiceIds = ids.filter((id) => !raw[id]?.hiddenInMenu);
    return { ok: true, ids, menuIds: menuVoiceIds };
  }
  reloadVoices();   // 启动时装载（读不到就退回单音色，voice 字段不传，服务端用默认）
  const baseUrl = String(cfg.baseUrl ?? 'http://127.0.0.1:9880').replace(/\/+$/, '');
  const configModel = String(cfg.model ?? '鸣潮-中文-吟霖_ZH');
  let model = configModel;
  // 2026-11-25：音色热切换。默认 'reference' = 走 config.reference 的零样本克隆（保持原行为）；
  // 设为某个模型名 = 关掉参考音，合成时把 model_name 换成它（GSVI 自己按名字加载权重）。
  let voiceMode = 'reference';
  // 2026-11-25：模型音色走第二套 gsvi.py 服务（/infer_single 按 model_name 加载权重），
  // 参考音克隆继续走 api.py。没配 modelService 就只有参考音克隆可用。
  const modelSvcCfg = cfg.modelService && cfg.modelService.enabled !== false ? cfg.modelService : null;
  const modelBaseUrl = String(modelSvcCfg?.baseUrl ?? 'http://127.0.0.1:9880').replace(/\/+$/, '');
  const emotion = String(cfg.emotion ?? '默认');
  // 语言模式必须支持中英混排，别用「中文」：GSVI 把它映射成 all_zh，
  // 检测到英文字母会强制走中文归一化再转拼音，英文单词就被念成一个个字母。
  // 「中英混合」映射 zh —— 中文照常念，英文按单词发音。
  const lang = String(cfg.lang ?? '中英混合');
  const maxChars = Number(cfg.maxChars) || 180;
  // X9：参考音模式（GPT-SoVITS 零样本）—— 给一段 5~10 秒干净人声 + 逐字稿，不用训练就能换声音。
  // 配了 reference.wav 就走这个；文件不在就退回原来的 model_name 模式（别让说话变哑）。
  // X11：references 是「按语气分档」的多条参考音（calm/happy/sad）；synth 时传 mood 选。
  const refCfg = cfg.reference && cfg.reference.wav ? cfg.reference : null;
  const refs = cfg.references && typeof cfg.references === 'object' ? cfg.references : null;
  const pickRef = (mood, voiceId = voiceMode) => {
    // 音色自带参考音最优先：自训模型的权重必须配它自己那句参考音才像本人。
    // 2026-12-03：voiceId 可由场景判断按次覆盖（同一套权重的 19 个唐语歌音色
    // 就靠各自的参考音区分语气），不写回 voiceMode、不碰用户选的主音色。
    if (voiceRefs[voiceId]) return voiceRefs[voiceId];
    if (refs && mood && refs[mood]?.wav) return refs[mood];
    if (refCfg) return refCfg;
    return refs?.calm ?? null;
  };
  const outDir = path.join(appRoot, 'shell', 'assets', 'sounds', 'voice-dyn');
  let busy = false;
  let lastError = '';

  async function prune() {
    try {
      const names = (await fs.readdir(outDir)).filter((f) => f.endsWith('.wav'));
      const stats = await Promise.all(names.map(async (f) => {
        try { const s = await fs.stat(path.join(outDir, f)); return { f, t: s.mtimeMs }; } catch { return null; }
      }));
      const alive = stats.filter(Boolean).sort((a, b) => a.t - b.t);
      // 流式把一句拆成 ~10 块 wav，旧「只留 6 个」会把还在播放队列里的块删掉
      // （队列起播时才读文件）。2026-12-04 起按回放历史清：24 小时前的旧文件 +
      // 总量超 2400 块的最旧部分 —— 翻 ↑↓ 回听一天内的语音时文件都还在。
      const now = Date.now();
      const drop = new Set([
        ...alive.filter((x) => now - x.t > KEEP_AGE_MS),
        ...(alive.length > KEEP_MAX ? alive.slice(0, alive.length - KEEP_MAX) : []),
      ].map((x) => x.f));
      for (const f of drop) await fs.rm(path.join(outDir, f), { force: true });
    } catch { /* 目录还没建 */ }
  }

  /**
   * 流式参考音合成（2026-11-26，目标 A）：POST /stream 逐帧收 PCM，
   * 每帧落一个 wav 并 onChunk 回调（适配器逐块发 notice → 壳播放队列顺序起播）。
   * 首块 ~0.2s 到耳，不等整句合成完。帧协议：[4字节小端长度][int16LE PCM]，0 长度帧结束。
   * 首块之前失败（404/连不上/空流）抛错 → synth 回退整段路线；首块之后中断则按已收块返回。
   */
  async function synthStreamRef({ commonBody, useRef, useRefCfg, started, onChunk }) {
    const res = await fetch(`${baseUrl}/stream`, {
      method: 'POST',
      headers: { 'content-type': 'application/json; charset=utf-8' },
      body: JSON.stringify({
        ...(useRef ? {
          refer_wav_path: useRefCfg?.wav,
          prompt_text: String(useRefCfg?.promptText ?? '').trim(),
          prompt_language: String(useRefCfg?.promptLanguage ?? 'zh'),
        } : {}),
        text_language: lang,
        speed: Number(cfg.speed) || 1,
        ...commonBody,
      }),
      signal: AbortSignal.timeout(Number(cfg.timeoutMs) || 120000),
    });
    if (!res.ok) { await drain(res); throw new Error(`HTTP ${res.status}`); }
    await fs.mkdir(outDir, { recursive: true });
    const base = `spoken-${Date.now()}`;
    const reader = res.body.getReader();
    let buf = Buffer.alloc(0);
    let idx = 0;
    let audioMs = 0;
    let firstFile = null;
    let firstAbs = null;
    let firstAt = 0;
    let ended = false;
    const emit = async (pcm) => {
      const ms = Math.round((pcm.length / 2 / 32000) * 1000);
      const name = `${base}-c${String(idx).padStart(2, '0')}.wav`;
      const abs = path.join(outDir, name);
      await fs.writeFile(abs, Buffer.concat([wavHeader(pcm.length), pcm]));
      if (idx === 0) {
        firstFile = `voice-dyn/${name}`;
        firstAbs = abs;
        firstAt = Date.now() - started;
      }
      idx += 1;
      audioMs += ms;
      onChunk({ file: `voice-dyn/${name}`, abs, ms, index: idx - 1, first: idx === 1 });
    };
    try {
      while (!ended) {
        const { done, value } = await reader.read();
        if (done) break;
        buf = Buffer.concat([buf, Buffer.from(value)]);
        for (;;) {
          if (buf.length < 4) break;
          const n = buf.readUInt32LE(0);
          if (n === 0) { ended = true; break; }
          if (buf.length < 4 + n) break;
          const pcm = buf.subarray(4, 4 + n);
          buf = buf.subarray(4 + n);
          await emit(pcm);
        }
      }
    } catch (err) {
      if (!idx) throw err;   // 一块都没发：让 synth 回退整段
      log?.warn?.('tts', `流式中断，已播 ${idx} 块：${String(err?.message ?? err)}`);
    }
    if (!idx) throw new Error('流式合成返回空音频');
    await prune();
    lastError = '';
    log?.info?.('tts', `流式合成完成 ${idx} 块（首块 ${firstAt}ms，音频 ${(audioMs / 1000).toFixed(1)}s，墙钟 ${Date.now() - started}ms）`);
    return {
      ok: true, file: firstFile, abs: firstAbs,
      ms: Date.now() - started, audioMs, chunks: idx, firstAt,
    };
  }

  /** 从一段回复里挑出「能念的人话」：去代码块/路径/命令/英文标识符，只留中文句子。 */
  function speakable(raw) {
    let s = String(raw ?? '');
    // 显式标记优先：回复里写了【说】…，就只念那一句（不筛、不截）
    const marked = /【(?:口述|说)】\s*([^\n]{2,160})/.exec(s);
    if (marked) return normalizeForSpeech(marked[1].trim());
    s = s.replace(/```[\s\S]*?```/g, ' ');
    s = s.replace(/`[^`]*`/g, ' ');
    s = s.replace(/!?\[[^\]]*\]\([^)]*\)/g, ' ');
    s = s.replace(/^\s*\|.*$/gm, ' ');
    s = s.replace(/^[\s>#*\-+]+/gm, ' ');
    s = s.replace(/^(\d+[.、)]\s*)/gm, ' ');
    s = s.replace(/\*\*/g, '');
    const keep = [];
    for (const part of s.split(/(?<=[。！？!?；;])|\n+/)) {
      const t = part.replace(/\s+/g, ' ').trim();
      if (t.length < 4) continue;
      // 2026-12-06：先归一化数字/英文，再判断中文比例。
      // 否则「HP 还有 30%，BOSS 要放大招了」会因为中文比例不够被整句丢掉。
      const spoken = normalizeForSpeech(t);
      const cjk = (spoken.match(/[\u4e00-\u9fff]/g) || []).length;
      const ratio = cjk / Math.max(1, spoken.length);
      const hasLatin = /[A-Za-z]{2,}/.test(spoken);
      const need = hasLatin ? 0.62 : 0.5;
      if (ratio < need) continue;                    // 英文/代码为主，跳过
      if (/[\\/{}<>=\[\]|_^~#$]/.test(t)) continue;  // 路径、命令、变量、表格（按原文判断）
      if (/[A-Za-z]{4,}\.[A-Za-z]{2,}/.test(t)) continue; // 文件名
      if (/https?:/.test(t)) continue;
      keep.push(spoken);
    }
    const spoken = keep.join('');
    if (spoken.length < 8) return '';
    if (!spoken) return '';
    // 技术长文不念（他只想要她「说话」，不要听一篇报告）
    if (spoken.length > (Number(cfg.skipOverChars) || 300)) return '';
    return spoken.slice(0, maxChars);
  }

  /**
   * 合成一句。
   *   synth(text)                  —— 走 speakable() 筛「能念的人话」（回话自动念用）
   *   synth(text, { raw: true })   —— 原样念，不筛（用户显式点「说一句」用，短句也不许被丢掉）
   * 返回 { ok, file, abs, ms }：file 是相对 shell/assets/sounds/（渲染端直接用），abs 是绝对路径（中枢自己放）。
   */
  async function synth(text, opts = {}) {
    // 早退的每一条都要留痕：之前这些 return 是静默的，出问题时日志里一片空白，
    // 只能靠 wav 有没有落盘去猜（2026-11-14 就这么猜了半小时）。
    if (!enabled) {
      log?.warn?.('tts', '合成跳过：未启用');
      return { ok: false, error: '未启用' };
    }
    const limit = Number(opts.maxChars) || maxChars;
    const clean = opts.raw
      ? normalizeForSpeech(String(text ?? '').trim()).slice(0, limit)
      : speakable(text);
    if (!clean) {
      const why = opts.raw ? '没有要念的字' : '没有可念的正文（speakable 筛掉了）';
      log?.warn?.('tts', `合成跳过：${why}｜${String(text ?? '').slice(0, 30)}`);
      return { ok: false, error: why };
    }
    if (busy) {
      // 2026-11-25：日常「说一句」被拒就算了；但 qq_voice 是对外发消息，传 wait:true
      // 等上一句合成完再排上去（GSVI 仍是单实例串行，不放宽并发）。
      const waitMs = Number(opts.waitMs) || 0;
      if (opts.wait && waitMs > 0) {
        const t0 = Date.now();
        const deadline = t0 + waitMs;
        while (busy && Date.now() < deadline) await new Promise((r) => setTimeout(r, 80));
        if (busy) {
          log?.warn?.('tts', `合成跳过：等了 ${waitMs}ms 上一句还在合成`);
          return { ok: false, error: '上一句还在合成（等待超时）' };
        }
        log?.info?.('tts', `合成排队：等上一句 ${((Date.now() - t0) / 1000).toFixed(1)}s`);
      } else {
        log?.warn?.('tts', '合成跳过：上一句还在合成');
        return { ok: false, error: '上一句还在合成' };
      }
    }
    // 与 busy = true 之间不能有 await：两个等待者同时醒来时只允许一个拿到锁。
    if (busy) return { ok: false, error: '上一句还在合成' };
    busy = true;
    const started = Date.now();
    try {
      // 2026-12-03 场景音色自动判断：按「这一句」的文本 + 记下来的状态，在唐语歌
      // 场景组里挑一个参考音。只影响本次请求，不改 voiceMode / settings / 菜单显示。
      // 非唐语歌音色（弗洛洛、步非烟、灵溪…）会返回空串，原样用用户选的主音色。
      const sceneVoice = pickSceneVoice({
        text: clean, mood: opts.mood, currentVoice: voiceMode, knownIds: liteVoiceIds,
      });
      const useVoice = sceneVoice || voiceMode;
      // ensureService 放进 try：它一抛（目录不对、spawn 失败），busy 就会被 finally 收掉，
      // 否则这个实例从此永远「上一句还在合成」——静默死锁。
      // 2026-11-25：按音色分流。参考音克隆 → api.py 的 /；模型音色 → gsvi.py 的 /infer_single。
      // 旧代码在 model 模式发 /infer_single 给 api.py，那服务根本没这个接口，必然 404 静默丢声音。
      // 2026-11-27 修：多音色 id（reference + lingxi-e10/v2…）都走 GSV-Lite 参考音路线，
      // 由 voice 字段选权重。只有「老 V4 模型名」（不在音色清单里）才走 modelService。
      // 旧判据 `voiceMode !== 'reference'` 会把自训音色误判成模型音色 → 走未启用的 9880 → 没声音。
      const useModel = useVoice !== 'reference' && !liteVoiceIds.includes(useVoice);
      if (useModel && !modelSvcCfg) {
        lastError = '模型音色服务未配置';
        log?.warn?.('tts', `合成失败：音色 ${useVoice} 需要 config.gsvi.modelService`);
        return { ok: false, error: lastError };
      }
      if (!(await ensureService(useModel))) {
        lastError = useModel ? '模型音色服务没起来' : '合成服务没起来';
        log?.warn?.('tts', `合成失败：${lastError}（看 config.gsvi.service / modelService 的 dir/python）`);
        return { ok: false, error: lastError };
      }
      // 模型音色不带外部参考音：gsvi.py 按 model_name 加载该模型自带的参考音和逐字稿。
      const useRefCfg = useModel ? null : pickRef(opts.mood, useVoice);
      const useRef = useRefCfg ? await fs.stat(useRefCfg.wav).then(() => true).catch(() => false) : false;
      if (useRefCfg && !useRef) log?.warn?.('tts', `参考音文件不在了，退回服务默认参考音：${useRefCfg.wav}`);
      const commonBody = {
        text: clean,
        top_k: Number(cfg.topK) || 10,
        top_p: Number(cfg.topP) || 1,
        temperature: Number(cfg.temperature) || 1,
        // 2026-11-27：流式分块 token 数可配（默认服务端长句 50，2 块仅 1 个衔接点，听感流畅）。
        // 不配就不传，走服务端默认；配了则显式覆盖，方便 A/B 调参。
        ...(cfg.streamChunkTokens ? { streamChunkTokens: Number(cfg.streamChunkTokens) } : {}),
        // 2026-11-27 首块快开口：必须显式传，不能靠服务端默认。
        // 血泪：不传字段时实测走 50 token → 首块 1992ms、开口 470ms（听感=开口慢+顿）。
        // 首块 12（380ms）虽开口 136ms，但下一块要 434ms 才到，中间断 54ms → 顿。
        // 实测 20/20 最稳：首块 ~800ms、开口 166-285ms，下一块 170-230ms 就到，全程无 gap。
        // cfg.firstChunkTokens / cfg.streamChunkTokens 可覆盖做 A/B。
        firstChunkTokens: Number(cfg.firstChunkTokens) || 20,
        // 多音色：只对 GSV-Lite 音色 id 传 voice；老 V4 模型名不传（服务端用默认权重）。
        // 2026-12-03：这里传的是按本次文本判断出的场景音色，用户选的主音色不变。
        ...(!useModel && liteVoiceIds.includes(useVoice) ? { voice: useVoice } : {}),
      };
      // 2026-11-26 流式分块（目标 A）：仅参考音路线 + 调用方传了 onChunk（壳播放队列场景）。
      // qq_voice 等对外发整文件的场景不传 onChunk，仍走整段 wav——不能把半句话发出去。
      // 服务不支持 /stream（旧 api.py 回 404）或首块前失败时自动回退下面的整段路线。
      if (!useModel && typeof opts.onChunk === 'function' && cfg.streamPlayback !== false) {
        try {
          return await synthStreamRef({ commonBody, useRef, useRefCfg, started, onChunk: opts.onChunk });
        } catch (err) {
          log?.warn?.('tts', `流式合成失败，回退整段：${String(err?.message ?? err)}`);
        }
      }
      const res = useModel
        ? await fetch(`${modelBaseUrl}/infer_single`, {
          method: 'POST',
          headers: { 'content-type': 'application/json; charset=utf-8' },
          body: JSON.stringify({
            version: String(cfg.version ?? 'v4'),
            model_name: model,
            // gsvi.py 的语言表不认「中英混合」/「zh」，只认「中文」；实测过
            prompt_text_lang: '中文',
            text_lang: '中文',
            emotion,
            text_split_method: '按标点符号切',
            batch_size: 1,
            sample_steps: 32,
            ...commonBody,
          }),
          signal: AbortSignal.timeout(Number(cfg.timeoutMs) || 120000),
        })
        : await fetch(`${baseUrl}/`, {
          method: 'POST',
          headers: { 'content-type': 'application/json; charset=utf-8' },
          body: JSON.stringify({
            // 参考音文件缺失时三个字段一起省略，让 api.py 用它自己的默认参考音；
            // 传一个不存在的 wav 路径会让它加载失败（2026-11-25 修）。
            ...(useRef ? {
              refer_wav_path: useRefCfg?.wav,
              prompt_text: String(useRefCfg?.promptText ?? '').trim(),
              prompt_language: String(useRefCfg?.promptLanguage ?? 'zh'),
            } : {}),
            text_language: lang,
            speed: Number(cfg.speed) || 1,
            sample_steps: 32,
            // 2026-11-25：多参考音融合（inp_refs）—— 同一人的多条样本一起喂，
            // 说话人特征更聚合、音色更稳更像人。api.py 的 / 支持；缺省为空数组=旧行为。
            inp_refs: Array.isArray(cfg.inpRefs) ? cfg.inpRefs.filter((p) => typeof p === 'string' && p.trim()) : [],
            ...commonBody,
          }),
          signal: AbortSignal.timeout(Number(cfg.timeoutMs) || 120000),
        });
      if (!res.ok) { await drain(res); throw new Error(`HTTP ${res.status}`); }
      let buf;
      // 解析方式必须跟上面的路由判据一致（都看 useModel），不能看 useRef：
      // 参考音文件缺失时 useRef=false 但仍走 api.py 的 /，回的是 wav 字节流，
      // 若按 useRef 判成 JSON 就会把 wav 当 JSON 解析而崩（2026-11-25 修）。
      if (!useModel) {
        // 参考音模式：api.py 直接回 wav 字节流（不是 audio_url）
        buf = Buffer.from(await res.arrayBuffer());
        if (!buf.length) throw new Error('参考音合成返回空音频');
      } else {
        // 模型音色：gsvi.py 回 { msg, audio_url }，msg 可能是「参数错误」但 HTTP 仍是 200
        const data = await res.json();
        const url = String(data?.audio_url ?? '');
        if (!url) throw new Error(`模型音色合成失败：${String(data?.msg ?? '没有 audio_url')}`);
        const abs = url.replace('0.0.0.0', '127.0.0.1').replace('localhost', '127.0.0.1');
        const audio = await fetch(abs, { signal: AbortSignal.timeout(30000) });
        if (!audio.ok) { await drain(audio); throw new Error(`取音频 HTTP ${audio.status}`); }
        buf = Buffer.from(await audio.arrayBuffer());
      }
      await fs.mkdir(outDir, { recursive: true });
      const name = `spoken-${Date.now()}.wav`;
      const outAbs = path.join(outDir, name);
      await fs.writeFile(outAbs, buf);
      await prune();
      lastError = '';
      log?.info?.('tts', `合成完成 ${name}（${Math.round((Date.now() - started) / 100) / 10}s，${Math.round(buf.length / 1024)} KB）`);
      return { ok: true, file: `voice-dyn/${name}`, abs: outAbs, ms: Date.now() - started };
    } catch (err) {
      lastError = String(err?.message ?? err);
      log?.warn?.('tts', `合成失败：${lastError}`);
      return { ok: false, error: lastError };
    } finally {
      busy = false;
    }
  }

  // —— 服务托管：要说话时才拉起来（隐藏窗口），闲一段时间自己收掉腾显存 ——
  // 两套服务各自独立托管，避免一套被收时把另一套也带下去。
  function createServiceHost(label, url, svcCfg, fallbackScript, extraEnv = {}) {
    const sc = svcCfg ?? {};
    const dir = String(sc.dir ?? 'J:\\gsvi游戏语音\\GSVI');
    const pythonRel = String(sc.python ?? 'runtime\\python.exe');
    const scriptRel = String(sc.script ?? fallbackScript);
    const timeoutMs = Number(sc.startTimeoutMs) || 180000;
    // idleMs=0（或负数）= 权重常驻，不自动卸载；手动「打游戏模式」仍可卸。
    // 没配就沿用默认 15 分钟：老配置/测试的语义不能因为这次改动被悄悄换掉。
    const rawIdle = sc.idleMs;
    const idleMs = rawIdle === undefined || rawIdle === null
      ? 15 * 60 * 1000
      : Number(rawIdle);
    let child = null;
    let starting = null;
    let idleTimer = null;
    let startGen = 0;   // 每次 stop 自增，用作废掉「拉起一半」的那次 ensure

    function touchIdle() {
      clearTimeout(idleTimer);
      idleTimer = null;
      if (!Number.isFinite(idleMs) || idleMs <= 0) return;
      idleTimer = setTimeout(() => stop(`${label}空闲`), idleMs);
      idleTimer.unref?.();
    }

    async function stop(reason) {
      clearTimeout(idleTimer);
      // 打游戏模式可能在拉起一半时收进程：必须让那次 ensure 立即作废，
      // 否则它残留的 starting promise 会把下一次 warm 挡到 300s 超时（快速切换踩过）。
      startGen++;
      starting = null;
      if (!child) return;
      const c = child;
      child = null;
      try { c.kill(); } catch { /* 已经没了 */ }
      log?.info?.('tts', `${label}已收（${reason}）`);
    }

    async function health() {
      // 两代服务健康口不一样：gsvi.py 有 /api；api.py 没有 /api，
      // 但请求 / 会返回 4xx（缺参数）——只要服务在应答就算活着，别把 4xx 当挂。
      for (const p of ['/api', '/']) {
        try {
          const res = await fetch(`${url}${p}`, { signal: AbortSignal.timeout(1500) });
          // 必须把响应体读到结束：Node 22 的 undici 在 body 没消费时会 pause 解析器，
          // 对端一关连接就在 Parser.finish 里 assert(!this.paused) 抛未捕获异常，
          // 整个中枢直接崩（2026-11-28 点「说一句」实测，壳重启 + 动作变 unknown）。
          await res.arrayBuffer();
          if (res.status < 500) return true;
        } catch { /* 试下一个 */ }
      }
      return false;
    }

    async function ensure() {
      // 打游戏模式：宁可让合成失败，也不把 9882 拉回来占 1.5GB 显存。
      // 这一层是总闸——启动预热、热切换、tts.loadModel 全都经过这里。
      if (isGameOn()) return false;
      if (await health()) { touchIdle(); return true; }
      if (sc.managed === false) return false;
      if (starting) return starting;
      const gen = ++startGen;
      starting = (async () => {
        const exe = path.join(dir, pythonRel);
        const script = path.join(dir, scriptRel);
        log?.info?.('tts', `拉起${label}（${script}）…`);
        // args 模板里 {port} 按服务地址替换；没配才用旧默认。
        const port = String(new URL(url).port || 9880);
        const tpl = Array.isArray(sc.args) ? sc.args : null;
        const args = tpl
          ? tpl.map((a) => String(a).replace('{port}', port))
          : [script, '-s', '127.0.0.1', '-d', 'cuda', '-p', port];
        // 2026-11-26 复核修：总闸只在 ensure() 入口查了一次；await health() 期间可能被置成游戏态，
        // spawn 之前再核一次，别把刚卸掉的进程又拉回来。
        if (isGameOn()) return false;
        child = spawn(exe, args, {
          cwd: dir,
          windowsHide: true,
          stdio: 'ignore',
          detached: false,
          // base64 传中文路径/prompt，避开 Windows 环境块编码坑；服务端自己 decode
          env: { ...process.env, GSVI_NO_BROWSER: '1', ...extraEnv },
        });
        // 只认自己这一个句柄：2026-11-26 复核修 —— stop() 之后马上又 ensure() 会拉起新进程，
        // 旧进程的 exit 晚到，闭包里的 child 已经指向新进程了，直接置 null 会把新句柄清掉，
        // 之后 stop() 就成了 if (!child) return，进程留着占显存没人杀。
        const spawned = child;
        // spawn 失败的 'error' 事件必须有人接：不接就是整个中枢进程被一个 ENOENT 打崩
        spawned.once('error', (err) => {
          log?.warn?.('tts', `拉起${label}失败：${String(err?.message ?? err)}`);
          if (child === spawned) child = null;
        });
        spawned.once('exit', () => { if (child === spawned) child = null; });
        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline) {
          // 期间被收掉了（stop 自增 startGen）或切进了游戏态，都别占着 starting 坑别人
          if (gen !== startGen || isGameOn()) return false;
          if (await health()) { touchIdle(); return true; }
          await new Promise((r) => setTimeout(r, 2000));
        }
        return false;
      })().finally(() => { if (gen === startGen) starting = null; });
      return starting;
    }

    return { ensure, health, stop, touchIdle };
  }

  // 把全部语气参考音交给服务预热：此前只热 calm，第一次说 happy/sad 要 1.8s 冷启动。
  const refWarmEnv = {};
  if (refs && Object.keys(refs).length) {
    const all = [refCfg, ...Object.values(refs)].filter((r) => r && r.wav);
    const uniq = [...new Map(all.map((r) => [r.wav, {
      wav: r.wav,
      promptText: r.promptText,
      promptLanguage: r.promptLanguage,
    }])).values()];
    if (uniq.length) refWarmEnv.GSVLITE_WARM_REFS_B64 = Buffer.from(JSON.stringify(uniq), 'utf8').toString('base64');
    // 固定短句缓存在配置里写 mood:'sad'，服务端需要按语气名找到参考音；这里把原名映射一起传过去。
    const moods = {};
    for (const [mood, r] of Object.entries(refs)) {
      if (r?.wav) moods[mood] = { wav: r.wav, promptText: r.promptText, promptLanguage: r.promptLanguage };
    }
    if (Object.keys(moods).length) refWarmEnv.GSVLITE_REFS_B64 = Buffer.from(JSON.stringify(moods), 'utf8').toString('base64');
  }
  // overlap_len 默认 5：2026-11-27 听感复核，3 有可感停顿/句尾回音，5 流畅无停顿（详见服务端同字段注释）。
  // 可在 config.gsvi.overlapLen 覆盖；显式写在这里避免 hub 拉起服务时不继承服务端的新默认值。
  refWarmEnv.GSVLITE_OVERLAP_LEN = String(cfg.overlapLen ?? 5);
  const refHost = createServiceHost('参考音合成服务', baseUrl, cfg.service, 'gsvi-headless.py', refWarmEnv);
  const modelHost = modelSvcCfg
    ? createServiceHost('模型音色服务', modelBaseUrl, modelSvcCfg, 'gsvi.py')
    : null;
  const ensureService = (isModel) => (isModel ? modelHost : refHost).ensure();
  const health = () => refHost.health();
  async function stopService(reason) {
    await Promise.all([refHost.stop(reason), modelHost?.stop(reason)]);
  }

  // —— 音色热切换（信息卡的「TTS 音色」设置行）——
  // 可选模型 = models/v4/ 的子目录（gsvi.py 的 /infer_single 认的 model_name）。
  // 只列「真有权重 + 自带参考音」的目录：桃祈那种空目录列出来也是点了没声音。
  // 用 reference 时保留 config.model 作为兜底，切回参考音能原样恢复。
  async function listVoices() {
    // 多音色：GSV-Lite 音色清单优先（reference + 自训音色），它们都走参考音克隆服务。
    // 2026-12-03：只返回菜单可见项——19 个唐语歌场景已合并成一个「自动场景」，
    // 隐藏的 18 条仍在 liteVoiceIds 里供按句自动判断，不出现在候选菜单。
    if (menuVoiceIds.length) return [...menuVoiceIds];
    const dir = String((modelSvcCfg ?? cfg.service)?.dir ?? '').trim();
    if (!dir) return [];
    try {
      const root = path.join(dir, 'models', 'v4');
      const entries = await fs.readdir(root, { withFileTypes: true });
      const out = [];
      for (const e of entries) {
        if (!e.isDirectory()) continue;
        const modelDir = path.join(root, e.name);
        const files = await fs.readdir(modelDir).catch(() => []);
        const hasWeights = files.some((f) => /\.ckpt$/i.test(f)) && files.some((f) => /\.pth$/i.test(f));
        const refRoot = path.join(modelDir, 'reference_audios');
        let hasRef = false;
        try {
          const langs = await fs.readdir(refRoot, { withFileTypes: true });
          for (const lang of langs) {
            if (!lang.isDirectory()) continue;
            const emoDir = path.join(refRoot, lang.name);
            const sub = await fs.readdir(emoDir, { withFileTypes: true }).catch(() => []);
            if (sub.some((s) => s.isFile() && /\.wav$/i.test(s.name))) { hasRef = true; break; }
            for (const d of sub) {
              if (!d.isDirectory()) continue;
              const deep = await fs.readdir(path.join(emoDir, d.name)).catch(() => []);
              if (deep.some((f) => /\.wav$/i.test(f))) { hasRef = true; break; }
            }
            if (hasRef) break;
          }
        } catch { /* 没有参考音目录 */ }
        if (hasWeights && hasRef) out.push(e.name);
      }
      return out.sort();
    } catch { return []; }
  }
  function setVoice(id) {
    const name = String(id ?? '').trim();
    if (!name || name === 'reference') {
      voiceMode = 'reference';
      model = configModel;
    } else {
      voiceMode = name;
      model = name;
    }
    return { ok: true, voice: voiceMode, model };
  }

  return {
    synth, speakable, health, warm: () => refHost.ensure(), stopService, listVoices, setVoice, reloadVoices,
    info: () => ({
      model, emotion, baseUrl, voice: voiceMode,
      modelBaseUrl: modelSvcCfg ? modelBaseUrl : null,
      reference: refCfg ? refCfg.wav : null,
      moods: refs ? Object.keys(refs) : [],
      lastError,
    }),
  };
}
