// 事件总线：五类封套（架构文档 §2）+ per-source seq（§2.5.1）+ 私货拦截（§2.6 硬约束 1）。
//
// 封套是唯一契约：
//   { v:1, type, source, ts, seq, payload, correlationId?, topic? }
// source 由中枢填，适配器填了也一律覆盖 —— 否则适配器能冒充 hub（§2.6 硬约束 5）。

export const API_VERSION = 1;
export const TYPES = ['session', 'metric', 'stream', 'action', 'notice'];
export const RESERVED_SOURCES = ['hub', 'shell'];
export const RESERVED_ACTION_IDS = ['chat'];

const ENVELOPE_KEYS = ['v', 'type', 'source', 'ts', 'seq', 'payload', 'correlationId', 'topic'];

// 适配器可以发的 payload 字段。stale / staleSince 不在此列 ——
// 那两个是中枢在生成快照时加的（§2.5.3），适配器发了就是私货。
export const PAYLOAD_KEYS = {
  session: ['id', 'kind', 'title', 'app', 'playing', 'prog', 'durationMs', 'positionMs', 'vol', 'systemVol', 'cover', 'gone'],
  // fix = 「这盏灯坏了该按哪个动作」（可选；卡片红灯格可点它，见架构 §13.20）
  metric: ['id', 'label', 'value', 'unit', 'level', 'fix', 'fixLabel'],
  stream: ['id', 'sample', 'ts'],
  // 2026-11-27 V1.1：confirmDetail 用于 code_run 确认界面显示「实际代码+六项信息」。
  // 只加这一个白名单字段；result 等内部字段仍不许夹私货（capabilities.test 有断言）。
  action: ['id', 'label', 'target', 'payload', 'danger', 'state', 'error', 'origin', 'confirmDetail'],
  // 2026-11-21：openUrl / webAsk 是「让壳去做一件事」的随行指令（开网页、写剪贴板），不是私货
  // 2026-11-24：mood 给 Live2D 切表情（壳 main.js 读 p.mood）；2026-11-25：stream 让壳走播放队列而不是打断式。
  // 两个字段壳端都已实现，之前漏进白名单导致 tts.speak 合成完却在广播时被拒（发声失败）。
  // 2026-11-26：turnId 是话轮标记，同一次 tts.speak 切出的所有句共用，壳端据此在 F3 静音待命时
  // 区分「原话后续句（存断点不播）」和「插话回应（新 turn 正常播）」。
  // 2026-11-29：session 是会话键（qq:group:xxx / qq:private:xxx）。中枢靠它区分群聊与私聊——
  // 群聊回话只发到群、不在本机音箱念；channel 只有 'qq' 分不出来。属治理信息，壳端可忽略。
  notice: ['title', 'text', 'level', 'source', 'ts', 'chat', 'droppedCount', 'voice', 'durationMs', 'channel', 'session', 'userText', 'proactive', 'deskSound', 'playAudio', 'quiet', 'alarm', 'openUrl', 'webAsk', 'mood', 'stream', 'turnId'],
};

export const LEVELS = {
  metric: ['ok', 'warn', 'bad', 'off'],
  notice: ['info', 'warn', 'alert'],
};

export class BusError extends Error {
  constructor(message, detail) {
    super(message);
    this.name = 'BusError';
    this.detail = detail;
  }
}

export class Bus {
  #seq = new Map();          // source -> 已发出的最大 seq
  #subs = new Set();

  constructor({ startedAt, onEvent, log }) {
    this.startedAt = startedAt;
    this.onEvent = onEvent;  // 同步回调：中枢侧状态缓存（§2.5.8）在这里更新
    this.log = log;
  }

  subscribe(fn) {
    this.#subs.add(fn);
    return () => this.#subs.delete(fn);
  }

  lastSeq(source) {
    return this.#seq.get(source) ?? 0;
  }

  seqMap() {
    return Object.fromEntries(this.#seq);
  }

  // 适配器入口。source 强制覆盖成适配器自己的 id。
  emitFromAdapter(adapterId, event) {
    if (event && typeof event === 'object' && 'source' in event && event.source !== adapterId) {
      this.log?.warn(adapterId, 'emit 里带了别人的 source，已覆盖', {
        claimed: event.source,
      });
    }
    if (event && typeof event === 'object' && 'seq' in event) {
      throw new BusError('适配器不许自己填 seq（§2.6：中枢补 v/ts/seq）');
    }
    return this.#dispatch(adapterId, event);
  }

  // 中枢自己的入口（action 状态机、限频通知、加载失败广播）。
  emitFromHub(event) {
    return this.#dispatch('hub', event);
  }

  #dispatch(source, event) {
    if (!event || typeof event !== 'object') {
      throw new BusError('事件必须是对象');
    }
    const envelope = this.#stamp(source, event);
    this.#assertEnvelope(envelope);

    const seq = (this.#seq.get(source) ?? 0) + 1;
    this.#seq.set(source, seq);
    envelope.seq = seq;

    // 先同步更新缓存，再推给连接 —— §2.5.2 要求「快照与推送同一 tick 切换，中间不能 await」，
    // 成立的前提就是这一步全同步（§2.5.8）。
    this.onEvent?.(envelope);
    for (const fn of this.#subs) fn(envelope);
    return envelope;
  }

  #stamp(source, event) {
    const { type, payload, correlationId, topic } = event;
    const envelope = {
      v: API_VERSION,
      type,
      source,
      ts: Date.now(),
      seq: 0,
      payload: payload ?? {},
    };
    if (correlationId !== undefined) envelope.correlationId = correlationId;
    // §2.5.4：stream 的订阅 topic 字段已预留，V1 全量推、恒填 null；其余类型不带。
    if (type === 'stream') envelope.topic = topic ?? null;
    return envelope;
  }

  #assertEnvelope(e) {
    for (const key of Object.keys(e)) {
      if (!ENVELOPE_KEYS.includes(key)) {
        throw new BusError(`封套出现未知字段 "${key}"（不许夹私货）`, { type: e.type, source: e.source });
      }
    }
    if (e.v !== API_VERSION) throw new BusError(`封套版本 ${e.v} 不是 ${API_VERSION}`);
    if (!TYPES.includes(e.type)) throw new BusError(`未知事件类型 "${e.type}"`, { allowed: TYPES });

    const allowed = PAYLOAD_KEYS[e.type];
    for (const key of Object.keys(e.payload ?? {})) {
      if (!allowed.includes(key)) {
        throw new BusError(`${e.type} 的 payload 出现未知字段 "${key}"（不许夹私货）`, {
          source: e.source, allowed,
        });
      }
    }

    if (e.type === 'metric' && e.payload.level !== undefined && !LEVELS.metric.includes(e.payload.level)) {
      throw new BusError(`metric.level "${e.payload.level}" 非法`, { allowed: LEVELS.metric });
    }
    if (e.type === 'notice' && e.payload.level !== undefined && !LEVELS.notice.includes(e.payload.level)) {
      throw new BusError(`notice.level "${e.payload.level}" 非法`, { allowed: LEVELS.notice });
    }
    if (e.type !== 'action' && e.type !== 'notice' && e.correlationId !== undefined) {
      throw new BusError(`correlationId 只用于 action / notice，${e.type} 不许带`);
    }
    if (e.type === 'session' && e.payload.kind !== undefined && !['music', 'video'].includes(e.payload.kind)) {
      // 架构文档 §2 写 kind(music/video/…) —— 省略号留了扩展位，所以这里只警告不拒收。
      this.log?.warn(e.source, `session.kind "${e.payload.kind}" 不在已知的 music/video 里`);
    }
  }
}
