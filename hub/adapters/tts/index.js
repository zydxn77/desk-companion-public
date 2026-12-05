// TTS 适配器 —— 合成走中枢里那一个 **GSVI** 实例（2026-11-14 换掉 VoiceStudio）
//
// 为什么换：VoiceStudio 的桥（127.0.0.1:3900）已经不在跑了，这条适配器原来只剩
// 「探测在线、一说话就 HTTP 报错」。现在后端是 `hub/tts-gsvi.js`（GPT-SoVITS，默认 9880，
// 音色在 `config.gsvi.model`），由 `hub/index.js` 建**一次**、经 `ctx.services.tts` 交进来 ——
// 这里绝不自己 new，否则会有第二个服务抢显存。
//
// 对外契约一点不改：动作 `tts.speak` / `tts.unloadModel` / `tts.loadModel`、
// menu 三项、指标 `tts.state` / `tts.model` / `voice.state`、`notice{voice:true}`。
//
// 两种念法：
//   - tts.speak：**原样念**（`synth(text,{raw:true})`）。用户点了「说一句」，就别拿 speakable()
//     去筛——它会把「阿锦，我在。」这种短句直接判掉（少于 8 字不念）。
//   - 回话自动念（notify / 以后的 QQ 语音）：仍走 speakable()，筛掉代码与路径。

import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { splitSentences } from '../../core/tts/split.js';
import { isGameOn, setGameOn } from '../../game-state.js';

