// action 状态机 —— 架构文档 §2.5.5。
//
//   pending → (danger? confirming →) executing → done | failed | cancelled
//
// 要点：
// - 危险动作必须走 confirming，不允许壳侧直接 executing（§2.5.5）。
// - 壳崩在 confirming 中途：超时（默认 60s）自动转 cancelled 并广播。
// - `chat` 是保留 action id，路由目标固定是 brain，不靠 target 猜（§2.6 硬约束 8）；
//   chat 复用状态机但跳过 confirming（§2.10.1 b）。
// - 已在 confirming/executing 的 action 拒绝第二次 confirm（§2.5.6）。
// - 状态变化由中枢发出，source 恒为 'hub' —— 中枢拿适配器 id 发事件就是冒充（§2.5.4）。

import { SYSTEM_ACTIONS } from './system.js';
// origin 白名单只认一份：源头在 core/action/request.js，这里引用，别各写一遍
import { ORIGINS } from './core/action/request.js';
import { normalizeSource } from './core/goal/aggregate.js';
import { CAPABILITIES } from './capabilities.js';
import { featureView, checkRequires, validateManifest } from './feature-manifest.js';

const CONFIRM_TIMEOUT_MS = 60_000;
const RELOAD_ACTION = SYSTEM_ACTIONS[0].id;

// 2026-11-27 V1.1：给 code_run 确认界面显示「实际执行的代码 + 六项信息」。
// 只从 payload.args 抽字段并算代码哈希；不碰文件系统、不执行、不解析 stdout。
// code 用 textContent 渲染是壳的事；这里只保证传出去的是纯数据字符串。
function buildCodeConfirmDetail(payload) {
  if (payload?.tool !== 'code_run') return {};
  const a = Array.isArray(payload.args) ? payload.args : [];
  const code = String(a[1] ?? '');
  let codeHash = null;
  try { codeHash = createHash('sha256').update(Buffer.from(code, 'utf8')).digest('hex'); } catch { /* 忽略 */ }
  return {
    confirmDetail: {
      lang: String(a[0] ?? ''),
      code,
      codeHash,
      reason: String(a[2] ?? '').slice(0, 300),
      cwd: '(以配置的工作目录为准)',
      willWriteFiles: null,            // 不静态猜测；风险声明已明示「以当前用户权限为边界」
      timeoutMs: Number(a[3]) > 0 ? Number(a[3]) : null,
      boundary: '当前 Windows 用户权限（非工作目录沙箱）',
    },
  };
}

import { buildDiag, copyToClipboard } from './diag.js';
import { readFileSync, writeFileSync as writeFileSyncFs, existsSync } from 'node:fs';
import { store } from './store/index.js';
import { runWithContract, validateArgs } from './core/action/contract.js';
import { LOCKED_TO_ASK } from './core/permission/capability-matrix.js';
import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';

export class ActionManager {
  #bus;
  #registry;
  #log;
  #inflight = new Map(); // correlationId -> { id, state, target, danger, timer }
  #records = new Map();  // correlationId -> { state, payloadHash }（落盘的最后状态）
  #waiters = new Map();  // correlationId -> resolve（等终态用）
  #qq = null;           // QQ 桥启停（hub/qqStart 等用）
  #life = null;         // 作息/主动行为
  #speaker = null;      // 「她说一句到 QQ」的出口（V2 T2.3b：主动消息也走 ActionManager）
  #governance = null;   // V2 T3：观察治理（permissions / observations / candidates / memoryAdd）
  #settings = null;     // 运行开关（群对话等）
  #config = null;       // 部署配置（featureManifest 读 config 开关的实际值）
  #switchBrain = null;  // 换大脑模型（hub/switchBrain 用）
  #brainPresets = null; // 可选的模型预设清单
  #switchVoice = null;  // 换 TTS 音色（hub/switchVoice 用，2026-11-25）
  #addVoice = null;     // 添加本地音色（hub/addVoice 用，2026-12-03）
  #deleteVoice = null;  // 删除自定义音色（hub/deleteVoice 用，2026-12-03）
  #allowQqGroup = null; // 加 QQ 群白名单（hub/qqAllowGroup 用，2026-12-03）
  #switchTtsProvider = null; // 换 TTS 引擎（hub/switchTtsProvider 用，2026-11-26）
  #switchQqRoute = null; // QQ 通路切换（hub/switchQqRoute 用）
  #code = null;          // 改代码的任务授权（hub/codeGrant 用）
  #filesMode = null;
  #capabilityPolicy = null;  // 能力级 allow/ask/deny 策略（hub/capabilityPolicy 用）     // 文件权限两档（hub/filesMode 用）
  #raidCompanion = null;     // 2026-11-25：信息面板「副本陪玩」开关
  #playCompanion = null;     // 2026-12-05：信息面板「解说陪玩」开关
  #fullAccess = null;        // 2026-11-27：完全权限（只跳逐次确认；不改 listTools().danger）
  #file = null;

  constructor({ bus, registry, log, actionsFile, qq, life, settings, config, switchBrain, brainPresets, switchQqRoute, switchVoice, switchTtsProvider, addVoice, deleteVoice, allowQqGroup, speaker, governance, codeSession, filesMode, capabilityPolicy, raidCompanion, playCompanion, fullAccess }) {
    this.#bus = bus;
    this.#registry = registry;
    this.#log = log;
    this.#file = actionsFile ?? null;
    this.#qq = qq ?? null;
    this.#life = life ?? null;
    this.#speaker = speaker ?? null;
    this.#governance = governance ?? null;
    this.#settings = settings ?? null;
    this.#config = config ?? null;
    this.#switchBrain = switchBrain ?? null;
    this.#brainPresets = brainPresets ?? null;
    this.#switchVoice = switchVoice ?? null;
    this.#addVoice = addVoice ?? null;
    this.#deleteVoice = deleteVoice ?? null;
    this.#allowQqGroup = allowQqGroup ?? null;
    this.#switchTtsProvider = switchTtsProvider ?? null;
    this.#switchQqRoute = switchQqRoute ?? null;
    this.#code = codeSession ?? null;
    this.#filesMode = filesMode ?? null;
    this.#capabilityPolicy = capabilityPolicy ?? null;
    this.#raidCompanion = raidCompanion ?? null;
    this.#playCompanion = playCompanion ?? null;
    this.#fullAccess = typeof fullAccess === 'function' ? fullAccess : (() => false);
  }

  // Phase 6：浏览器只读连接由中枢注入（测试与单独运行时也可后挂）
  setBrowser(browser) {
    this.#browser = browser ?? null;
    this.#emitBrowserMetric();
    return this;
  }

  // 「感官」：语音 / 看屏幕 / 桌面控制（都是中枢注入，适配器拿不到）
  attachSenses({ asr = null, vision = null, desktop = null, stopSpeaking = null } = {}) {
    this.#senses = { asr, vision, desktop, stopSpeaking };
    return this;
  }

