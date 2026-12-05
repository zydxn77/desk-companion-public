// mock 适配器 —— 架构文档 §8 第 2 步：用假数据把五类事件推给壳，当天可见。
//
// 它同时是 §2.11 契约测试的被测对象，所以八条硬约束逐条照着做：
//   1 只发五类不夹私货 · 2 全异步（只用 setInterval，无 execSync/同步读）
//   3 配置只从 ctx.config 来（不碰 process.env、不读文件）
//   4 onAction 校验 payloadSchema · 6 session id 跨重启稳定（用配置里的固定 id）
//   8 start() 主动 emit 一次初值（ctx.snapshot() 已删，§2.5.8）
//
// 注意：私有方法（#foo）只在 class 里合法，适配器是对象字面量，所以内部方法一律用 _ 前缀。

import { validate } from '../../schema.js';

// 信息卡七格，id 跟原型 #cardGrid 的 data-k 对齐
const CARDS = [
  { id: 'brain', label: '大脑', value: '开着', level: 'ok' },
  { id: 'qq', label: 'QQ 小号', value: '小号在线', level: 'ok' },
  { id: 'balance', label: 'DeepSeek 余额', value: 16.06, unit: '¥', level: 'ok' },
  // §3.7.1：记忆系统未设计，V1 显示占位，不假装有数据
  { id: 'memory', label: '记忆', value: '未接入', level: 'off' },
  { id: 'voice', label: '语音', value: 'Edge 女声', level: 'ok' },
  { id: 'replies', label: '今天她回了', value: 37, unit: '次', level: 'ok' },
  { id: 'tokens', label: '吃掉的 token', value: 2.1, unit: '万', level: 'ok' },
];

// 媒体气泡两栏，字段跟原型 SESSIONS 一致
const SEED_SESSIONS = [
  { kind: 'music', title: '雾里 - 姚六一', app: '网易云音乐', playing: true, prog: 42, vol: 65 },
  { kind: 'video', title: '【4K】孤勇者 · MV', app: 'Microsoft Edge', playing: true, prog: 67, vol: 30 },
];

const ACTIONS = [
  { id: 'mock.nudge', label: '打个招呼', danger: false, payloadSchema: { type: 'object', additionalProperties: false } },
  { id: 'mock.game_on', label: '打游戏模式（假）', danger: true, payloadSchema: { type: 'object', additionalProperties: false } },
  { id: 'mock.game_off', label: '打完了，恢复（假）', danger: false, payloadSchema: { type: 'object', additionalProperties: false } },
  {
    id: 'mock.setVolume', label: '调这个应用的音量', danger: false,
    payloadSchema: {
      type: 'object',
      properties: { session: { type: 'string' }, vol: { type: 'integer', minimum: 0, maximum: 100 } },
      required: ['session', 'vol'],
      additionalProperties: false,
    },
  },
  {
    id: 'mock.togglePlay', label: '播放 / 暂停', danger: false,
    payloadSchema: {
      type: 'object',
      properties: { session: { type: 'string' } },
      required: ['session'],
      additionalProperties: false,
    },
  },
  {
    id: 'mock.say', label: '说一句（走 chat 队列）', danger: false,
    payloadSchema: {
      type: 'object',
      properties: { text: { type: 'string', maxLength: 200 } },
      additionalProperties: false,
    },
  },
  // 语音气泡：发一条 notice{voice:true} + 两个 voice.state（说话中 / 说完了）
  { id: 'mock.speak', label: '说一句（语音气泡）', danger: false, payloadSchema: { type: 'object', additionalProperties: false } },
  // 媒体动作的「别名」：壳统一发 audio.*，真音频适配器没装时先由 mock 顶上
  {
    id: 'audio.playPause', label: '播放 / 暂停', danger: false,
    payloadSchema: { type: 'object', properties: { app: { type: 'string' }, session: { type: 'string' } }, additionalProperties: true },
  },
  {
    id: 'audio.setVolume', label: '调音量', danger: false,
    payloadSchema: {
      type: 'object',
      properties: { app: { type: 'string' }, session: { type: 'string' }, percent: { type: 'integer', minimum: 0, maximum: 100 } },
      required: ['percent'],
      additionalProperties: true,
    },
  },
];