// 从 WAV 头读时长（GSVI 只给文件，不给时长）
function readWavMs(buf) {
  try {
    if (buf.length < 44) return 0;
    if (buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE') return 0;
    let off = 12;
    let byteRate = 0;
    let dataSize = 0;
    while (off + 8 <= buf.length) {
      const id = buf.toString('ascii', off, off + 4);
      const size = buf.readUInt32LE(off + 4);
      if (id === 'fmt ') byteRate = buf.readUInt32LE(off + 16);
      if (id === 'data') { dataSize = size; break; }
      off += 8 + size + (size % 2);
    }
    if (!byteRate || !dataSize) return 0;
    return Math.round((dataSize / byteRate) * 1000);
  } catch { return 0; }
}

export default {
  apiVersion: 1,
  id: 'tts',
  configSchema: {
    type: 'object',
    properties: {
      // 这三个留着只为兼容老配置（VoiceStudio 时代的键），现在不参与合成
      baseUrl: { type: 'string', default: 'http://127.0.0.1:9880' },
      model: { type: 'string', default: '' },
      voice: { type: 'string', default: '' },
      maxChars: { type: 'integer', minimum: 10, maximum: 500, default: 120 },
      // 流式播报每句的最大字数：切得越小首句越快，太碎则不自然。40 字约 8 秒。
      streamChunkChars: { type: 'integer', minimum: 12, maximum: 120, default: 40 },
      timeoutMs: { type: 'integer', minimum: 5000, default: 180000 },
      probeMs: { type: 'integer', minimum: 2000, default: 8000 },
      playback: { type: 'string', enum: ['powershell', 'shell', 'none'], default: 'powershell' },
    },
    additionalProperties: false,
  },

  actions: [
    {
      id: 'tts.speak',
      label: '说一句',
      danger: false,
      payloadSchema: {
        type: 'object',
        properties: {
          text: { type: 'string', minLength: 1, maxLength: 500 },
          voice: { type: 'string' },
          // 逐句流式播报：首句合成完就开口，后面的排队。给团本指挥用。
          stream: { type: 'boolean' },
        },
        required: ['text'],
        additionalProperties: false,
      },
    },
    {
      id: 'tts.unloadModel',
      label: '卸掉语音模型（腾显存）',
      danger: true,
      payloadSchema: { type: 'object', additionalProperties: false },
    },
    {
      id: 'tts.loadModel',
      label: '把语音模型装回来',
      danger: false,
      payloadSchema: { type: 'object', additionalProperties: false },
    },
  ],

  menu: [
    { petal: 'voice', id: 'tts.speak_demo', label: '说一句（本地）', icon: 'mic', kind: 'A', actionId: 'tts.speak', payload: { text: '阿锦，我在。' }, order: 5 },
    { petal: 'game', id: 'tts.unload', label: '打游戏模式（卸语音）', icon: 'game', kind: 'A', actionId: 'tts.unloadModel', danger: true, order: 5 },
    { petal: 'game', id: 'tts.reload', label: '打完了（装回语音）', icon: 'refresh', kind: 'A', actionId: 'tts.loadModel', order: 15 },
  ],

  _ctx: null,
  _timer: null,
  _online: false,
  _svc: null,
  _wantedOff: false,   // 是他主动卸的（打游戏模式），别把「待命」当成默认状态刷回去

  async start(ctx) {
    this._ctx = ctx;
    this._online = false;
    this._svc = ctx.services?.tts ?? null;
    if (!this._svc) {
      ctx.log('warn', 'TTS 没接上 GSVI 合成服务（ctx.services.tts 为空）');
      ctx.emit({ type: 'metric', payload: { id: 'tts.state', label: '语音合成', value: '没接上', level: 'off' } });
      return;
    }
    await this._probe('启动');
    this._schedule();
    ctx.log('info', 'TTS 适配器已启动（GSVI 合成）');
  },

  async stop() {
    if (this._timer) { clearTimeout(this._timer); this._timer = null; }
    this._ctx = null;
    this._svc = null;
  },

  _schedule() {
    if (!this._ctx) return;
    this._timer = setTimeout(() => { this._probe('轮询').finally(() => this._schedule()); }, this._ctx.config.probeMs);
  },

  async _probe(reason) {
    const ctx = this._ctx;
    const svc = this._svc;
    if (!ctx || !svc) return;
    const info = svc.info?.() ?? {};
    const model = String(info.model ?? '').trim();
    try {
      const up = await svc.health();
      if (up) {
        // 2026-12-05：状态指标每次探测都同步，不再只在 !_online 翻转时发。
        // 服务可能被人在任务管理器里关掉再拉起（ensure 会 spawn 新进程），
        // 若 8s 轮询恰好错过中间那次 down，_online 一直是 true，翻转边沿就永远不来，
        // 卡片上的「语音」格会一直卡在「待命」——明明 9882 已经 ready。
        // 日志仍只在翻转时打，别每 8 秒刷一行。壳端 setTextIfChanged 会挡住无变化重绘。
        const changed = !this._online;
        this._online = true;
        ctx.emit({ type: 'metric', payload: { id: 'tts.state', label: '语音合成', value: 'online', level: 'ok' } });
        ctx.emit({ type: 'metric', payload: { id: 'tts.model', label: '语音模型', value: model ? `${model} 就绪` : '就绪', level: 'ok' } });
        if (changed) ctx.log('info', `GSVI 在线（${model || '已连接'}，${reason}）`);
      } else {
        // 服务没起**不是故障**：GSVI 是懒启动，要说话时才拉（拉起来要几十秒）。
        // 但如果是他主动卸的（打游戏模式），就照实说「已卸下」，别显示成「待命」。
        this._online = false;
        if (this._wantedOff || isGameOn()) {
          // 跟动作里写的字**必须一模一样**：探测和动作是两条写入源，
          // 字符串不一致就会互相覆盖出一个谁也没写过的值（2026-11-14 踩过）
          ctx.emit({ type: 'metric', payload: { id: 'tts.state', label: '语音合成', value: '已卸下', level: 'off' } });
          ctx.emit({ type: 'metric', payload: { id: 'tts.model', label: '语音模型', value: '已卸下', level: 'off' } });
        } else {
          ctx.emit({ type: 'metric', payload: { id: 'tts.state', label: '语音合成', value: '待命', level: 'off' } });
          ctx.emit({ type: 'metric', payload: { id: 'tts.model', label: '语音模型', value: model ? `${model} 待命` : '待命', level: 'off' } });
        }
      }
    } catch {
      // 探测抛错也要把状态同步出去，否则界面停在上一次的值。
      if (this._online) ctx.log('warn', 'GSVI 合成探测失败');
      this._online = false;
      ctx.emit({ type: 'metric', payload: { id: 'tts.state', label: '语音合成', value: '离线', level: 'off' } });
    }
  },

  async onAction(action, ctx) {
    const svc = this._svc;
    if (!svc) throw new Error('没接上 GSVI 合成服务（ctx.services.tts 为空）');

    if (action.id === 'tts.unloadModel') {
      // 「卸掉」= 把 GSVI 进程收掉，显存就回来了（不是只卸载权重）。
      // 先落游戏态再收进程：这样中枢重启后的启动预热也不会把 9882 拉回来。
      setGameOn(true);
      await svc.stopService('打游戏模式');
      this._online = false;
      this._wantedOff = true;
      ctx.emit({ type: 'metric', payload: { id: 'tts.model', label: '语音模型', value: '已卸下', level: 'off' } });
      ctx.emit({ type: 'metric', payload: { id: 'tts.state', label: '语音合成', value: '已卸下', level: 'off' } });
      ctx.emit({ type: 'notice', payload: { title: '语音', text: '语音模型已卸下，显存腾出来了', level: 'info' } });
      return;
    }

    if (action.id === 'tts.loadModel') {
      // 先解锁游戏态，否则 svc.warm() 会被 ensure() 的总闸挡住。
      setGameOn(false);
      ctx.emit({ type: 'metric', payload: { id: 'tts.state', label: '语音合成', value: '拉起中', level: 'warn' } });
      const up = await svc.warm();
      if (!up) {
        ctx.emit({ type: 'metric', payload: { id: 'tts.state', label: '语音合成', value: '拉不起来', level: 'bad' } });
        throw new Error('GSVI 合成服务没起来（看 config.gsvi.service 的目录与 python）');
      }
      this._online = true;
      this._wantedOff = false;
      ctx.emit({ type: 'metric', payload: { id: 'tts.state', label: '语音合成', value: 'online', level: 'ok' } });
      ctx.emit({ type: 'notice', payload: { title: '语音', text: '语音模型装回来了', level: 'info' } });
      return;
    }

    if (action.id !== 'tts.speak') throw new Error(`不认识的动作 ${action.id}`);
    // 输出敏感词过滤（打码）：兜住便笺闹钟 / 代说 / notify 等绕过 brain 的念白。
    // 正常回话在 brain 那层已经打过码，这里是幂等复检，不会二次改动。
    let speakText = String(action.payload?.text ?? '');
    try {
      const f = ctx.outputFilter?.apply?.(speakText);
      if (f && f.hits) {
        speakText = f.text;
        action = { ...action, payload: { ...action.payload, text: speakText } };
      }
    } catch { /* 过滤器坏了照常念 */ }
    // 2026-11-29：GSVI 只认中日英韩文字，纯数字/纯标点会被拒（HTTP 400:
    // "Text processing produced no valid segments"）。圆标上的"〇"也在模型字符集外。
    // 混合文本（含文字）不动，模型自己能处理；纯数字逐位转中文读法。
    const text = (() => {
      const s = String(action.payload?.text ?? '').trim().replace(/\u3007/g, '零');
      if (!s) return '';
      if (/[A-Za-z\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]/.test(s)) return s;
      // 只把用户打的「停顿符号」当分隔（逗号、顿号、句号、分号、叹号、问号）；
      // 空格不算标点 → 忽略连读（没有标点就不停顿）。每组数字逐位转中文，
      // 组内超过 6 位才补逗号（实测服务端 6 位内可合成、7 位起 400）。
      const segs = s.split(/[，,、。；;！!？?]+/).map((x) => x.replace(/[^\d]/g, '')).filter(Boolean);
      if (!segs.length) return '';
      return segs.map((digits) => {
        const cn = digits.split('').map((d) => '零一二三四五六七八九'[Number(d)]).join('');
        return cn.replace(/(.{6})(?=.)/g, '$1，');
      }).join('，');
    })();
    if (!text) throw new Error('没有要说的字');

    // 2026-11-26：话轮标记。同一次 speak 切出的所有句子带同一个 turnId，
    // 让壳端在「按住 F3 静音待命」时分清：原话后续句（同 turn，存断点不播）vs
    // 插话回应（新 turn，正常播）。没有这个标记，waiting 态会把原话后续句误当回应播出来。
    const turnId = `t${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;

    // X11：语气跟着「记下来的状态」走 —— 被夸→高兴，被怼/深夜/出错→失落，其余→平静。
    // 这里只**选档**，不改人格、不自己编情绪；状态没有就不传 mood（走默认参考音）。
    let mood = '';
    try {
      const cur = ctx.affect?.current?.() ?? [];
      const v = (k) => cur.find((r) => r.kind === k)?.value ?? 0;
      if (v('praise') >= 1) mood = 'happy';
      else if (v('rebuke') >= 1 || v('night') >= 1 || v('error') >= 0.8) mood = 'sad';
      else if (cur.length) mood = 'calm';
    } catch { /* 状态读不到就不传 */ }

    ctx.emit({ type: 'metric', payload: { id: 'voice.state', label: '语音', value: 'speaking', level: 'ok' } });

    // 2026-11-25 流式播报（团本指挥 / 长句）：逐句合成、逐句送壳排队。
    // 首句合成完就开口，不等整段合成完；GSVI 的 busy 锁决定合成必须串行，
    // 但播放交给渲染端队列，所以后面几句在后台合成时首句已经在响了。
    if (action.payload?.stream === true) {
      const parts = splitSentences(text, { maxLen: Number(ctx.config.streamChunkChars) || 40 });
      if (!parts.length) throw new Error('没有要念的字');
      const isShell = ctx.config?.playback === 'shell';
      // 2026-11-26：接入 provider 的逐块回调（GSV-Lite /stream）。每块 wav 一到就发
      // 一条 notice 给壳播放队列，首块 ~0.2s 起播；没开回调的引擎（或旧服务）走原来的
      // 「整句合成完再发一条」，行为完全不变。回调与整段互斥，靠 streamed 标记去重。
      const streamPlayback = isShell && ctx.config?.streamPlayback !== false;
      let sent = 0;
      let totalMs = 0;
      for (const part of parts) {
        let chunk;
        let streamed = 0;
        try {
          // 原样念，不筛；指挥口令再短也得念（speakable 会把短句丢掉）
          // 2026-12-04 修：冷启动/上一句没合成完时 busy 直接失败，那几句话就永远没语音、
          // 历史里也翻不到。这里排队等（引擎仍串行，不放宽并发），最多等 30s。
          chunk = await svc.synth(part, {
            raw: true, maxChars: Number(ctx.config.maxChars) || 120, mood,
            wait: true, waitMs: 30000,
            // 只有 shell 播放、且引擎支持时才传；qq_voice 等不传 onChunk 的场景不受影响
            ...(streamPlayback ? {
              onChunk: (c) => {
                streamed += 1;
                totalMs += Number(c.ms) || 0;
                ctx.emit({
                  type: 'notice',
                  payload: {
                    title: '灵溪',
                    // 文字只在首块带一次，避免同一个句子在对话面板刷屏
                    text: c.first ? part : '',
                    // 气泡只认带文字的首块（后续块 text 为空不重画），所以首块必须报整段时长。
                    // c.ms 只是单块约 0.2~0.8s，用它倒计时会让气泡在语音播完前就淡出。
                    level: 'info', voice: true,
                    durationMs: c.first ? Math.max(900, part.length * 190) : (Number(c.ms) || 0),
                    ...(mood ? { mood } : {}),
                    playAudio: c.file,
                    stream: true,
                    turnId,
                  },
                });
              },
            } : {}),
          });
        } catch (err) {
          ctx.log('warn', `tts 流式合成抛错：${String(err?.message ?? err)}`);
          continue;
        }
        if (!chunk?.ok) {
          ctx.log('warn', `tts 流式合成跳过一句：${chunk?.error ?? '未知'}`);
          if (chunk?.error === '合成服务没起来') this._online = false;
          continue;
        }
        if (streamed) { sent += 1; continue; }   // 已逐块发过，别再补一条整段
        sent += 1;
        let bytes = Buffer.alloc(0);
        try { bytes = await readFile(chunk.abs); } catch { /* 拿不到按字数估时长 */ }
        const ms = readWavMs(bytes) || Math.max(900, part.length * 190);
        totalMs += ms;
        ctx.emit({
          type: 'notice',
          payload: {
            title: '灵溪', text: part, level: 'info', voice: true, durationMs: ms,
            ...(mood ? { mood } : {}),
            ...(isShell ? { playAudio: chunk.file } : {}),
            stream: true,   // 渲染端据此走播放队列（不是打断式）
            turnId,
          },
        });
        if (!isShell) await this._playFile(chunk.abs, ms + 15000);
      }
      if (!sent) {
        ctx.emit({ type: 'metric', payload: { id: 'voice.state', label: '语音', value: 'idle', level: 'off' } });
        throw new Error('合成失败：所有句子都没出来');
      }
      this._online = true;
      this._wantedOff = false;
      if (isShell) {
        // 壳里队列播完会 voiceEnd；这是兜底（壳崩了/静音时别永远停在 speaking）
        const fallback = setTimeout(() => {
          ctx.emit({ type: 'metric', payload: { id: 'voice.state', label: '语音', value: 'idle', level: 'off' } });
        }, totalMs + 5000);
        fallback.unref?.();
      } else {
        ctx.emit({ type: 'metric', payload: { id: 'voice.state', label: '语音', value: 'idle', level: 'off' } });
      }
      return { ok: true, parts: sent };
    }

    // 2026-11-26：短句也走流式首块起播。原来只有 stream:true 的指挥长句传 onChunk，
    // 「阿锦，我在。」这类短句要等整段合成完（实测冷态 1.9s）才出声。
    // 现在 shell 播放一律把 onChunk 传下去，首块 ~0.2s 就发 notice 让壳开口；
    // 旧引擎/旧服务不回调时照旧整段发一条，行为不变。
    const isShell = ctx.config?.playback === 'shell';
    const streamPlayback = isShell && ctx.config?.streamPlayback !== false;
    let streamed = 0;
    let streamMs = 0;
    let r;
    try {
      // 原样念，不筛；maxChars 只防超长把服务拖死
      // 2026-12-04 修：busy 时排队（与流式分支一致），别让连发的话静默丢掉。
      r = await svc.synth(text, {
        raw: true, maxChars: Number(ctx.config.maxChars) || 120, mood,
        wait: true, waitMs: 30000,
        ...(streamPlayback ? {
          onChunk: (c) => {
            streamed += 1;
            streamMs += Number(c.ms) || 0;
            ctx.emit({
              type: 'notice',
              payload: {
                title: '灵溪',
                // 文字只在首块带一次，后面几块别在面板刷屏
                text: streamed === 1 ? text : '',
                // 同上：气泡按首块时长倒计时，这里要报整段估算值，别让它提前退场
                level: 'info', voice: true,
                durationMs: streamed === 1 ? Math.max(900, text.length * 190) : (Number(c.ms) || 0),
                ...(mood ? { mood } : {}),
                playAudio: c.file,
                stream: true,   // 渲染端一律走播放队列，块间不打断
                turnId,
              },
            });
          },
        } : {}),
      });
    } finally {
      if (!r?.ok && !streamed) ctx.emit({ type: 'metric', payload: { id: 'voice.state', label: '语音', value: 'idle', level: 'off' } });
    }
    if (!r.ok) {
      if (r.error === '合成服务没起来') this._online = false;
      throw new Error(`合成失败：${r.error ?? '未知'}`);
    }
    this._online = true;
    this._wantedOff = false;

    if (streamed) {
      if (isShell) {
        // 壳里队列播完会 voiceEnd；兜底防壳崩/静音时永远停在 speaking
        const fallback = setTimeout(() => {
          ctx.emit({ type: 'metric', payload: { id: 'voice.state', label: '语音', value: 'idle', level: 'off' } });
        }, streamMs + 5000);
        fallback.unref?.();
      } else {
        ctx.emit({ type: 'metric', payload: { id: 'voice.state', label: '语音', value: 'idle', level: 'off' } });
      }
      return { ok: true, parts: 1, chunks: streamed };
    }

    let bytes = Buffer.alloc(0);
    try { bytes = await readFile(r.abs); } catch { /* 拿不到就按字数估时长 */ }
    const ms = readWavMs(bytes) || Math.max(1200, text.length * 190);

    // 先让气泡亮起来，再出声（不然是先响后显示）
    ctx.emit({
      type: 'notice',
      payload: {
        title: '灵溪', text, level: 'info', voice: true, durationMs: ms,
        // 2026-11-24：把语气档一起带给壳，Live2D 角色据此切表情（没有就不带）
        ...(mood ? { mood } : {}),
        // shell 模式：把相对路径给壳，由渲染端 Audio 直接放 —— 零子进程、即时起播、不弹窗
        ...(isShell ? { playAudio: r.file } : {}),
        turnId,
      },
    });

    if (isShell) {
      // 状态跟随「壳里的播放」：壳放完会发 voiceEnd 把状态收成 idle。
      // 这里只留一个兜底定时器（壳崩了/静音时别永远停在 speaking）。
      const fallback = setTimeout(() => {
        ctx.emit({ type: 'metric', payload: { id: 'voice.state', label: '语音', value: 'idle', level: 'off' } });
      }, ms + 2000);
      fallback.unref?.();
      return;
    }

    try {
      await this._playFile(r.abs, ms + 15000);
    } finally {
      ctx.emit({ type: 'metric', payload: { id: 'voice.state', label: '语音', value: 'idle', level: 'off' } });
    }
  },

  // 播完才返回（这样「执行中」和「在说话」是同一段时间）
  async _playFile(file, timeoutMs) {
    const cfg = this._ctx?.config ?? {};
    if (cfg.playback === 'none') return; // 测试用：只合成不播

    const ps = `$p = New-Object System.Media.SoundPlayer '${String(file).replace(/'/g, "''")}'; $p.PlaySync()`;
    await new Promise((resolve, reject) => {
      const child = spawn('powershell.exe', ['-NoProfile', '-Command', ps], { windowsHide: true });
      const timer = setTimeout(() => { try { child.kill(); } catch { /* 已退 */ } resolve(); }, timeoutMs);
      child.on('error', (err) => { clearTimeout(timer); reject(err); });
      child.on('exit', () => { clearTimeout(timer); resolve(); });
    });
  },
};
