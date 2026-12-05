// 网关：壳 ↔ 中枢的 WebSocket 层。
//
// 覆盖架构文档：
//   §2.8  token 主防线 + Origin 纵深防御（接受 缺失/null/file:///app://）
//   §2.5.6 per-connection 背压与队列上限；V1 单壳，第二个 close(1008)
//   §2.5.7 协议层 ping/pong 心跳（不自造 {type:'ping'}，那会破「只发五类」）
//   §2.5.2 hello → 快照，与恢复推送在同一 tick 切换，不留缝隙
//   §2.5.4 stream 缺口对账
//   §2.12 data/health.json 每 1s 一次，不开健康 HTTP 端口（§6）

import { WebSocketServer } from 'ws';
import { writeFile, mkdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { systemCapabilities, SYSTEM_MENU } from './system.js';
import { DEFAULT_MENU } from './menu.js';
import { newTraceId } from './trace.js';
import { DEFAULT_EXTERNAL_NODES, mergeExternalAdapters, probeExternalNodes } from './external-health.js';

const BACKPRESSURE_BYTES = 1 * 1024 * 1024; // §2.5.6：缓冲 > 1MB 就开始淘汰
const QUEUE_CAP = 1000;      // §2.5.6：notice/action 必达，但队列必须有上限
const CHAT_QUEUE_CAP = 200;  // §2.5.6：chat 走独立队列，例外但不豁免上限
const OFFLINE_SUMMARY_AT = 50;   // §2.5.6：待发 notice > 50 条时合成摘要
const OFFLINE_SUMMARY_KEEP = 5;  // 摘要里附最新 5 条
const PING_MS = 10_000;      // §2.5.7：每 10s 一次
const PING_MISSES = 3;       // 3 次无 pong（约 30s）判死
const HEALTH_MS = 1_000;     // §2.12
// 2026-12-01：外部节点（AstrBot/NapCat）探活周期。比 health 写入慢一拍，读缓存即可；
// 关掉时（externalNodes=null）不建定时器，测试环境零开销。
const EXTERNAL_PROBE_MS = 2_000;
const ALLOWED_ORIGINS = new Set(['null', 'file://', 'app://']); // §2.8

let nextConnId = 1;

export class Gateway {
  #wss = null;
  #conns = new Map();
  #pingTimer = null;
  #healthTimer = null;
  #externalTimer = null;
  #externalStatus = {};      // 最近一次探活结果，写 health.json 时合并
  #offline = { queue: [], dropped: 0, chat: [], chatDropped: 0 };
  #unsubscribe = null;

  constructor({ port, token, bus, state, registry, actions, log, dataDir, memos, menu, diag, governanceView, outputFilter, externalNodes = null, probeExternal = null }) {
    this.port = port;
    this.token = token;
    this.bus = bus;
    this.state = state;
    this.registry = registry;
    this.actions = actions;
    this.log = log;
    this.dataDir = dataDir;
    this.memos = memos ?? null;
    this.menu = menu ?? DEFAULT_MENU;
    this.diag = diag ?? null;
    // V2 #5：界面上那几块「账」的只读视图 —— 目标 / 观察授权 / 待确认推断 / 浏览器连接态。
    // 由 hub/index.js 注入：网关不认识这些域，只负责把壳问的那一份原样递过去。
    this.governanceView = governanceView ?? null;
    // 输出过滤的只读统计 / 热重载门面（由中枢注入，网关不认识词库）
    this.outputFilter = outputFilter ?? null;
    // 2026-12-01 外部节点：null = 不探（测试/无 QQ 链路）；对象 = { astrbot: 6199, napcat: 6099 }
    this.externalNodes = externalNodes;
    this.probeExternal = probeExternal ?? probeExternalNodes;
  }

  async start() {
    await mkdir(path.join(this.dataDir, 'logs'), { recursive: true });
    this.#wss = new WebSocketServer({
      port: this.port,
      host: '127.0.0.1',
      // §2.8：token 在 **HTTP 升级之前** 验。以前放在 connection 回调里 —— 那时 101 已经发出，
      // 错 token 也能把连接建起来再被 4003 关掉（2026-11-21 异源复核 #7）。
      verifyClient: (info, done) => {
        const token = info.req.headers['x-hub-token'];
        if (token !== this.token) {
          this.log.warn('hub', '拒绝连接：token 不对');
          done(false, 401, 'bad token');
          return;
        }
        // Origin 只是纵深防御。file:// 页面 Chromium 给的是字符串 "null"；
        // Node 客户端默认根本不发这个头。按字面比 file:// 会全部误拒。
        const origin = info.req.headers.origin;
        if (origin !== undefined && !ALLOWED_ORIGINS.has(origin)) {
          this.log.warn('hub', '拒绝连接：Origin 不在白名单', { origin });
          done(false, 403, 'bad origin');
          return;
        }
        done(true);
      },
    });

    this.#wss.on('connection', (ws, req) => this.#onConnection(ws, req));
    this.#wss.on('error', (err) => this.log.error('hub', 'WS 服务出错', { error: String(err?.message ?? err) }));

    // 中枢自己也做反向探测（§2.5.7）：要防的是事件循环卡死和睡眠唤醒后的半死 socket，
    // 不是「网络分区」—— 回环上没有网络可分区。别拿 pid 存活当判据。
    this.#pingTimer = setInterval(() => this.#heartbeat(), PING_MS);
    this.#healthTimer = setInterval(() => this.#writeHealth(), HEALTH_MS);
    // 2026-12-01 外部节点探活：独立定时器，探完更新缓存；失败留上次值，不写错 offline 抖屏。
    if (this.externalNodes) {
      const refresh = async () => {
        try { this.#externalStatus = await this.probeExternal(this.externalNodes); }
        catch { /* 探活异常保留上次结果 */ }
      };
      // 不 await：端口不通时 TCP 探活最长 700ms，别拖慢 gateway.start() 放大壳/中枢
      // 启动竞态（壳 token 还没对齐时反复拉新中枢）。第一次结果由 2 秒定时器补齐。
      void refresh();
      this.#externalTimer = setInterval(refresh, EXTERNAL_PROBE_MS);
    }

    // 总线 → 各连接
    this.#unsubscribe = this.bus.subscribe((envelope) => this.#broadcast(envelope));

    await new Promise((resolve, reject) => {
      this.#wss.once('listening', resolve);
      this.#wss.once('error', reject);
    });
    this.port = this.#wss.address().port;
    this.log.info('hub', `网关已监听 127.0.0.1:${this.port}`);
  }

  // —— 连接生命周期 ——

  #onConnection(ws, req) {
    // token 与 Origin 已在 verifyClient 里挡过（升级前），到这里的都是验过的。
    void req;
    // §2.5.6：V1 单壳。别用 1013（"try again later" 会诱导壳反复重连刷满日志）。
    if (this.#conns.size >= 1) {
      this.log.warn('hub', '拒绝第二个壳：V1 只支持单壳（§2.5.6）');
      ws.close(1008, 'single shell only');
      return;
    }

    const conn = {
      id: nextConnId++,
      ws,
      ready: false,   // 收到 hello 前一律缓冲，不推
      holdback: [],
      queue: [],
      chatQueue: [],
      dropped: 0,
      chatDropped: 0,
      alive: true,
      missed: 0,
    };
    this.#conns.set(conn.id, conn);
    this.log.info('hub', `壳已连上 (conn ${conn.id})`);

    ws.on('pong', () => { conn.alive = true; });
    ws.on('message', (raw) => this.#onMessage(conn, raw));
    ws.on('close', (code) => this.#onClose(conn, code));
    ws.on('error', (err) => {
      this.log.warn('hub', `连接 ${conn.id} 出错`, { error: String(err?.message ?? err) });
    });
  }

  #onClose(conn, code) {
    this.#conns.delete(conn.id);
    this.log.info('hub', `壳断开 (conn ${conn.id}, code ${code})`);
    // 没发出去的必达件退回离线队列，等下次连接恢复时补
    this.#offline.queue.push(...conn.queue.filter((e) => e.type === 'notice' || e.type === 'action'));
    this.#offline.chat.push(...conn.chatQueue);
    this.#offline.dropped += conn.dropped;
    this.#offline.chatDropped += conn.chatDropped;
    this.#trimOffline();
    // §2.5.5：壳崩在 confirming 中途 —— 主动收掉还在等确认的动作
    if (this.#conns.size === 0) this.actions.onShellGone();
  }

  #trimOffline() {
    while (this.#offline.queue.length > QUEUE_CAP) {
      this.#offline.queue.shift();
      this.#offline.dropped += 1;
    }
    while (this.#offline.chat.length > CHAT_QUEUE_CAP) {
      this.#offline.chat.shift();
      this.#offline.chatDropped += 1;
    }
  }

  #heartbeat() {
    for (const conn of this.#conns.values()) {
      if (!conn.alive) {
        conn.missed += 1;
        if (conn.missed >= PING_MISSES) {
          this.log.warn('hub', `连接 ${conn.id} 三次无 pong，判死`);
          conn.ws.terminate();
          continue;
        }
      } else {
        conn.missed = 0;
      }
      conn.alive = false;
      try { conn.ws.ping(); } catch { /* 正在关闭 */ }
    }
  }

  async #writeHealth() {
    try {
      // 2026-12-01：把 AstrBot/NapCat 探活结果并进 adapters，星图才画得出来。
      const adapters = mergeExternalAdapters(this.registry.healthView(), this.#externalStatus);
      const body = JSON.stringify(this.state.health(adapters));
      await writeFile(path.join(this.dataDir, 'health.json'), body);
    } catch (err) {
      this.log.warn('hub', 'health.json 写入失败', { error: String(err?.message ?? err) });
    }
  }

  // —— 控制消息（§2.5.2：走同一条 WS 的独立 t 字段，不进五类封套、不算第六类）——

  async #onMessage(conn, raw) {
    let msg;
    try { msg = JSON.parse(raw.toString()); } catch {
      this.#send(conn, { t: 'error', error: '消息不是合法 JSON' });
      return;
    }
    // §13.6：控制消息一律先回 ack（带 rid）；ack 只代表「收到」，不代表动作完成
    // DESK_TEST_MUTE_CONTROL=1 是自检口：故意不回 ack，用来验壳侧的「中枢无响应」提示
    // ⚠️ confirm/cancel 必须**只回一条** ack：下面 case 里的 ack 带着确认结果，
    //    先抢发一条空 ok 会让壳永远看不到「确认被拒」的理由（2026-11-15 审核抓到）。
    const muteBye = msg.t === 'bye' && process.env.DESK_TEST_MUTE_BYE === '1';
    const resultAck = msg.t === 'confirm' || msg.t === 'cancel';
    if (msg.rid && process.env.DESK_TEST_MUTE_CONTROL !== '1' && !muteBye && !resultAck) this.#send(conn, { t: 'ack', rid: msg.rid, ok: true });
    switch (msg.t) {
      case 'hello': return this.#onHello(conn, msg);
      case 'action': return this.#onActionRequest(conn, msg);
      case 'confirm': return this.#send(conn, { t: 'ack', rid: msg.rid, ...this.actions.confirm(msg.correlationId, 'shell') });
      case 'cancel': return this.#send(conn, { t: 'ack', rid: msg.rid, ...this.actions.cancel(msg.correlationId) });
      case 'fetchChatHistory': {
        // §2.10.1：对话历史不进快照，按需拉；数据取自 brain 落盘的 chat.jsonl（重启后还在）
        const entries = await this.readChatHistory({ session: msg.session, limit: msg.limit });
        return this.#send(conn, { t: 'chatHistory', rid: msg.rid, entries });
      }
      case 'memo:add':
      case 'memo:toggle':
      case 'memo:update':
      case 'memo:remove':
        return this.#onMemo(conn, msg);
      case 'bye': {
        // §13.7：壳主动退出 → 中枢确认后自己退（退出码 0 = 主动停）
        // DESK_TEST_MUTE_BYE=1：故意不回 bye，验壳的 3s 超时强制回收
        if (process.env.DESK_TEST_MUTE_BYE === '1') return;
        this.#send(conn, { t: 'ack', rid: msg.rid, ok: true });
        setTimeout(() => { try { this.onBye?.(); } catch { /* 忽略 */ } }, 50);
        return;
      }
      case 'menu:refresh': {
        this.pushMenu();
        return this.#send(conn, { t: 'ack', rid: msg.rid, ok: true });
      }
      case 'diag': {
        // §7.3：把诊断文本按需拉给壳（不广播、不进快照）
        const text = await (this.diag?.() ?? Promise.resolve(''));
        return this.#send(conn, { t: 'diag', rid: msg.rid, text: String(text ?? '') });
      }
      case 'filter:reload': {
        // 用户改完 data/dict/*.txt 后手动热更，不重启中枢
        const r = this.outputFilter?.reload?.() ?? null;
        return this.#send(conn, { t: 'ack', rid: msg.rid, ok: !!r, stats: this.outputFilter?.stats?.() ?? null });
      }
      case 'filter:stats': {
        return this.#send(conn, { t: 'filter:stats', rid: msg.rid, stats: this.outputFilter?.stats?.() ?? null });
      }
      case 'voiceEnd': {
        // 壳里的音频放完了：把「在说话」收成 idle（状态跟着**实际播放**走，不靠估时长）
        this.bus.emitFromHub({ type: 'metric', payload: { id: 'voice.state', label: '语音', value: 'idle', level: 'off' } });
        return;
      }
      case 'memory:list': {
        // 记忆列表：只读，不进快照（和 chatHistory 同理，按需拉）
        const brain = this.registry.get?.('brain');
        const items = brain?.instance?.memoryList?.() ?? [];
        return this.#send(conn, { t: 'memory', items });
      }
      case 'ledger:read': {
        // V2 #5（界面入口）：一屏读全「她的账」—— 目标、观察授权、待确认推断、浏览器只读态。
        // 只读控制消息，不是动作；写一律走动作（才有审计与确认）。
        let view = null;
        try { view = this.governanceView?.() ?? null; } catch (err) {
          this.log.warn('hub', '治理视图读取失败', { error: String(err?.message ?? err) });
        }
        return this.#send(conn, { t: 'ledger', rid: msg.rid, view });
      }
      default:
        return this.#send(conn, { t: 'error', error: `未知控制消息 t="${msg.t}"` });
    }
  }

  #onHello(conn, msg) {
    // §2.5.1：壳侧世代检测由壳自己做（startedAt 变了就清 seqMap 重拉）。
    // 中枢的职责是把当前世代和全量快照一起给它。
    const gaps = this.state.scanStreamGaps(msg.seqMap ?? {});
    for (const g of gaps) {
      // §2.5.4：中枢发、source:'hub' —— 归因靠 id 里的 <name>，不靠 source。
      this.bus.emitFromHub({
        type: 'metric',
        payload: { id: `stream.${g.id}.gap`, label: `${g.id} 有跳过`, value: g.missed, level: 'warn' },
      });
    }

    // §2.5.2：快照与恢复推送必须在同一 tick 内切换，中间不能 await。
    // 快照从 §2.5.8 的同步缓存生成，不调适配器，所以这里根本用不着 await。
    const snap = this.state.snapshot();
    conn.ready = true;
    this.#send(conn, {
      t: 'snapshot',
      startedAt: snap.startedAt,
      state: snap.state,
      lastSeq: snap.lastSeq,
      adapters: this.registry.capabilities(),
      // §13.9：中枢内建动作单独一段 —— 不把中枢伪装成一个适配器。
      system: systemCapabilities(),
      // §13.1：菜单只含「适配器 + 内建」两类；壳本地项由壳自己合并，中枢不知道。
      menu: this.menuView(),
      menuMeta: this.menuMeta(),
      menuItems: this.menuItems(),
      // 便笺：中枢自有状态，不进五类封套（§13.5）
      memos: this.memos?.list() ?? [],
    });
    // 恢复离线期间攒下的必达件
    this.#flushOffline(conn);
    // hello 之前缓冲的事件（与快照有重叠，壳按 (source,seq) 去重）
    const held = conn.holdback;
    conn.holdback = [];
    for (const e of held) this.#enqueue(conn, e);
    this.#pump(conn);
  }

  // —— 菜单（§13.1）——
  // 适配器声明「类别」（petal），**容器**决定它画在哪一瓣；一个容器可以接多个类别。
  // 中枢只汇总「适配器 + 内建」；壳本地项由壳自己合并。
  menuView() {
    const containers = this.menu.containers ?? [];
    const grouped = new Map(containers.map((c) => [c.id, []]));
    const all = [
      ...(this.registry.menuItems?.() ?? []),
      ...SYSTEM_MENU.map((item) => ({ ...item, source: 'hub' })),
    ];
    const cap = this.menu.itemsPerPetal ?? DEFAULT_MENU.itemsPerPetal;

    for (const item of all) {
      const box = containers.find((c) => c.accepts.includes(item.petal));
      if (!box) continue; // 没有容器接这个类别 → 丢弃（注册表那边已经按类别校验过）
      grouped.get(box.id).push(item);
    }

    const out = {};
    for (const [id, items] of grouped) {
      out[id] = items
        .sort((a, b) => (a.order ?? 100) - (b.order ?? 100))
        .slice(0, cap);
    }
    return out;
  }

  // 平铺的入口清单（带类别）—— 给「壳自己分组」用（拖拽编辑菜单时，布局在壳那边）
  menuItems() {
    const containers = this.menu.containers ?? [];
    const all = [
      ...(this.registry.menuItems?.() ?? []),
      ...SYSTEM_MENU.map((item) => ({ ...item, source: 'hub' })),
    ];
    const out = all.filter((item) => containers.some((c) => c.accepts.includes(item.petal)));
    console.log('[gw] menuItems', out.length, JSON.stringify(out.map(i => i.petal)));
    return out
      .sort((a, b) => (a.order ?? 100) - (b.order ?? 100));
  }

  // 菜单的「元信息」：有哪些容器、每容器上限、环多大、用哪个渲染器
  menuMeta() {
    return {
      style: this.menu.style ?? DEFAULT_MENU.style,
      itemsPerPetal: this.menu.itemsPerPetal ?? DEFAULT_MENU.itemsPerPetal,
      layout: this.menu.layout ?? DEFAULT_MENU.layout,
      petals: this.menu.petals ?? DEFAULT_MENU.petals,
      containers: this.menu.containers ?? null,
    };
  }

  // 对话历史：读 brain 落盘的 chat.jsonl（一行一条），按会话过滤后取最近 N 条。
  // 为什么不用 brain 内存里的 _sessions：重启后就没历史了，而「看历史」要能翻到昨天。
  async readChatHistory({ session, limit } = {}) {
    const cap = Math.max(1, Math.min(200, Number(limit) || 60));
    let raw = '';
    try { raw = await readFile(path.join(this.dataDir, 'brain', 'chat.jsonl'), 'utf8'); } catch { return []; }
    const rows = [];
    for (const line of raw.split('\n')) {
      if (!line.trim()) continue;
      let r;
      try { r = JSON.parse(line); } catch { continue; }
      if (session && r.session && r.session !== session) continue;
      rows.push({
        ts: r.ts ?? null,
        role: r.role === 'user' ? 'user' : 'assistant',
        text: String(r.text ?? ''),
        channel: r.channel ?? '',
        session: r.session ?? '',
      });
    }
    return rows.slice(-cap);
  }

  // 菜单变了（适配器上线/下线/重载）→ 推全量，不做 diff
  pushMenu() {
    if (this.#conns.size === 0) return;
    const menu = this.menuView();
    const menuMeta = this.menuMeta();
    const menuItems = this.menuItems();
    for (const conn of this.#conns.values()) {
      if (conn.ready) this.#send(conn, { t: 'menu', menu, menuMeta, menuItems });
    }
  }

  // —— 便笺（中枢自有状态，控制消息，不进五类）——
  #onMemo(conn, msg) {
    if (!this.memos) return this.#send(conn, { t: 'ack', ok: false, reason: '便笺没启用' });
    try {
      let items;
      if (msg.t === 'memo:add') items = this.memos.add(msg.text);
      else if (msg.t === 'memo:toggle') items = this.memos.toggle(msg.id);
      else if (msg.t === 'memo:update') items = this.memos.update(msg.id, msg.text);
      else items = this.memos.remove(msg.id);
      for (const c of this.#conns.values()) if (c.ready) this.#send(c, { t: 'memos', items });
      return this.#send(conn, { t: 'ack', ok: true });
    } catch (err) {
      return this.#send(conn, { t: 'ack', ok: false, reason: String(err?.message ?? err) });
    }
  }

  #flushOffline(conn) {
    const { queue, dropped, chat, chatDropped } = this.#offline;
    this.#offline = { queue: [], dropped: 0, chat: [], chatDropped: 0 };

    // 2026-11-10 修（§5.2 第 2 个缺陷）：补发件与合成件都是「投递」，不是「新状态」。
    // 它们的 seq 一律置 null —— 否则手搭的 seq:0 会破 per-source 单调，壳按「seq ≤ lastSeq 就丢」去重时
    // 会把「离线期间 60 条通知」整条吃掉。契约：seq === null 的 notice/action 不参与对账、不许去重。
    const replay = (e) => ({ ...e, seq: null });

    if (dropped > 0) {
      this.#enqueue(conn, {
        v: 1, type: 'notice', source: 'hub', ts: Date.now(), seq: null,
        payload: { title: '有通知被丢弃', text: `离线期间丢弃 ${dropped} 条通知`, level: 'warn', droppedCount: dropped },
      });
    }
    // §2.5.6：重连别一次性灌 1000 条。>50 条合成一条摘要 + 附最新 5 条。
    // 合成摘要不算丢弃 —— 必达的是「知道有这些通知」，不是「逐字看」。
    if (queue.length > OFFLINE_SUMMARY_AT) {
      const latest = queue.slice(-OFFLINE_SUMMARY_KEEP);
      this.#enqueue(conn, {
        v: 1, type: 'notice', source: 'hub', ts: Date.now(), seq: null,
        payload: {
          title: '离线期间的通知',
          text: `离线期间 ${queue.length} 条通知，最新 ${latest.length} 条如下`,
          level: 'info',
        },
      });
      for (const e of latest) this.#enqueue(conn, replay(e));
    } else {
      for (const e of queue) this.#enqueue(conn, replay(e));
    }

    if (chatDropped > 0) {
      this.bus.emitFromHub({
        type: 'metric',
        payload: { id: 'chat.dropped', label: '聊天丢弃', value: chatDropped, level: 'warn' },
      });
    }
    for (const e of chat) conn.chatQueue.push(replay(e));
  }

  async #onActionRequest(conn, msg) {
    try {
      // B4：壳发起的动作没有 traceId 就补一个 —— 审计里能看见「这一下是壳点的」
      const traceId = msg.traceId ?? newTraceId('act');
      const result = await this.actions.request({
        id: msg.id,
        target: msg.target,
        payload: msg.payload ?? {},
        correlationId: msg.correlationId,
        requestMeta: { traceId },
      });
      this.#send(conn, { t: 'ack', ok: true, ...result });
    } catch (err) {
      const reason = String(err?.message ?? err);
      this.log.warn('hub', '动作请求被拒', { id: msg.id, error: reason });
      // 拒了也要留痕：账上记一行 denied（原来只有壳看得见那条 failed 事件）
      try { this.actions.denyExternal?.({ id: msg.id, target: msg.target, origin: 'shell', correlationId: msg.correlationId, reason }); } catch { /* 审计失败不拦回执 */ }
      // 只有「这个 cid 本来就没有在飞的动作」才推 failed：
      // 否则会把一条正在等确认的危险动作从壳的界面上抹掉，而中枢那边它还能被确认 60 秒。
      if (!this.actions.inflightState?.(msg.correlationId)) {
        this.bus.emitFromHub({
          type: 'action',
          payload: { id: msg.id ?? 'unknown', state: 'failed', danger: false, error: reason },
          correlationId: msg.correlationId,
        });
      }
      this.#send(conn, { t: 'ack', ok: false, reason });
    }
  }

  // —— 出站 ——

  // 控制消息广播（不走五类事件）：目前只有「停止朗读」这类即时指令用。
  // 不落盘、不计 seq —— 它只对「此刻连着的壳」有意义。
  broadcastControl(msg = {}) {
    let n = 0;
    for (const conn of this.#conns.values()) {
      if (!conn.ready) continue;
      this.#send(conn, { ...msg });
      n += 1;
    }
    return n;
  }

  #broadcast(envelope) {
    if (this.#conns.size === 0) {
      this.#stashOffline(envelope);
      return;
    }
    for (const conn of this.#conns.values()) this.#enqueue(conn, envelope);
    for (const conn of this.#conns.values()) this.#pump(conn);
  }

  #stashOffline(envelope) {
    const chat = envelope.type === 'notice' && envelope.payload?.chat === true;
    if (chat) {
      this.#offline.chat.push(envelope);
      if (this.#offline.chat.length > CHAT_QUEUE_CAP) {
        this.#offline.chat.shift();
        this.#offline.chatDropped += 1;
      }
      return;
    }
    // 只有必达件值得离线攒着；状态类事件重连时从快照拿最新值就够了
    if (envelope.type === 'notice' || envelope.type === 'action') {
      this.#offline.queue.push(envelope);
      this.#trimOffline();
    }
  }

  #enqueue(conn, envelope) {
    if (!conn.ready) {
      conn.holdback.push(envelope);
      if (conn.holdback.length > QUEUE_CAP) conn.holdback.shift();
      return;
    }

    const chat = envelope.type === 'notice' && envelope.payload?.chat === true;
    if (chat) {
      conn.chatQueue.push(envelope);
      while (conn.chatQueue.length > CHAT_QUEUE_CAP) {
        conn.chatQueue.shift();
        conn.chatDropped += 1;
        // §2.5.6：满了丢最旧并发 metric
        this.bus.emitFromHub({
          type: 'metric',
          payload: { id: 'chat.dropped', label: '聊天丢弃', value: conn.chatDropped, level: 'warn' },
        });
      }
      return;
    }

    // §2.5.6：notice/action 必达，但队列必须有上限 —— 没有上限的「必达」就是内存泄漏
    if (envelope.type === 'notice' || envelope.type === 'action') {
      conn.queue.push(envelope);
      while (this.#durableCount(conn) > QUEUE_CAP) {
        const i = conn.queue.findIndex((e) => e.type === 'notice' || e.type === 'action');
        if (i < 0) break;
        conn.queue.splice(i, 1);
        conn.dropped += 1;
      }
      return;
    }

    // 状态类：背压时按类型区别对待
    if (conn.ws.bufferedAmount > BACKPRESSURE_BYTES) {
      if (envelope.type === 'stream') return; // best-effort，直接丢
      if (envelope.type === 'session' || envelope.type === 'metric') {
        // 保留最新（合并）：把队列里同 id 的旧值剔掉
        const id = envelope.payload?.id;
        const i = conn.queue.findIndex(
          (e) => e.type === envelope.type && e.source === envelope.source && e.payload?.id === id,
        );
        if (i >= 0) conn.queue.splice(i, 1);
      }
    }
    conn.queue.push(envelope);
  }

  #durableCount(conn) {
    let n = 0;
    for (const e of conn.queue) if (e.type === 'notice' || e.type === 'action') n++;
    return n;
  }

  #pump(conn) {
    if (conn.ws.readyState !== 1) return; // OPEN
    while (conn.queue.length) {
      if (conn.ws.bufferedAmount > BACKPRESSURE_BYTES) return; // 等 drain，下一轮再发
      conn.ws.send(JSON.stringify(conn.queue.shift()));
    }
    while (conn.chatQueue.length) {
      if (conn.ws.bufferedAmount > BACKPRESSURE_BYTES) return;
      conn.ws.send(JSON.stringify(conn.chatQueue.shift()));
    }
  }

  #send(conn, obj) {
    if (conn.ws.readyState !== 1) return;
    conn.ws.send(JSON.stringify(obj));
  }

  async stop() {
    clearInterval(this.#pingTimer);
    clearInterval(this.#healthTimer);
    clearInterval(this.#externalTimer);
    this.#unsubscribe?.();
    this.#unsubscribe = null;
    for (const conn of this.#conns.values()) {
      // terminate 而不是 close：close 会等对端回手，测试里对端可能已经不在了
      try { conn.ws.terminate(); } catch { /* 已关 */ }
    }
    this.#conns.clear();
    await new Promise((resolve) => {
      if (!this.#wss) return resolve();
      this.#wss.close(resolve);
    });
    this.#wss = null;
  }
}