export default {
  apiVersion: 1,
  id: 'mock',
  configSchema: {
    type: 'object',
    properties: {
      tickMs: { type: 'integer', minimum: 200, default: 1200 },
      // §2.6 硬约束 6：session id 必须跨重启稳定，不许随机 —— 所以放配置里
      sessionIds: {
        type: 'array', items: { type: 'string' },
        default: ['netease:雾里 - 姚六一', 'edge:【4K】孤勇者 · MV'],
      },
    },
    additionalProperties: false,
  },
  actions: ACTIONS,
  // §13.1 菜单声明：只写「哪个瓣、叫什么、点了干什么」，图标名和顺序也在这里。
  // 八瓣的骨架在壳里（`shell/ui/menu.js`），中枢只认 petal 这个 id。
  menu: [
    { petal: 'online', id: 'mock.summary', label: '她在做什么', icon: 'pulse', kind: 'S', metricId: 'summary', order: 10 },
    { petal: 'fix', id: 'mock.nudge', label: '打个招呼', icon: 'chat', kind: 'A', actionId: 'mock.nudge', order: 10 },
    { petal: 'game', id: 'mock.game_on', label: '让出显存（假）', icon: 'game', kind: 'A', actionId: 'mock.game_on', danger: true, order: 10 },
    { petal: 'game', id: 'mock.game_off', label: '恢复（假）', icon: 'refresh', kind: 'A', actionId: 'mock.game_off', order: 20 },
    { petal: 'memory', id: 'mock.tokens', label: '吃掉的 token', icon: 'bolt', kind: 'S', metricId: 'tokens', order: 10 },
    { petal: 'voice', id: 'mock.speak', label: '说一句', icon: 'mic', kind: 'A', actionId: 'mock.speak', order: 10 },
  ],

  // 模块私有状态。中枢不碰它，快照归中枢（§2.5.8）。
  _sessions: [],
  _cards: new Map(),
  _timer: null,
  _speakTimer: null,
  _n: 0,

  async start(ctx) {
    this._ctx = ctx;
    const ids = ctx.config.sessionIds;
    this._sessions = SEED_SESSIONS.map((s, i) => ({
      ...s,
      id: ids[i] ?? `${s.app}:${s.title}`, // 稳定 id，不随机
    }));
    this._cards = new Map(CARDS.map((c) => [c.id, { ...c }]));
    this._n = 0;

    // §2.5.8：ctx.snapshot() 已删，重启后的初值由 start() 主动 emit 一次
    for (const c of this._cards.values()) ctx.emit({ type: 'metric', payload: { ...c } });
    for (const s of this._sessions) ctx.emit({ type: 'session', payload: { ...s } });
    ctx.emit({
      type: 'metric',
      payload: { id: 'summary', label: '状态', value: '都好着，能聊（mock）', level: 'ok' },
    });

    this._timer = setInterval(() => this._tick(), ctx.config.tickMs);
    ctx.log('info', `mock 已启动，每 ${ctx.config.tickMs}ms 一跳`);
  },

  async stop() {
    // §2.11 断言 6：幂等 —— 调两次不抛
    if (this._timer) { clearInterval(this._timer); this._timer = null; }
    clearTimeout(this._speakTimer);
    this._speakTimer = null;
    this._ctx = null;
  },

  _tick() {
    const ctx = this._ctx;
    if (!ctx) return;
    this._n += 1;

    // stream：五类里的第三类，V1 限 10Hz / 200 条（§2.5.4）。
    // tickMs 默认 1200ms，远低于限频，正常跑不会触发 throttled。
    ctx.emit({
      type: 'stream',
      payload: { id: 'mock.tick', sample: { n: this._n, wave: Math.round(Math.sin(this._n / 4) * 50 + 50) }, ts: Date.now() },
    });

    // 播放中的会话进度往前走；到 100 回头。稳态不轮换（📌 用户明确要求）。
    let changed = false;
    for (const s of this._sessions) {
      if (!s.playing) continue;
      s.prog = s.prog >= 100 ? 0 : Math.min(100, s.prog + 1);
      changed = true;
    }
    if (changed) for (const s of this._sessions) ctx.emit({ type: 'session', payload: { ...s } });
  },

  // 按 app / id / 标题片段找会话（壳发的是 app 名）
  _find(key) {
    if (!key) return this._sessions[0] ?? null;
    const k = String(key).toLowerCase();
    return this._sessions.find((s) => (
      s.id.toLowerCase() === k
      || String(s.app).toLowerCase() === k
      || s.id.toLowerCase().includes(k)
      || String(s.app).toLowerCase().includes(k)
    )) ?? null;
  },

  _setCard(ctx, id, patch) {    const c = this._cards.get(id);
    if (!c) return;
    Object.assign(c, patch);
    ctx.emit({ type: 'metric', payload: { ...c } });
  },

  async onAction(action, ctx) {
    const decl = ACTIONS.find((a) => a.id === action.id);
    if (!decl) throw new Error(`mock 不认识动作 "${action.id}"`);

    // §2.6 硬约束 4：不许信任调用方
    const checked = validate(decl.payloadSchema, action.payload ?? {});
    if (!checked.ok) throw new Error(`payload 不合法：${checked.errors.join('; ')}`);
    const payload = checked.value;

    switch (action.id) {
      case 'mock.nudge':
        ctx.emit({ type: 'notice', payload: { title: '灵溪', text: '嗯？我在。', level: 'info' } });
        return;
      case 'mock.game_on':
        this._setCard(ctx, 'memory', { value: '打游戏时关着', level: 'off' });
        this._setCard(ctx, 'voice', { value: '已让出显存', level: 'warn' });
        ctx.emit({ type: 'notice', payload: { title: '打游戏模式', text: '（假）已让出显存', level: 'warn' } });
        return;
      case 'mock.game_off':
        this._setCard(ctx, 'voice', { value: 'Edge 女声', level: 'ok' });
        ctx.emit({ type: 'notice', payload: { title: '恢复了', text: '（假）语音已回来', level: 'info' } });
        return;
      case 'mock.setVolume': {
        const s = this._sessions.find((x) => x.id === payload.session);
        if (!s) throw new Error(`没有这个会话：${payload.session}`);
        s.vol = payload.vol;
        ctx.emit({ type: 'session', payload: { ...s } });
        return;
      }
      // —— 媒体动作别名：壳统一发 audio.* ——
      case 'audio.playPause': {
        const s = this._find(payload.app ?? payload.session);
        if (!s) throw new Error(`没有匹配的会话：${payload.app ?? payload.session ?? '(空)'}`);
        s.playing = !s.playing;
        ctx.emit({ type: 'session', payload: { ...s } });
        return;
      }
      case 'audio.setVolume': {
        const s = this._find(payload.app ?? payload.session);
        if (!s) throw new Error(`没有匹配的会话：${payload.app ?? payload.session ?? '(空)'}`);
        s.vol = payload.percent;
        ctx.emit({ type: 'session', payload: { ...s } });
        return;
      }
      case 'mock.togglePlay': {
        const s = this._sessions.find((x) => x.id === payload.session);
        if (!s) throw new Error(`没有这个会话：${payload.session}`);
        s.playing = !s.playing;
        ctx.emit({ type: 'session', payload: { ...s } });
        return;
      }
      case 'mock.say':
        // 走 §2.5.6 的独立 chat 队列（notice.chat:true），在没有 brain 时先验通路
        ctx.emit({
          type: 'notice',
          payload: { title: '灵溪', text: payload.text ?? '（mock 回话）', level: 'info', chat: true },
          correlationId: action.correlationId,
        });
        return;
      case 'mock.speak': {
        // 语音气泡：notice{voice:true} 带「她正在说的那句话」，voice.state 是灯
        this._setCard(ctx, 'voice', { value: '正在说话', level: 'ok' });
        ctx.emit({ type: 'metric', payload: { id: 'voice.state', label: '语音', value: 'speaking', level: 'ok' } });
        ctx.emit({
          type: 'notice',
          payload: {
            title: '灵溪',
            text: '嗯，我在。……听见了。',
            level: 'info',
            voice: true,
            durationMs: 3200,
          },
        });
        clearTimeout(this._speakTimer);
        this._speakTimer = setTimeout(() => {
          if (!this._ctx) return;
          this._ctx.emit({ type: 'metric', payload: { id: 'voice.state', label: '语音', value: 'idle', level: 'off' } });
          this._setCard(this._ctx, 'voice', { value: 'Edge 女声', level: 'ok' });
        }, 3400);
        return;
      }
      default:
        throw new Error(`mock 未实现动作 "${action.id}"`);
    }
  },
};