  #hash(payload) {
    try { return createHash('sha256').update(JSON.stringify(payload ?? {})).digest('hex').slice(0, 16); }
    catch { return 'nohash'; }
  }

  // 目标的来源：先看**请求来源**，再看 payload。
  //   origin='brain' → 一律按模型处理（payload 写 user 也不许洗白）；
  //   origin='hub'   → 缺省当 'hub'（系统只能 expire，权限比 user 小）；
  //   其余（壳）     → 缺省当 'user'；显式给了就规范化，不认识的值直接抛（fail-closed）。
  #goalBy(raw, origin) {
    const from = String(origin ?? '');
    if (from === 'brain') return 'brain';
    if (raw == null || raw === '') return from === 'hub' ? 'hub' : 'user';
    return normalizeSource(raw);
  }

  #browser = null;       // Phase 6：浏览器只读连接（CDP）
  #senses = null;        // 感官：{ asr, vision, desktop, stopSpeaking }
  // 浏览器：连没连上，挂成指标（壳的灯能看见）
  #emitBrowserMetric() {
    if (!this.#browser) return;
    try {
      const s = this.#browser.status();
      this.#bus.emitFromHub({
        type: 'metric',
        payload: { id: 'browser.cdp', label: '浏览器', value: s.connected ? s.port : 0, unit: s.connected ? '端口' : '', level: s.connected ? 'ok' : 'off' },
      });
    } catch { /* 指标失败不影响动作 */ }
  }

  // 目标域的两个指标：还开着的、该看一眼的
  #emitGoalMetrics() {
    const g = this.#governance;
    if (!g?.goals) return;
    try {
      const open = g.goals.list({ includeTerminal: false });
      this.#bus.emitFromHub({ type: 'metric', payload: { id: 'goal.open', label: '开着的目标', value: open.length, unit: '个', level: open.length ? 'ok' : 'off' } });
      const due = g.goals.dueForCheck(Date.now());
      if (due.length) {
        this.#bus.emitFromHub({ type: 'metric', payload: { id: 'goal.checkDue', label: '该看的目标', value: due.length, unit: '个', level: 'warn' } });
      }
    } catch { /* 指标失败不影响动作 */ }
  }

  // 改代码授权状态：贴在「改代码」开关的标签后（开/关），点一下就能看出当前授权没
  #emitCodeMetric() {
    if (!this.#code) return;
    try {
      const on = !!this.#code.active();
      this.#bus.emitFromHub({
        type: 'metric',
        payload: { id: 'code.grant', label: '改代码', value: on ? '开' : '关', level: on ? 'warn' : 'off' },
      });
    } catch { /* 指标失败不影响动作 */ }
  }

  // 完全权限开关状态（贴在信息卡「权限」按钮后）
  #emitFullAccessMetric() {
    try {
      const on = this.#fullAccess() === true;
      this.#bus.emitFromHub({
        type: 'metric',
        payload: { id: 'fullAccess', label: '权限', value: on ? '全' : '严', level: on ? 'warn' : 'off' },
      });
    } catch { /* 指标发不出去不影响动作 */ }
  }

  // 供中枢启动时广播一次当前状态
  emitFullAccessMetric() { this.#emitFullAccessMetric(); }

  // 桌面图标在不在（贴在「桌面图标」一键切换后）
  #emitShortcutMetric() {
    if (!this.#qq?.hasDesktopShortcut) return;
    try {
      const on = !!this.#qq.hasDesktopShortcut();
      this.#bus.emitFromHub({
        type: 'metric',
        payload: { id: 'desktop.shortcut', label: '桌面图标', value: on ? '有' : '无', level: on ? 'ok' : 'off' },
      });
    } catch { /* 指标失败不影响动作 */ }
  }

  // 观察治理的两个指标：还开着几条授权、待确认的推断有几条
  #emitObservationMetrics() {
    const g = this.#governance;
    if (!g) return;
    try {
      const grants = g.permissions?.list?.() ?? [];
      this.#bus.emitFromHub({ type: 'metric', payload: { id: 'permission.observing', label: '观察授权', value: grants.length, unit: '条', level: grants.length ? 'ok' : 'off' } });
      const pending = g.candidates?.size ?? 0;
      this.#bus.emitFromHub({ type: 'metric', payload: { id: 'observation.pending', label: '待确认推断', value: pending, unit: '条', level: pending ? 'warn' : 'ok' } });
    } catch { /* 指标发不出去不影响动作 */ }
  }

  // 被拒也落审计（decision=denied），审计里能回答「为什么没让执行」
  // requestMeta（V2 T2.1/T2.2）：被拒的请求也得能追回意图，否则「谁想干什么被拦了」查不到
  #recordDenied({ id, target, origin, correlationId, reason, requestMeta = null }) {
    if (!this.#file) return;
    try {
      const identity = {};
      if (requestMeta?.requestId) identity.requestId = requestMeta.requestId;
      if (requestMeta?.idempotencyKey) identity.idempotencyKey = requestMeta.idempotencyKey;
      if (requestMeta?.intentKey) identity.intentKey = requestMeta.intentKey;
      if (Array.isArray(requestMeta?.dropped) && requestMeta.dropped.length) identity.dropped = requestMeta.dropped;
      // B1：审计走统一存储的同步口（进终态前必须已在盘上）。traceId 只在有值时才写（B4 才生成）。
      store.appendJsonlSync(this.#file, {
        ts: new Date().toISOString(),
        correlationId: correlationId ?? null,
        id,
        target,
        origin: String(origin ?? ''),
        state: 'denied',
        decision: 'denied',
        error: reason ?? null,
        params: null,
        payloadHash: null,
        ...identity,
      }, { traceId: requestMeta?.traceId });
    } catch { /* 审计失败不影响拒绝 */ }
  }

  // 三段记录：accepted / executing / terminal(done|failed|cancelled|unknown)
  // 幂等窗口 10 分钟；超过窗口的 cid 可以重新使用（评审 §13.3）
  #pruneRecords() {
    const ttl = 10 * 60 * 1000;
    const now = Date.now();
    for (const [cid, rec] of this.#records) {
      if (now - (rec.ts ?? 0) > ttl) this.#records.delete(cid);
    }
    if (this.#records.size <= 2000) return;
    // 仍超上限：按最旧淘汰。**不能再按 ttl 过滤**——上面的循环已经把过期的删完了，
    // 再滤一次必然为空，这一整段等于死代码（2026-11-15 审核抓到）。
    const olds = [...this.#records.entries()]
      .sort((x, y) => (x[1].ts ?? 0) - (y[1].ts ?? 0));
    for (const [cid] of olds.slice(0, this.#records.size - 2000)) this.#records.delete(cid);
  }

  #record(entry, state) {
    if (!this.#file) return;
    try {
      // V2 T2.1：请求身份只在有时才写，老记录形状不变（下游按字段读，不看键数）
      const requestMeta = {};
      if (entry.requestId) requestMeta.requestId = entry.requestId;
      if (entry.idempotencyKey) requestMeta.idempotencyKey = entry.idempotencyKey;
      if (entry.intentKey) requestMeta.intentKey = entry.intentKey;
      if (Array.isArray(entry.dropped) && entry.dropped.length) requestMeta.dropped = entry.dropped;
      // 2026-11-27：完全权限期间放行的危险动作，事后按此字段逐条筛
      if (entry.fullAccess) requestMeta.fullAccess = true;
      if (entry.fullAccessLocked) requestMeta.fullAccessLocked = true;
      // B1：统一存储的同步口；B4 的 traceId 会从这里透传进审计行
      store.appendJsonlSync(this.#file, {
        ts: new Date().toISOString(),
        correlationId: entry.correlationId,
        id: entry.id,
        target: entry.target,
        danger: !!entry.danger,
        origin: entry.origin ?? null,
        params: entry.paramsDigest ?? null,
        // 执行过就是放行过：failed 只说明它失败了，不代表「没让执行」。
        // 真正的拒绝只从 #recordDenied 出（2026-11-15 审核：原来 failed 全记成 denied，账上分不清）。
        decision: entry.decision ?? 'allowed',
        error: entry.error ?? null,
        state,
        payloadHash: entry.payloadHash ?? null,
        ...requestMeta,
      }, { traceId: entry.traceId });
    } catch (err) {
      this.#log?.write?.('warn', 'hub', `动作记录写盘失败：${String(err?.message ?? err)}`);
    }
    this.#records.set(entry.correlationId, { state, payloadHash: entry.payloadHash ?? null, ts: Date.now() });
  }

  // 启动时扫一遍：没到终态的动作标成 unknown（不自动重试）、按 30 天轮转、建索引
  async load() {
    if (!this.#file || !existsSync(this.#file)) return { unknown: 0, kept: 0, dropped: 0 };
    let rawLines = [];
    try {
      rawLines = readFileSync(this.#file, 'utf8').split('\n').filter(Boolean);
    } catch { return { unknown: 0, kept: 0, dropped: 0 }; }

    // §13.3：保留 30 天，最多 5000 行（超出按时间裁）
    const cutoff = Date.now() - 30 * 24 * 3600 * 1000;
    const kept = [];
    let dropped = 0;
    for (const line of rawLines) {
      let o;
      try { o = JSON.parse(line); } catch { dropped += 1; continue; }
      const t = Date.parse(o.ts ?? '') || 0;
      if (t && t < cutoff) { dropped += 1; continue; }
      kept.push(line);
    }
    const lines = kept.slice(-5000);

    const last = new Map();
    for (const line of lines) {
      try {
        const o = JSON.parse(line);
        last.set(o.correlationId, o);
      } catch { /* 坏行跳过 */ }
    }

    let unknown = 0;
    const unknownLines = [];
    for (const [cid, o] of last) {
      const terminal = ['done', 'failed', 'cancelled', 'unknown'].includes(o.state);
      this.#records.set(cid, { state: o.state, payloadHash: o.payloadHash ?? null, ts: Date.now() });
      if (!terminal) {
        unknown += 1;
        if (this.#file) {
          try {
            // V2 T2.1：中断的记录也要带上请求身份，否则重启后「这条 unknown 来自哪条意图」永远查不回来
            const carry = {};
            if (o.requestId) carry.requestId = o.requestId;
            if (o.idempotencyKey) carry.idempotencyKey = o.idempotencyKey;
            if (o.intentKey) carry.intentKey = o.intentKey;
            if (Array.isArray(o.dropped) && o.dropped.length) carry.dropped = o.dropped;
            unknownLines.push(JSON.stringify({ ts: new Date().toISOString(), correlationId: cid, id: o.id, target: o.target, danger: !!o.danger, origin: o.origin ?? null, state: 'unknown', payloadHash: o.payloadHash ?? null, ...carry }));
          } catch { /* 忽略 */ }
        }
        this.#records.set(cid, { state: 'unknown', payloadHash: o.payloadHash ?? null, ts: Date.now() });
      }
    }
    // 落盘压缩后的结果（30 天 / 5000 行）
    try { writeFileSyncFs(this.#file, [...lines, ...unknownLines].join('\n') + (lines.length || unknownLines.length ? '\n' : ''), 'utf8'); } catch { /* 忽略 */ }
    if (unknown) this.#log?.write?.('warn', 'hub', `上次有 ${unknown} 个动作没到终态，已标 unknown（不自动重试）`);
    if (dropped) this.#log?.write?.('info', 'hub', `动作记录轮转：丢弃 ${dropped} 行（超 30 天或坏行）`);
    return { unknown, kept: lines.length, dropped };
  }

  get inflight() { return this.#inflight; }

  #emit(entry, extra = {}) {
    return this.#bus.emitFromHub({
      type: 'action',
      payload: {
        id: entry.id,
        label: entry.label,
        target: entry.target,
        danger: entry.danger,
        state: entry.state,
        // 谁发起的：事件环靠它区分「她自己做的」与「壳/别人做的」。
        // 不带上就会把用户点的动作说成「我刚做成了」（复核 Phase5 #1）。
        origin: entry.origin,
        ...(entry.error !== undefined ? { error: entry.error } : {}),
        // 2026-11-27 V1.1：只白名单透传 code_run 的确认详情，不把 result 等内部字段漏进 payload
        ...(entry.confirmDetail ? { confirmDetail: entry.confirmDetail } : {}),
        ...extra,
      },
      correlationId: entry.correlationId,
    });
  }

  #transition(entry, state, extra = {}) {
    entry.state = state;
    if (['done', 'failed', 'cancelled'].includes(state)) {
      try {
        this.#bus.emitFromHub({
          type: 'metric',
          payload: {
            id: 'last',
            label: '最近一次动作',
            value: String(entry.label ?? entry.id ?? ''),
            unit: state === 'done' ? '完成' : state === 'cancelled' ? '取消' : '失败',
            level: state === 'done' ? 'ok' : 'warn',
          },
        });
      } catch { /* 指标失败不影响动作 */ }
    }
    Object.assign(entry, extra);
    if (['executing', 'confirming'].includes(state)) this.#record(entry, state);
    if (['done', 'failed', 'cancelled'].includes(state)) this.#record(entry, state);
    const out = this.#emit(entry);
    if (['done', 'failed', 'cancelled', 'unknown'].includes(state) && this.#waiters.has(entry.correlationId)) {
      const resolve = this.#waiters.get(entry.correlationId);
      this.#waiters.delete(entry.correlationId);
      resolve({ state, result: entry.result, error: entry.error });
    }
    return out;
  }

  // 等某个动作到终态（含 unknown），给内部调用方用
  waitTerminal(correlationId, timeoutMs = 60_000) {
    return new Promise((resolve) => {
      // 终态先到时要把定时器清掉：不清的话，每个确认过的动作都会留下一个 60 秒的
      // Timeout 句柄，进程（尤其测试）就一直退不出去（2026-11-13 复核实测）。
      let timer = null;
      const done = (v) => {
        if (timer) clearTimeout(timer);
        timer = null;
        this.#waiters.delete(correlationId);
        resolve(v);
      };
      this.#waiters.set(correlationId, done);
      timer = setTimeout(() => {
        if (this.#waiters.has(correlationId)) done({ state: 'timeout' });
      }, timeoutMs);
      timer.unref?.();
    });
  }

  // LLM 工具走这里 —— 和菜单动作同一套治理：审计、danger、幂等、终态
  // meta（V2 T2.1）：resolver 签出的请求身份 { requestId, idempotencyKey, intentKey, dropped }。
  // 它**不改变执行语义**（仍是一次调用一个新 correlationId），只是把「这次执行来自哪个请求」记进审计，
  // 否则同一意图的多次执行在账上互不相干，模型试探伪造字段也看不到。
  async execTool(toolId, args = [], origin = 'brain', meta = null) {
    const tool = (this.#registry.listTools?.() ?? []).find((t) => t.id === toolId);
    if (!tool) throw new Error('没有这个工具：' + toolId);
    // V2 T2.2：执行前先看过期。请求是中枢签的，过期说明它已经不该被执行了。
    if (meta?.expiresAt && Date.now() > Number(meta.expiresAt)) {
      this.#log?.write?.('warn', 'hub', `拒绝过期请求（${toolId}）`);
      this.#recordDenied({ id: 'exec.run', target: 'exec', origin, correlationId: null, reason: '请求已过期', requestMeta: meta });
      const err = new Error('请求已过期，不执行');
      err.code = 'REQUEST_EXPIRED';
      throw err;
    }
    const correlationId = randomUUID();
    const r = await this.request({
      id: 'exec.run',
      target: 'exec',
      payload: { tool: toolId, args },
      correlationId,
      origin,
      danger: !!tool.danger,
      requestMeta: meta,
    });
    if (r.state === 'confirming') return { needConfirm: true, correlationId, tool };
    return { ...r, correlationId };
  }

  // 网关层直接拒掉的请求（重复 cid、同号不同内容、非法 origin、未知动作）：
  // 也落一行 denied —— 否则账上「没有失败记录，但壳看见了失败事件」（2026-11-15 审核抓到）。
  denyExternal({ id, target, origin = 'shell', correlationId = null, reason = '' }) {
    this.#recordDenied({ id: id ?? 'unknown', target: target ?? null, origin, correlationId, reason });
  }

  // 同号是否还有在飞/在等确认的请求（给网关决定要不要推 failed 事件）
  inflightState(correlationId) {
    return this.#inflight.get(String(correlationId ?? ''))?.state ?? null;
  }

  // 人确认之后：只认这一个 correlationId，确认一次。
  // by 由调用方（适配器 ctx）按自己的 execOrigin 给：写死 'brain' 会让第二个执行适配器永远确认不了
  // 自己的危险动作（origin 检查拒掉 → 静默 60 秒超时，2026-11-15 审核抓到）。
  async confirmTool(correlationId, by = 'brain') {
    const p = this.waitTerminal(correlationId);   // 先挂 waiter
    const c = this.confirm(correlationId, by);    // 来源由调用方声明
    if (!c.ok) return { state: 'failed', error: c.reason };
    return await p;
  }

  // 壳请求执行一个动作。返回 correlationId 对应的最终状态由事件推送，不在这里等。
  async request({ id, target, payload, correlationId, origin = 'shell', danger = undefined, requestMeta = null }) {
    // §13.2：origin 只认这三个，调用方伪造其它值直接拒
    if (!ORIGINS.includes(origin)) {
      this.#log?.write?.('warn', 'hub', `拒绝非法 origin=${origin}（动作 ${id}）`);
      this.#recordDenied({ id, target, origin, correlationId, reason: '非法 origin' });
      throw new Error(`非法 origin：${origin}`);
    }
    if (!id) throw new Error('action 请求缺少 id');
    if (!correlationId) throw new Error('action 请求缺少 correlationId');
    // 2026-11-27：完全权限只能从信息面板开。必须在排队前拒 —— 否则大脑发一条
    // hub/fullAccess 会先进 confirming，再自己打字确认（origin 匹配）就把总开关开了。
    if (id === 'hub/fullAccess' && origin !== 'shell') {
      const err = new Error('完全权限只能从信息面板开关');
      err.code = 'FULL_ACCESS_SHELL_ONLY';
      this.#recordDenied({ id, target: 'hub', origin, correlationId, reason: err.message });
      throw err;
    }
    if (this.#inflight.has(correlationId)) {
      throw new Error(`correlationId ${correlationId} 已在飞行中，不许重复提交`);
    }

    this.#pruneRecords();
    const payloadHash = this.#hash(payload);
    // §13.3：同号必须同内容；同号不同内容一律拒（防止壳重发时换了 payload）
    const prev = this.#records.get(correlationId);
    if (prev) {
      if (prev.payloadHash && payloadHash && prev.payloadHash !== payloadHash) {
        throw new Error(`correlationId ${correlationId} 已用过且内容不同，拒绝`);
      }
      if (['done', 'failed', 'cancelled', 'unknown'].includes(prev.state)) {
        throw new Error(`correlationId ${correlationId} 已经结束（${prev.state}），不重放`);
      }
    }

    const resolved = this.#resolve(id, target);
    if (typeof danger === 'boolean') resolved.danger = danger;   // 显式入参，避免实例字段串台
    // 2026-11-25：exec.run 的标签原来恒为「执行工具」，确认条上根本看不出要干什么。
    // 换成具名工具的中文标签：确认条、事件环、壳的提示都跟着能读。
    if (id === 'exec.run' && payload?.tool) {
      const named = (this.#registry.listTools?.() ?? []).find((x) => x.id === payload.tool);
      if (named?.label) resolved.label = named.label;
    }
    // 没有显式 danger 时，回落成「这个动作自己声明的危险等级」。
    // 壳通道（gateway 不透传 danger）直接发 exec.run 也能拿到工具的 danger ——
    // 否则 danger:true 的工具会被当成安全的跑掉，一次确认都不要（2026-11-13 复核实测）。
    if (typeof danger !== 'boolean' && id === 'exec.run' && !resolved.danger) {
      const t = (this.#registry.listTools?.() ?? []).find((x) => x.id === payload?.tool);
      if (t?.danger) resolved.danger = true;
    }
    const entry = {
      id,
      correlationId,
      label: resolved.label ?? id,
      target: resolved.target,
      danger: resolved.danger,
      payloadHash,
      paramsDigest: (() => { try { return JSON.stringify(payload ?? {}).slice(0, 300); } catch { return ''; } })(),
      state: 'pending',
      handler: resolved.handler,
      payload: payload ?? {},
      origin,
      // V2 T2.1：请求身份（只进审计，不参与执行判定）
      requestId: requestMeta?.requestId ?? null,
      idempotencyKey: requestMeta?.idempotencyKey ?? null,
      intentKey: requestMeta?.intentKey ?? null,
      dropped: Array.isArray(requestMeta?.dropped) ? requestMeta.dropped : [],
      expiresAt: requestMeta?.expiresAt ?? null,
      // B4：同一趟对话里扇出的 N 个动作共享它；对外封套不出现
      traceId: requestMeta?.traceId ?? null,
    };
    this.#inflight.set(correlationId, entry);
    this.#record(entry, 'accepted');
    this.#emit(entry);

    // chat 是对话不是命令，不走二次确认（§2.10.1 b）
    // 2026-11-27 完全权限：只跳过「这一次要不要确认」（闸门 B），绝不改 entry.danger ——
    // executor.js:53 的会话资格闸门 A 靠这个值拦群聊；抹成 false 会让群里直接跑危险工具。
    // LOCKED_TO_ASK（记忆改写/撤回）永不跳：错记会悄悄扩散，且不该被一个总开关抹掉。
    const fullOn = this.#fullAccess() === true;
    const maySkip = fullOn && !LOCKED_TO_ASK.includes(id);
    if (fullOn && !maySkip) entry.fullAccessLocked = true; // 开了全权限但仍被锁住确认的动作
    if (maySkip && entry.danger) entry.fullAccess = true;  // 审计：危险但被模式放行
    const needsConfirm = entry.danger && id !== 'chat' && !maySkip;
    if (needsConfirm) {
      // 2026-11-27 V1.1：跑代码确认要显示「实际代码 + 六项信息」，不能只显示工具名。
      // 详情来自已盖章的 payload.args（brain 侧 bindJsonArgs 排成 [lang,code,reason,timeoutMs]）。
      // 只透传数据，不解析成指令；完整代码用 textContent 渲染，防止代码注入 UI。
      const extra = buildCodeConfirmDetail(payload);
      this.#transition(entry, 'confirming', extra);
      // 2026-11-27：code_run 的确认条带完整代码，用户要逐字读代码再决定，
      // 60 秒太短（真机连续三次超时取消）。这类确认不限时：不设自动取消 timer，
      // 也清掉请求 TTL（否则 confirm 时「请求已过期」那道闸照样拒）。
      // 只豁免带 confirmDetail 的 code_run，其他危险动作仍守 60s 窗口。
      if (extra.confirmDetail) {
        entry.expiresAt = null;
      } else {
        entry.timer = setTimeout(() => this.#timeout(correlationId), CONFIRM_TIMEOUT_MS);
      }
      return { state: 'confirming' };
    }
    const done = this.waitTerminal(correlationId);   // 先挂 waiter，避免 execute 太快丢终态
    await this.#execute(correlationId);
    const t = await done;
    return { state: t.state, result: t.result, error: t.error };
  }

  #resolve(id, target) {
    if (id === 'exec.run') {
      return {
        target: 'exec',
        label: '执行工具',
        danger: false,   // 真实 danger 由 request 的显式入参覆盖
        handler: async (payload) => {
          // B6 契约层：**壳通道也要过**。以前只在 executor 里校验，壳发 exec.run 就绕过去了
          // （2026-11-15 审核抓到：长度/枚举约束只对模型生效）。
          const verdict = validateArgs(payload.tool, payload.args ?? []);
          if (!verdict.ok) {
            const e = new Error(`参数不符合契约：${verdict.error.message}`);
            e.code = 'BAD_ARGS';
            throw e;
          }
          // B6：按契约的超时收口（默认 10s / 网络危险 30s）。到期按失败终态，别让动作挂着。
          const work = (async () => {
            const r = await this.#registry.runTool(payload.tool, payload.args ?? []);
            // 能力类工具（look/记忆/目标…）不回 {ok}；只有明确 ok===false 才算失败。
            // 以前写 `!r.ok` 会把「没写 ok 字段」全当失败（2026-11-16 看屏幕就栽在这，报「退出码 undefined」）。
            if (r && r.ok === false) throw new Error(r.error ?? ('退出码 ' + r.code));
            return r;
          })();
          return runWithContract(payload.tool, work, { timeoutMs: payload?.timeoutMs });
        },
      };
    }
    if (id === 'browser.start') {
      return {
        target: 'hub',
        label: '连浏览器（只读）',
        danger: true,
        handler: async (payload) => {
          if (!this.#browser) throw new Error('浏览器子系统没接上');
          try {
            return await this.#browser.start({ port: payload?.port, host: payload?.host });
          } finally {
            // 失败也要刷新指标：不能让壳上的灯继续亮着（复核 Phase6 #3 的尾巴）
            this.#emitBrowserMetric();
          }
        },
      };
    }
    if (id === 'browser.stop') {
      return {
        target: 'hub',
        label: '断开浏览器',
        danger: false,
        handler: async () => {
          if (!this.#browser) throw new Error('浏览器子系统没接上');
          const r = this.#browser.stop();
          this.#emitBrowserMetric();
          return r;
        },
      };
    }
    if (id === 'browser.observe') {
      return {
        target: 'hub',
        label: '看当前标签页',
        danger: false,
        handler: async () => {
          if (!this.#browser) throw new Error('浏览器子系统没接上');
          const r = await this.#browser.observeTabs();
          this.#emitBrowserMetric();
          return r;
        },
      };
    }
    if (id === 'browser.page') {
      return {
        target: 'hub',
        label: '读当前页面正文',
        // 会读到整页内容，按危险动作走确认
        danger: true,
        handler: async (payload) => {
          if (!this.#browser) throw new Error('浏览器子系统没接上');
          return await this.#browser.readPage({ tabId: payload?.tabId ?? '', maxChars: payload?.maxChars });
        },
      };
    }
    if (id === 'vision.look') {
      return {
        target: 'hub',
        label: '看屏幕',
        // 截屏会看到整块屏幕，按危险动作走确认
        danger: true,
        handler: async (payload) => {
          if (!this.#senses?.vision) throw new Error('视觉没接上');
          return await this.#senses.vision.look({ reason: payload?.reason ?? 'hub/vision.look' });
        },
      };
    }
    if (id === 'desktop.openApp') {
      return {
        target: 'hub',
        label: '打开一个软件',
        danger: true,
        handler: async (payload) => {
          if (!this.#senses?.desktop) throw new Error('桌面控制没接上');
          return await this.#senses.desktop.openApp(payload?.key);
        },
      };
    }
    if (id === 'desktop.focus') {
      return {
        target: 'hub',
        label: '把窗口叫到前面',
        danger: true,
        handler: async (payload) => {
          if (!this.#senses?.desktop) throw new Error('桌面控制没接上');
          return await this.#senses.desktop.focusWindow(payload?.title);
        },
      };
    }
    if (id === 'desktop.keys') {
      return {
        target: 'hub',
        label: '发一组按键',
        danger: true,
        handler: async (payload) => {
          if (!this.#senses?.desktop) throw new Error('桌面控制没接上');
          return await this.#senses.desktop.sendKeys(payload?.keys);
        },
      };
    }
    // X11（复刻 dsh-orb 的手）：截图 / 列窗口 / 点 / 输 / 滚 / 拖。
    // 全部走危险动作（每次确认）——这是本项目对「动他机器」的底线，不学 orb 的「装上即同意」。
    if (id === 'desktop.screenshot') {
      return {
        target: 'hub',
        label: '截前台窗口',
        danger: true,
        handler: async () => {
          if (!this.#senses?.desktop) throw new Error('桌面控制没接上');
          return await this.#senses.desktop.screenshot();
        },
      };
    }
    if (id === 'desktop.windows') {
      return {
        target: 'hub',
        label: '列出打开的窗口',
        danger: false,
        handler: async () => {
          if (!this.#senses?.desktop) throw new Error('桌面控制没接上');
          return { windows: await this.#senses.desktop.listWindows() };
        },
      };
    }
    if (id === 'desktop.click') {
      return {
        target: 'hub',
        label: '点一下',
        danger: true,
        handler: async (payload) => {
          if (!this.#senses?.desktop) throw new Error('桌面控制没接上');
          return await this.#senses.desktop.click(payload?.x, payload?.y, {
            button: payload?.button, count: payload?.count,
          });
        },
      };
    }
    if (id === 'desktop.type') {
      return {
        target: 'hub',
        label: '输入文字',
        danger: true,
        handler: async (payload) => {
          if (!this.#senses?.desktop) throw new Error('桌面控制没接上');
          return await this.#senses.desktop.typeText(payload?.text);
        },
      };
    }
    if (id === 'desktop.scroll') {
      return {
        target: 'hub',
        label: '滚一下',
        danger: true,
        handler: async (payload) => {
          if (!this.#senses?.desktop) throw new Error('桌面控制没接上');
          return await this.#senses.desktop.scroll(payload?.x, payload?.y, {
            direction: payload?.direction, amount: payload?.amount,
          });
        },
      };
    }
    if (id === 'desktop.drag') {
      return {
        target: 'hub',
        label: '拖一下',
        danger: true,
        handler: async (payload) => {
          if (!this.#senses?.desktop) throw new Error('桌面控制没接上');
          return await this.#senses.desktop.drag(payload?.x1, payload?.y1, payload?.x2, payload?.y2);
        },
      };
    }
    if (id === 'hub.voice') {
      return {
        target: 'hub',
        label: '语音输入',
        danger: false,
        handler: async (payload) => {
          const asr = this.#senses?.asr;
          if (!asr) throw new Error('语音没接上');
          // 先说「别说了」：他开口就是打断（barge-in）
          try { this.#senses.stopSpeaking?.(); } catch { /* 没壳连着就算了 */ }
          const heard = await asr.transcribeBase64(payload?.audio, { ext: payload?.ext ?? 'webm' });
          if (!heard.text) {
            this.#bus.emitFromHub({
              type: 'notice',
              payload: { title: '灵溪', text: '没听清，再说一遍？', level: 'info', chat: true, channel: 'desktop' },
            });
            return { text: '', reply: null, ms: heard.ms };
          }
          const reply = await this.#registry.askBrain(heard.text, { channel: 'desktop', session: 'desktop' });
          this.#bus.emitFromHub({
            type: 'notice',
            payload: { title: '灵溪', text: reply, level: 'info', chat: true, channel: 'desktop', userText: heard.text, voice: true },
          });
          return { text: heard.text, reply, ms: heard.ms, language: heard.language };
        },
      };
    }
    if (id === 'hub/chatNew') {
      return {
        target: 'hub',
        label: '开始新对话（旧记录存档）',
        danger: false,
        handler: async () => {
          const b = this.#registry.get?.('brain')?.instance;
          if (!b?.clearHistory) throw new Error('大脑没接上，清不了对话');
          await b.clearHistory();
          this.#bus.emitFromHub({
            type: 'notice',
            payload: { title: '对话', text: '旧记录已存档，从新的一页开始。', level: 'info', channel: 'desktop' },
          });
          return { ok: true };
        },
      };
    }
    if (id === 'hub/filesMode') {
      if (!this.#filesMode) throw new Error('文件权限没接上（中枢没给 filesMode）');
      return {
        target: 'hub',
        label: '切换文件权限',
        danger: true,
        handler: async (payload) => {
          const want = payload?.mode;
          const next = (want === 'machine' || want === 'workspace')
            ? await this.#filesMode.set(want)
            : await this.#filesMode.toggle();
          this.#bus.emitFromHub({
            type: 'notice',
            payload: {
              title: '灵溪', level: next === 'machine' ? 'warn' : 'info', chat: false, channel: 'desktop',
              text: next === 'machine' ? '文件权限：整机（她能改工作区以外的文件了）。' : '文件权限：只在工作区内。',
            },
          });
          return { ok: true, mode: next };
        },
      };
    }
    // 2026-11-25：信息面板「副本陪玩」开关。开→读前台游戏、选档案、开看图；关→停看图。
    // 只读屏幕 + 说话，不碰键鼠，所以 danger:false（和 raid_watch 一致）。
    if (id === 'hub/raidCompanion') {
      if (!this.#raidCompanion) throw new Error('副本陪玩没接上（中枢没给 raidCompanion）');
      return {
        target: 'hub',
        label: '开关副本陪玩',
        danger: false,
        handler: async (payload) => this.#raidCompanion.toggle(payload ?? {}),
      };
    }
    // 2026-12-05：信息面板「解说陪玩」开关。只读屏幕 + 说话，不碰键鼠，danger:false。
    if (id === 'hub/playCompanion') {
      if (!this.#playCompanion) throw new Error('解说陪玩没接上（中枢没给 playCompanion）');
      return {
        target: 'hub',
        label: '开关解说陪玩',
        danger: false,
        handler: async (payload) => this.#playCompanion.toggle(payload ?? {}),
      };
    }
    // 2026-11-27：信息面板「完全权限」开关。只由壳按钮触发（QQ 发指令开不了）。
    // 开要确认一次、关不用（同 hub/codeGrantToggle 的 danger:!on）。
    // 这项本身若完全权限已开，仍需确认——关掉总开关不能靠总开关自己。
    if (id === 'hub/fullAccess') {
      const on = this.#fullAccess() === true;
      return {
        target: 'hub',
        label: on ? '关闭完全权限' : '开启完全权限',
        danger: !on,
        handler: async (_payload, meta) => {
          // QQ/大脑一律开不了：只允许壳信息卡按钮
          if (meta?.origin !== 'shell') {
            const err = new Error('完全权限只能从信息面板开关');
            err.code = 'FULL_ACCESS_SHELL_ONLY';
            throw err;
          }
          if (!this.#settings?.set) throw new Error('设置没接上（中枢没给 settings）');
          const next = !on;
          this.#settings.set('fullAccess', next);
          this.#emitFullAccessMetric();
          this.#bus.emitFromHub({
            type: 'notice',
            payload: {
              title: '灵溪', level: next ? 'warn' : 'info', chat: false, channel: 'desktop',
              text: next
                ? '完全权限已开：危险动作不再逐次确认、观察不再要求 30 分钟授权。桌面动作授权与文件授权仍然生效，硬规则不变，每个动作都会留痕。'
                : '完全权限已关：恢复逐次确认与 30 分钟观察授权。',
            },
          });
          // 2026-11-28 修：这里原来手工广播 action{ok,on,by}，但 action 事件白名单
          // （bus.PAYLOAD_KEYS.action）没有 ok/on/by → emitFromHub 抛 BusError，
          // 设置其实已经写入，动作却被标成 failed、面板弹红字。
          // 规范的 action{done} 由 #transition 在 handler 返回后统一发，这里只需返回。
          // 状态回写走上面的 fullAccess metric，不靠这条私货事件。
          return { ok: true, on: next };
        },
      };
    }
    if (id === 'hub/toolMode') {
      if (!this.#filesMode?.cycle) throw new Error('档位没接上（中枢没给 filesMode.cycle）');
      return {
        target: 'hub',
        label: '切换权限档位',
        danger: true,
        handler: async () => {
          const next = await this.#filesMode.cycle();
          const text = next === 'machine'
            ? '权限档位：整机（工作区以外的文件也能改了，小心）。'
            : (next === 'view'
              ? '权限档位：只读（我只能读，改不了任何东西）。'
              : '权限档位：工作区（只能在工作区内读写）。');
          this.#bus.emitFromHub({
            type: 'notice',
            payload: { title: '灵溪', level: next === 'machine' ? 'warn' : 'info', chat: false, channel: 'desktop', text },
          });
          return { ok: true, mode: next };
        },
      };
    }
    if (id === 'hub/codeGrant') {
      if (!this.#code) throw new Error('任务授权没接上（中枢没给 codeSession）');
      return {
        target: 'hub',
        label: '开始改代码',
        danger: true,
        handler: async (payload) => {
          const cur = await this.#code.open({ note: payload?.note ?? '' });
          this.#emitCodeMetric();
          this.#bus.emitFromHub({
            type: 'notice',
            payload: {
              title: '灵溪', level: 'info', chat: false, channel: 'desktop',
              text: `改代码已开：${this.#code.maxWrites} 次写入、${Math.round((cur.until - Date.now()) / 60000)} 分钟内有效。`,
            },
          });
          return { ok: true, until: cur.until, maxWrites: this.#code.maxWrites, note: cur.note };
        },
      };
    }
    if (id === 'hub/codeGrantEnd') {
      if (!this.#code) throw new Error('任务授权没接上（中枢没给 codeSession）');
      return {
        target: 'hub',
        label: '结束改代码',
        danger: false,
        handler: async () => { this.#code.close(); this.#emitCodeMetric(); return { ok: true }; },
      };
    }
    // 2026-11-24：一键切换——盘上「改代码」一格，开/关看当前授权状态。
    // 逻辑复用 open/close，不复制授权规则；切完发 metric 让标签立刻更新。
    if (id === 'hub/codeGrantToggle') {
      if (!this.#code) throw new Error('任务授权没接上（中枢没给 codeSession）');
      const on = !!this.#code.active();
      return {
        target: 'hub',
        label: on ? '结束改代码' : '开始改代码',
        danger: !on,   // 开要确认（给写权限），关不用
        handler: async (payload) => {
          if (this.#code.active()) {
            this.#code.close();
            this.#emitCodeMetric();
            this.#bus.emitFromHub({
              type: 'notice', payload: { title: '灵溪', level: 'info', chat: false, channel: 'desktop', text: '改代码已关。' },
            });
            return { ok: true, open: false };
          }
          const cur = await this.#code.open({ note: payload?.note ?? '' });
          this.#emitCodeMetric();
          this.#bus.emitFromHub({
            type: 'notice',
            payload: {
              title: '灵溪', level: 'info', chat: false, channel: 'desktop',
              text: `改代码已开：${this.#code.maxWrites} 次写入、${Math.round((cur.until - Date.now()) / 60000)} 分钟内有效。`,
            },
          });
          return { ok: true, open: true, until: cur.until };
        },
      };
    }
    if (id === 'hub/capabilities') {
      return {
        target: 'hub',
        label: '她的能力',
        danger: false,
        handler: async () => {
          // 2026-11-24：能力视图从 featureManifest 派生，每项带 locked/依赖说明（依赖没搭好就置灰）。
          const ctx = { settings: this.#settings, config: this.#config ?? {}, runtime: {} };
          const items = CAPABILITIES.map((c) => {
            const req = checkRequires(`cap:${c.id}`, ctx);
            return {
              id: c.id, label: c.label, group: c.group, danger: !!c.danger, impl: c.impl,
              locked: req.locked,
              lockReason: req.locked ? `要先用「${req.missing.map((m) => m.label).join('、')}」` : '',
            };
          });
          const groups = {};
          for (const it of items) (groups[it.group] ??= []).push(it);
          const lines = Object.entries(groups).map(([g, list]) =>
            `${g}：${list.map((c) => `${c.label}${c.danger ? '（要确认）' : ''}${c.locked ? `（未就绪：${c.lockReason}）` : ''}`).join('、')}`);
          const text = ['【她现在会做的事】', ...lines, '能力与开关的统一清单在 hub/feature-manifest.js；想换实现改 hub/capabilities.js 的 impl。'].join('\n');
          this.#bus.emitFromHub({ type: 'notice', payload: { title: '灵溪', text, level: 'info', chat: true, channel: 'desktop' } });
          return { items };
        },
      };
    }
    if (id === 'hub/features') {
      return {
        target: 'hub',
        label: '功能开关总览',
        danger: false,
        handler: async () => {
          // 2026-11-24：统一清单视图。settings/config 的实际值优先，依赖没满足的标 locked。
          const ctx = { settings: this.#settings, config: this.#config ?? {}, runtime: {} };
          const problems = validateManifest();
          const groups = featureView(ctx);
          const lines = Object.entries(groups).map(([g, list]) =>
            `【${g}】${list.map((f) => `${f.label}=${f.locked ? '未就绪' : String(f.value)}${f.locked ? `（要先用 ${f.missing.map((m) => m.label).join('、')}）` : ''}`).join('；')}`);
          const text = ['【功能开关总览】', ...lines, ...(problems.length ? [`⚠ 清单自检：${problems.join('；')}`] : []), '开关总清单：hub/feature-manifest.js。'].join('\n');
          this.#bus.emitFromHub({ type: 'notice', payload: { title: '灵溪', text, level: 'info', chat: true, channel: 'desktop' } });
          return { ok: true, groups, problems };
        },
      };
    }
    if (id === 'hub/capabilityPolicy') {
      return {
        target: 'hub',
        label: '能力权限总览',
        danger: false,
        handler: async () => {
          if (!this.#capabilityPolicy) throw new Error('能力策略没接上（中枢没给 capabilityPolicy）');
          const v = this.#capabilityPolicy.view();
          const lines = Object.entries(v.groups).map(([g, list]) =>
            `【${g}】${list.map((it) => `${it.label}=${it.decision === 'deny' ? '禁用' : (it.decision === 'ask' ? '要确认' : '放行')}${it.source === 'user' ? '（我改过）' : ''}${it.lockedToAsk ? '（锁定要确认）' : ''}`).join('；')}`);
          const text = ['【能力权限】三档是底线，这里是逐项覆盖；禁用的工具她不会调。', ...lines,
            `可信根：${v.trustedRoots.join('、') || '（默认工作区）'}`,
            ...(v.warnings.length ? [`⚠ ${v.warnings.join('；')}`] : []),
            '策略文件：data/capability-policy.json（只存改动项）。'].join('\n');
          this.#bus.emitFromHub({ type: 'notice', payload: { title: '灵溪', text, level: 'info', chat: true, channel: 'desktop' } });
          return { ok: true, ...v };
        },
      };
    }
    if (id === 'hub/proactiveNow') {
      if (!this.#life) throw new Error('作息子系统没启动');
      return {
        target: 'hub',
        label: '让她现在说一句',
        // 强制会绕过额度/时段这些硬限制，按危险动作走确认（复核 Phase4-4 #9）
        danger: true,
        handler: async () => {
          const r = await this.#life.maybeProactive(true);
          if (!r.ok) throw new Error(r.reason ?? '没说出来');
        },
      };
    }
    if (id === 'hub/toggleGroupChat') {
      if (!this.#settings) throw new Error('运行开关没接上');
      return {
        target: 'hub',
        label: '群对话开关',
        danger: false,
        handler: async () => {
          const on = await this.#settings.toggle('qqGroupChat');
          this.#bus.emitFromHub({
            type: 'metric',
            payload: { id: 'qq.groupChat', label: '群对话', value: on ? '开' : '关', level: on ? 'ok' : 'off' },
          });
          this.#bus.emitFromHub({
            type: 'notice',
            payload: {
              title: '群对话',
              text: on ? '群里恢复：@ 她会回' : '群里不回了（私聊与桌面不受影响）',
              level: on ? 'ok' : 'warn',
            },
          });
          return on;
        },
      };
    }
    if (id === 'hub/goalCreate') {
      // V2 T4.3：来源尽量绑定**请求来源**，别再只看 payload。
      // 今天 goal 动作只有壳能到（gateway 把 origin 写死 shell），但将来给模型开通道时，
      // 只要沿用这个 handler，模型省略 by 就会被当成 user（复核 Phase4-3-2 备查项）。
      const g = this.#governance;
      if (!g?.goals) throw new Error('目标域没接上');
      return {
        target: 'hub',
        label: '记一个目标',
        danger: false,
        handler: async (payload, meta) => {
          const goal = await g.goals.create({
            title: payload?.title,
            detail: payload?.detail,
            source: payload?.source ?? 'user',
            priority: payload?.priority,
            dueAt: payload?.dueAt,
            checkAt: payload?.checkAt,
            by: this.#goalBy(payload?.by, meta?.origin),
            now: Date.now(),
          });
          this.#emitGoalMetrics();
          return goal;
        },
      };
    }
    if (id === 'hub/goalUpdate') {
      // op: confirm / activate / pause / resume / complete / abandon / expire / progress
      const g = this.#governance;
      if (!g?.goals) throw new Error('目标域没接上');
      return {
        target: 'hub',
        label: '推进目标',
        danger: false,
        handler: async (payload, meta) => {
          const goal = await g.goals.apply(payload?.id, payload?.op, {
            by: this.#goalBy(payload?.by, meta?.origin),
            note: payload?.note,
            progress: payload?.progress,
            // checked 要用它推下次检查时间；不转发的话会把 checkAt 清成 null（复核 Phase4-全量 #4）
            nextCheckAt: payload?.nextCheckAt,
            now: Date.now(),
          });
          this.#emitGoalMetrics();
          return goal;
        },
      };
    }
    if (id === 'hub/goalList') {
      const g = this.#governance;
      if (!g?.goals) throw new Error('目标域没接上');
      return {
        target: 'hub',
        label: '看目标',
        danger: false,
        handler: async (payload) => g.goals.list({ includeTerminal: payload?.includeTerminal !== false }),
      };
    }
    if (id === 'hub/permissionGrant') {
      // V2 T3：观察授权。只能由用户给（by:'user'），危险动作走确认 —— 这是"看得见的门"。
      const g = this.#governance;
      if (!g?.permissions) throw new Error('观察治理没接上（没有 permissions）');
      return {
        target: 'hub',
        label: '授予观察权限',
        danger: true,
        handler: async (payload) => {
          const grant = await g.permissions.grant({
            capability: payload?.capability,
            scope: payload?.scope,
            purpose: payload?.purpose ?? 'context_awareness',
            ttlMs: Number(payload?.ttlMinutes ?? 30) * 60_000,
            by: 'user',
            // T8.0：一次性 / 速率限制要能从动作层传下去（否则字段只是摆着，生产上永远用不到）
            once: payload?.once === true,
            maxUses: Number(payload?.maxUses ?? 0),
            windowMs: Number(payload?.windowMinutes ?? 0) > 0 ? Number(payload.windowMinutes) * 60_000 : undefined,
          });
          this.#emitObservationMetrics();
          const grantedMinutes = Math.round((grant.expiresAt - grant.grantedAt) / 60000);
          // M2：high 敏硬上限 30 分钟。被夹了就要说出来，别让她悄悄少给
          const clamped = Number(grant.ttlRequestedMs) > grant.expiresAt - grant.grantedAt;
          this.#bus.emitFromHub({
            type: 'notice',
            payload: {
              title: '观察权限',
              text: `已授权：${grant.capability}（${grant.scope}），${grantedMinutes} 分钟后失效`
                + (clamped ? `（${grant.sensitive} 敏上限，已夹到 ${grantedMinutes} 分钟）` : ''),
              level: 'info',
            },
          });
          return grant;
        },
      };
    }
    if (id === 'hub/permissionRevoke') {
      const g = this.#governance;
      if (!g?.permissions) throw new Error('观察治理没接上（没有 permissions）');
      return {
        target: 'hub',
        label: '撤销观察权限',
        danger: false,
        handler: async (payload) => {
          const grant = await g.permissions.revoke(payload?.id);
          // 撤销不只拒下一次：这条授权名下的观察**与还没确认的候选**一起清掉
          // （复核 #3：只清观察的话，推断比授权活得更久，确认按钮还能把它的文本写进记忆）
          const dropped = g.observations?.dropByPermission(grant.id) ?? 0;
          const droppedCandidates = g.candidates?.dropByPermission?.(grant.id) ?? 0;
          this.#emitObservationMetrics();
          this.#bus.emitFromHub({
            type: 'notice',
            payload: {
              title: '观察权限',
              text: `已撤销 ${grant.capability}，清掉 ${dropped} 条观察、${droppedCandidates} 条待确认推断`,
              level: 'warn',
            },
          });
          return { grant, dropped, droppedCandidates };
        },
      };
    }
    if (id === 'hub/observationAccept') {
      const g = this.#governance;
      if (!g?.candidates) throw new Error('观察治理没接上（没有 candidates）');
      return {
        target: 'hub',
        label: '把这条推断记下来',
        danger: false,
        handler: async (payload) => {
          const c = g.candidates.take(payload?.candidateId);
          if (!c) throw new Error('没有这条候选（可能已经处理过）');
          // 观察来的推断：授权必须还在。撤销后残留的候选不许再被确认（复核 #3）
          if (c.permissionRef && !g.permissions?.findValid?.(c.permissionRef)) {
            throw new Error('这条推断对应的观察授权已失效，不能记');
          }
          if (!g.memoryAdd) throw new Error('没有写记忆的通道');
          // 动作本身就是用户的确认 —— 这一步之前，推断一律不进 facts
          // 出处随候选带走（M1 同刀修复：原来只传 text，observation 出处在写入时丢了）
          const fact = await g.memoryAdd(c.text, { source: c.source });
          this.#emitObservationMetrics();
          return { candidate: c, fact };
        },
      };
    }
    if (id === 'hub/observationReject') {
      const g = this.#governance;
      if (!g?.candidates) throw new Error('观察治理没接上（没有 candidates）');
      return {
        target: 'hub',
        label: '这条别记',
        danger: false,
        handler: async (payload) => {
          const ok = g.candidates.reject(payload?.candidateId);
          this.#emitObservationMetrics();
          return { ok };
        },
      };
    }
    if (id === 'hub/proactiveSay') {
      // V2 T2.3b：主动消息也要是一条「动作」，否则它绕开审计、绕开终态、绕开幂等。
      // 真正的发送（直连优先 / AstrBot 兜底）由中枢注入的 speaker 做 —— 动作层不认识 QQ。
      if (!this.#speaker?.sendToQQ) throw new Error('没有被动的 QQ 出口（中枢没给 speaker）');
      return {
        target: 'hub',
        label: '主动发一条到 QQ',
        danger: false,
        handler: async (payload) => {
          const r = await this.#speaker.sendToQQ(payload ?? {});
          if (!r?.ok) throw new Error(r?.error ?? '主动消息没发出去');
          return r;
        },
      };
    }
    if (id === 'hub/qqStart' || id === 'hub/qqStop') {
      if (!this.#qq) throw new Error('QQ 桥没配置');
      const start = id === 'hub/qqStart';
      return {
        target: 'hub',
        label: start ? '联通 QQ' : '断开 QQ',
        danger: false,
        handler: async () => {
          // 2026-11-23：AstrBot 已删，QQ 改成 NapCat → 中枢的反向 WS，没有「桥」可起了。
          // 老按钮点进来别报错，说清现在该怎么做。
          if (start) {
            this.#bus.emitFromHub({
              type: 'notice',
              payload: { title: 'QQ', text: '现在是 NapCat 直连中枢，不用起桥。掉线的话点「重新登 QQ」，或者看工作台。', level: 'info' },
            });
            return { ok: true, note: 'napcat-direct' };
          }
          const r = await this.#qq.stop();
          if (!r.ok) throw new Error(r.reason ?? '失败');
          this.#bus.emitFromHub({
            type: 'notice',
            payload: { title: 'QQ', text: 'QQ 桥已断开', level: 'info' },
          });
        },
      };
    }
    if (id === 'hub/removeDesktopShortcut') {
      if (!this.#qq) throw new Error('QQ 桥没配置');
      return {
        target: 'hub',
        label: '收起桌面图标',
        danger: false,
        handler: async () => {
          const r = await this.#qq.removeDesktopShortcut();
          this.#bus.emitFromHub({ type: 'notice', payload: { title: '桌面', text: r.removed ? `收起了 ${r.removed} 个桌面图标` : '桌面上本来就没有', level: 'info' } });
        },
      };
    }
    if (id === 'hub/desktopShortcut') {
      if (!this.#qq) throw new Error('QQ 桥没配置');
      return {
        target: 'hub',
        label: '放个桌面图标',
        danger: false,
        handler: async () => {
          await this.#qq.desktopShortcut();
          this.#bus.emitFromHub({ type: 'notice', payload: { title: '桌面', text: '桌面图标放好了', level: 'info' } });
        },
      };
    }
    // 放/收桌面图标合成一个开关（2026-11-24）：盘上只占一格，两个老动作本体保留
    if (id === 'hub/toggleDesktopShortcut') {
      if (!this.#qq) throw new Error('QQ 桥没配置');
      const on = !!this.#qq.hasDesktopShortcut?.();
      return {
        target: 'hub',
        label: on ? '收起桌面图标' : '放个桌面图标',
        danger: false,
        handler: async () => {
          if (this.#qq.hasDesktopShortcut?.()) {
            const r = await this.#qq.removeDesktopShortcut();
            this.#emitShortcutMetric();
            this.#bus.emitFromHub({ type: 'notice', payload: { title: '桌面', text: r.removed ? `收起了 ${r.removed} 个桌面图标` : '桌面上本来就没有', level: 'info' } });
            return { ok: true, present: false };
          }
          await this.#qq.desktopShortcut();
          this.#emitShortcutMetric();
          this.#bus.emitFromHub({ type: 'notice', payload: { title: '桌面', text: '桌面图标放好了', level: 'info' } });
          return { ok: true, present: true };
        },
      };
    }
    if (id === 'hub/diag') {
      return {
        target: 'hub',
        label: '复制求助信息',
        danger: false,
        handler: async () => {
          const text = await buildDiag({
            registry: this.#registry,
            bus: this.#bus,
            log: this.#log,
          });
          await copyToClipboard(text);
          this.#bus.emitFromHub({
            type: 'notice',
            payload: { title: '求助信息', text: '已复制到剪贴板（key 和用户名已打码）', level: 'info' },
          });
        },
      };
    }
    if (id === 'hub/switchQqRoute') {
      if (!this.#switchQqRoute) throw new Error('QQ 通路切换没接上');
      return {
        target: 'hub',
        label: '切 QQ 通路',
        // 会重启 NapCat（QQ 短暂掉线几秒），按危险动作走确认
        danger: true,
        handler: async (payload) => this.#switchQqRoute(payload?.route),
      };
    }
    if (id === 'hub/switchBrain') {
      if (!this.#switchBrain) throw new Error('换模型没接上（中枢没给 switchBrain）');
      return {
        target: 'hub',
        label: '换模型',
        danger: false,
        handler: async (payload) => {
          const r = await this.#switchBrain(payload?.preset);
          return r;
        },
      };
    }
    if (id === 'hub/switchVoice') {
      if (!this.#switchVoice) throw new Error('换音色没接上（中枢没给 switchVoice）');
      return {
        target: 'hub',
        label: '换音色',
        danger: false,
        handler: async (payload) => this.#switchVoice(payload?.voice),
      };
    }
    if (id === 'hub/addVoice') {
      if (!this.#addVoice) throw new Error('添加音色没接上（中枢没给 addVoice）');
      return {
        target: 'hub',
        label: '添加音色',
        danger: false,
        handler: async (payload) => this.#addVoice(payload ?? {}),
      };
    }
    if (id === 'hub/deleteVoice') {
      if (!this.#deleteVoice) throw new Error('删除音色没接上（中枢没给 deleteVoice）');
      return {
        target: 'hub',
        label: '删除音色',
        // 删权重文件 + 清单条目不可逆，只删自定义音色；永远走确认条，fullAccess 不跳过。
        danger: true,
        handler: async (payload) => this.#deleteVoice(payload?.id),
      };
    }
    if (id === 'hub/qqAllowGroup') {
      if (!this.#allowQqGroup) throw new Error('加群白名单没接上（中枢没给 allowQqGroup）');
      return {
        target: 'hub',
        label: '加 QQ 群白名单',
        // 写配置文件是不可逆的外放授权，永远走确认条；不接受 fullAccess 跳过。
        danger: true,
        handler: async (payload) => this.#allowQqGroup(payload?.groupId),
      };
    }
    if (id === 'hub/switchTtsProvider') {
      if (!this.#switchTtsProvider) throw new Error('换语音引擎没接上（中枢没给 switchTtsProvider）');
      return {
        target: 'hub',
        label: '换语音引擎',
        danger: false,
        handler: async (payload) => this.#switchTtsProvider(payload?.provider),
      };
    }
    if (id === RELOAD_ACTION) {
      return {
        target: 'hub',
        label: '重载适配器',
        danger: false,
        handler: () => this.#registry.reloadDown(),
      };
    }
    if (id === 'chat') {
      const brain = this.#registry.get('brain');
      // §2.10.1 b：brain 没装 / 没起来时不得悬挂，立刻 failed
      if (!brain || brain.status !== 'online') {
        return { target: 'brain', label: '聊天', danger: false, handler: null };
      }
      return {
        target: 'brain',
        label: brain.def.actions.find((a) => a.id === 'chat')?.label ?? '聊天',
        danger: false,
        // ⚠️ 2026-11-10 修：这里要传适配器自己的 ctx（含 emit/log/config/signal），
        // 不是 action 的 { correlationId, origin }。传错的话 onChat 回话时 ctx.emit 是空的，
        // 而且不报错——最难查的那种。correlationId 单独放进 turn，回话时用它配对。
        handler: (payload, actionCtx) =>
          brain.instance.onChat({ text: payload.text, correlationId: actionCtx?.correlationId }, brain.ctx),
      };
    }
    const found = this.#registry.findAction(id, target);
    if (!found) {
      throw new Error(`没有适配器声明动作 "${id}"${target ? `（target=${target}）` : ''} —— 白名单外，拒绝转发（§6）`);
    }
    return found;
  }

  confirm(correlationId, by = 'hub') {
    const entry = this.#inflight.get(correlationId);
    if (!entry) return { ok: false, reason: 'unknown' };
    // §2.5.6：只认第一个确认，其余连接收到广播后撤掉自己的确认框
    if (entry.state !== 'confirming') return { ok: false, reason: `state=${entry.state}` };
    // 确认必须来自发起方（或中枢自己）：否则「壳」可以直接确认一条由对话发起、
    // 用户从没看见过的危险动作（2026-11-14 复核 #3）。
    // 2026-11-25 例外：origin=hub 的动作（如预测提议落地）本来就显示在壳的确认条上，
    // 用户点那条就是壳发来的 confirm，应放行；对话发起的仍保持原拒绝规则。
    // 2026-11-27 V1.1 例外：code_run 由 Brain 发起（origin=brain），但确认条是壳弹的、
    // 带完整代码详情；用户点的是他亲眼看见的那条，不是「壳代替对话盲确认」。
    // 判据用 confirmDetail（只有 code_run 的 confirming 带），不泛化到所有 brain 动作。
    const uiConfirmedOnShell = by === 'shell' && !!entry.confirmDetail;
    const shellMayConfirmHubAction = by === 'shell' && (entry.origin === 'hub' || uiConfirmedOnShell);
    if (by !== 'hub' && entry.origin && by !== entry.origin && !shellMayConfirmHubAction) {
      this.#log?.write?.('warn', 'hub', `确认来源不符（动作发起于 ${entry.origin}，确认来自 ${by}），拒绝`);
      return { ok: false, reason: `确认来源不符（发起于 ${entry.origin}）` };
    }
    // V2 T2.2：确认窗口（60s）和请求 TTL（默认也是 60s）一样长 —— 拖到窗口尾巴再确认，
    // 请求其实已经过期了。这道闸必须复查，否则过期请求照样执行（2026-11-14 交叉验证 #2）。
    if (entry.expiresAt && Date.now() > Number(entry.expiresAt)) {
      clearTimeout(entry.timer);
      entry.timer = null;
      this.#log?.write?.('warn', 'hub', `确认时请求已过期（${entry.id}），不执行`);
      this.#timeout(correlationId, 'cancelled');
      return { ok: false, reason: '请求已过期' };
    }
    clearTimeout(entry.timer);
    entry.timer = null;
    this.#execute(correlationId);
    return { ok: true };
  }

  cancel(correlationId) {
    const entry = this.#inflight.get(correlationId);
    if (!entry) return { ok: false, reason: 'unknown' };
    if (entry.state === 'executing') return { ok: false, reason: '已在执行，撤不回来' };
    if (entry.state === 'done' || entry.state === 'failed' || entry.state === 'cancelled') {
      return { ok: false, reason: `已结束（${entry.state}）` };
    }
    this.#timeout(correlationId, 'cancelled');
    return { ok: true };
  }

  #timeout(correlationId, state = 'cancelled') {
    const entry = this.#inflight.get(correlationId);
    if (!entry) return;
    clearTimeout(entry.timer);
    entry.timer = null;
    this.#transition(entry, state, { error: state === 'cancelled' ? '确认超时，自动取消' : undefined });
    this.#inflight.delete(correlationId);
  }

  async #execute(correlationId) {
    const entry = this.#inflight.get(correlationId);
    if (!entry) return;
    this.#transition(entry, 'executing');

    if (!entry.handler) {
      // brain 没装（§2.10.1 b）：立刻 failed，不许悬挂
      this.#transition(entry, 'failed', { error: '目标适配器未安装' });
      this.#bus.emitFromHub({
        type: 'notice',
        payload: {
          title: '发送失败',
          text: entry.id === 'chat' ? '对话大脑还没接上' : `动作 ${entry.id} 的目标适配器不在`,
          level: 'warn',
          chat: entry.id === 'chat' || undefined,
        },
        correlationId,
      });
      this.#inflight.delete(correlationId);
      return;
    }

    try {
      const result = await entry.handler(entry.payload, { correlationId, origin: entry.origin });
      this.#transition(entry, 'done', result !== undefined ? { result } : {});
    } catch (err) {
      this.#log?.error(entry.target, `动作 ${entry.id} 执行失败`, { error: String(err?.message ?? err) });
      this.#transition(entry, 'failed', { error: String(err?.message ?? err) });
      if (entry.id === 'chat') {
        // B2：失败收尾两者都要 —— action{failed} 给 UI，notice{chat:true,warn} 给对话流补错误气泡
        this.#bus.emitFromHub({
          type: 'notice',
          payload: { title: '发送失败', text: String(err?.message ?? err), level: 'warn', chat: true },
          correlationId,
        });
      }
    } finally {
      clearTimeout(entry.timer);
      entry.timer = null;
      this.#inflight.delete(correlationId);
    }
  }

  // 壳断开时，把还在等确认的动作收掉（§2.5.5 壳崩场景的主动版本）
  onShellGone() {
    for (const [cid, entry] of this.#inflight) {
      if (entry.state === 'confirming' || entry.state === 'pending') this.#timeout(cid);
    }
  }

  dispose() {
    for (const entry of this.#inflight.values()) clearTimeout(entry.timer);
    this.#inflight.clear();
  }
}

export { RELOAD_ACTION, CONFIRM_TIMEOUT_MS };
