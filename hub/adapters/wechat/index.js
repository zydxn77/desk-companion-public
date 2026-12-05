// 微信 iLink 适配器 —— 微信私聊 ↔ 同一个她（brain）↔ 原路回微信。
//
// 与 QQ 适配器的差别：QQ 是 NapCat 反连 WebSocket；iLink 是主进程主动 HTTPS 长轮询，
// 不需要协议端进程、不占端口。扫码登录由 tools/wechat-login.mjs 一次性完成，
// 凭据落在 data/wechat/credentials.json（不进 config、不进事件、不进 health）。
//
// 身份映射（借鉴 Undefined）：一个微信账号绑定一个「逻辑 QQ 号」，用它作 brain 的
// session，于是私聊历史、认知记忆、权限与 QQ 私聊同源；但 channel='wechat' 让壳和
// 审计知道这是微信来的。危险动作资格白名单只认 desktop / qq:private，微信默认没有。
//
// 安全与礼貌（对齐 QQ 适配器）：
//   - allowUsers 为空 = 谁都不理（默认闭嘴）；
//   - 按 message_id/client_id 去重、按会话限流；
//   - 未绑定凭据时只发「未配置」metric，不建任何网络连接。

import path from 'node:path';
import { IlinkTransport, parseUpdates, cleanOutgoing, requireHttpsUrl, LONG_POLL_TIMEOUT_MS, STALE_TOKEN_ERROR_CODE } from './ilink.js';
import { WechatStore } from './store.js';

const DEFAULTS = {
  credentialsFile: 'data/wechat/credentials.json',
  allowUsers: [],
  logicQq: '',
  ratePerMinute: 6,
  maxReplyChars: 400,
  longPollTimeoutMs: LONG_POLL_TIMEOUT_MS,
  retryDelayMs: 2000,
  backoffMs: 30000,
  failuresBeforeBackoff: 3,
};

const sleep = (ms, signal) => new Promise((resolve) => {
  if (signal?.aborted) return resolve();
  const t = setTimeout(() => { signal?.removeEventListener?.('abort', onAbort); resolve(); }, Math.max(0, ms));
  // 缺陷 12：正常到期要摘掉 abort 监听，否则每次 sleep 都泄漏一个监听器。
  const onAbort = () => { clearTimeout(t); resolve(); };
  signal?.addEventListener?.('abort', onAbort, { once: true });
});

// 缺陷 6：start 里的上线通知不能挂住中枢启动。给它一个有上限的等待，
// 超时就记一条 warn 继续，不阻塞 registry.load。
function withTimeout(promise, ms, label) {
  const p = Promise.resolve(promise);
  let timer = null;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => { const e = new Error(`${label} 超时（${ms}ms）`); e.isTimeout = true; reject(e); }, ms);
  });
  // 无论 promise 成败都清掉定时器，别让短任务也拖着 ms 毫秒的 timer。
  p.finally(() => clearTimeout(timer)).catch(() => {});
  return Promise.race([p, timeout]);
}

export function createWechatAdapter({ transport, store } = {}) {
  let ctxRef = null;
  let loopPromise = null;
  let running = false;
  let loopAbort = null;   // 缺陷 1：stop 主动打断在途长轮询，不等上游 35s
  let seen = new Set();
  let rate = new Map();
  let counts = { messages: 0, replies: 0 };
  // 测试注入优先：start() 重建实例时会保留这里的值
  const injected = { transport: transport ?? null, store: store ?? null };
  let activeTransport = injected.transport;
  let activeStore = injected.store;

  const cfg = () => ({ ...DEFAULTS, ...(ctxRef?.config ?? {}) });

  function emitState(value, level) {
    ctxRef?.emit?.({ type: 'metric', payload: { id: 'wechat.state', label: '微信 iLink', value, level } });
  }

  function emitToday() {
    ctxRef?.emit?.({ type: 'metric', payload: { id: 'wechat.today', label: '微信消息', value: counts.messages, unit: '条', level: 'ok' } });
  }

  function drop(reason, detail) {
    const now = Date.now();
    drop.at ??= new Map();
    if (now - (drop.at.get(reason) ?? 0) < 60_000) return;
    drop.at.set(reason, now);
    try { ctxRef?.log?.('info', `微信这条没处理：${reason}${detail ? `（${detail}）` : ''}`); } catch { /* 日志不拖垮 */ }
  }

  function rateOk(session) {
    const now = Date.now();
    const arr = (rate.get(session) ?? []).filter((t) => now - t < 60_000);
    if (arr.length >= cfg().ratePerMinute) { rate.set(session, arr); return false; }
    arr.push(now);
    rate.set(session, arr);
    return true;
  }

  function allowed(peer) {
    return cfg().allowUsers.map(String).includes(String(peer));
  }

  async function handleMessage(msg) {
    const ctx = ctxRef;
    const s = activeStore;
    if (!ctx || !s) return;
    const peer = String(msg.from ?? '');
    if (!peer) { drop('没有来源 id'); return; }
    if (!allowed(peer)) {
      // 只记 ID 不记正文；用户跑 --status 就能拿到要填进 allowUsers 的值
      try { await s.rememberPeer?.(peer); } catch { /* 记录失败不影响丢弃 */ }
      drop('来源不在白名单', `peer=${peer}`);
      return;
    }
    // 缺陷 4：白名单通过、且去重通过后才落 contextToken；陌生人不能借一条消息
    // 反复触发含 token 凭据文件的全量重写。
    if (msg.contextToken) {
      try { await s.rememberContext(peer, msg.contextToken); }
      catch (err) { if (err?.code === 'WECHAT_STORE_STALE') throw err; /* 其他落盘失败不影响回话 */ }
    }
    if (seen.has(msg.dedupeKey)) { drop('重复消息', `key=${msg.dedupeKey}`); return; }
    seen.add(msg.dedupeKey);
    if (seen.size > 2048) seen = new Set([...seen].slice(-1024));
    try { await s.markSeen(msg.dedupeKey); }
    catch (err) { if (err?.code === 'WECHAT_STORE_STALE') throw err; }

    const logicQq = String(cfg().logicQq ?? '').trim() || peer;
    const session = `wechat:private:${logicQq}`;
    if (!rateOk(session)) { drop('限流', session); return; }

    counts.messages += 1;
    emitToday();
    let reply;
    try {
      reply = await ctx.ask(msg.text, { channel: 'wechat', session });
    } catch (err) {
      ctx.log('warn', `微信回话失败：${String(err?.message ?? err)}`);
      return;
    }
    const cut = cleanOutgoing(reply).slice(0, cfg().maxReplyChars);
    if (!cut) return;
    try {
      const c = s.credentials();
      await activeTransport.sendText({
        token: c.token,
        peerId: peer,
        text: cut,
        contextToken: msg.contextToken || s.contextToken(peer),
      });
      counts.replies += 1;
    } catch (err) {
      ctx.log('warn', `微信回发失败：${String(err?.message ?? err)}`);
    }
  }

  async function loop(signal) {
    const ctx = ctxRef;
    const s = activeStore;
    if (!ctx || !s) return;
    let failures = 0;
    let timeoutMs = cfg().longPollTimeoutMs;
    while (running && !signal?.aborted) {
      const remaining = s.pauseRemaining();
      if (remaining > 0) {
        await sleep(Math.min(remaining, 5000), signal);
        continue;
      }
      const c = s.credentials();
      if (!c) {
        emitState('未绑定', 'off');
        await sleep(3000, signal);
        continue;
      }
      try {
        const base = String(c.baseUrl || '').trim();
        // 缺陷 16：凭据里的 baseUrl 也走 HTTPS 校验，别让篡改后的 URL 把 Bearer token 发出去。
        activeTransport.baseUrl = base ? requireHttpsUrl(base, 'baseUrl').href.replace(/\/$/, '') : activeTransport.baseUrl;
        // 缺陷 5：客户端计时器比服务端 hold 多留 5s 余量，避免空闲轮询被自己 abort 计成故障。
        const clientTimeout = Math.max(1000, timeoutMs + 5000);
        const payload = await activeTransport.getUpdates({ token: c.token, cursor: s.state.cursor, timeoutMs: clientTimeout, signal });
        const batch = parseUpdates(payload);
        for (const msg of batch.messages) await handleMessage(msg);
        if (batch.nextCursor) await s.setCursor(batch.nextCursor);
        // 动态超时按服务端 hold 值走（客户端那 5s 余量只用于本地计时器）
        if (batch.timeoutMs) timeoutMs = batch.timeoutMs;
        failures = 0;
      } catch (err) {
        if (signal?.aborted || !running) return;
        // 缺陷 7：凭据被 CLI 解绑/重登改过 → 旧内存 state 已失效，停轮询等重启，别再写回覆盖。
        if (err?.code === 'WECHAT_STORE_STALE') {
          ctx.log('warn', '微信凭据已被外部改动，本实例停止轮询，请重启中枢加载新凭据');
          emitState('凭据已变，需重启', 'warn');
          running = false;
          return;
        }
        if (err?.stale || err?.code === STALE_TOKEN_ERROR_CODE) {
          try { await s.setPauseUntil(Date.now() + 60 * 60 * 1000); } catch { /* 写盘失败不该抛成 unhandled */ }
          ctx.log('warn', '微信 token 过期，暂停轮询 1 小时，需重新扫码绑定');
          emitState('token 过期', 'warn');
          await sleep(5000, signal);
          continue;
        }
        // 缺陷 5：超时/中止是长轮询的正常空转，不算业务失败、不进退避。
        if (err?.isTimeout || err?.name === 'AbortError') {
          await sleep(200, signal);
          continue;
        }
        failures += 1;
        const delay = failures >= cfg().failuresBeforeBackoff ? cfg().backoffMs : cfg().retryDelayMs;
        ctx.log('warn', `微信轮询失败（${failures}）：${String(err?.message ?? err)}`);
        if (failures >= cfg().failuresBeforeBackoff) failures = 0;
        await sleep(delay, signal);
      }
    }
  }

  return {
    apiVersion: 1,
    id: 'wechat',
    configSchema: {
      type: 'object',
      properties: {
        credentialsFile: { type: 'string', default: DEFAULTS.credentialsFile },
        allowUsers: { type: 'array', items: { type: 'string' }, default: DEFAULTS.allowUsers },
        logicQq: { type: 'string', default: '' },
        ratePerMinute: { type: 'integer', minimum: 1, default: DEFAULTS.ratePerMinute },
        maxReplyChars: { type: 'integer', minimum: 50, default: DEFAULTS.maxReplyChars },
        longPollTimeoutMs: { type: 'integer', minimum: 1000, default: DEFAULTS.longPollTimeoutMs },
        retryDelayMs: { type: 'integer', minimum: 100, default: DEFAULTS.retryDelayMs },
        backoffMs: { type: 'integer', minimum: 1000, default: DEFAULTS.backoffMs },
        failuresBeforeBackoff: { type: 'integer', minimum: 1, default: DEFAULTS.failuresBeforeBackoff },
      },
      additionalProperties: false,
    },
    actions: [],
    // 用默认的 online 花瓣：registry 的 petalIds 只认中枢下发的瓣表（默认不含 wechat/qq）
    menu: [
      { petal: 'online', id: 'wechat.status', label: '微信状态', icon: 'chat', kind: 'S', metricId: 'wechat.state', order: 9 },
    ],

    async start(ctx) {
      // 缺陷 10：重复 start 守卫，别让两条循环并发（旧 loopPromise 被覆盖成孤儿）。
      if (running) return;
      ctxRef = ctx;
      rate = new Map();
      counts = { messages: 0, replies: 0 };
      running = true;
      const c = cfg();
      const file = path.isAbsolute(c.credentialsFile)
        ? c.credentialsFile
        : path.join(ctx.dataDir ?? 'data', path.basename(path.dirname(c.credentialsFile)), path.basename(c.credentialsFile));
      activeStore = injected.store ?? new WechatStore(file);
      activeTransport = injected.transport ?? new IlinkTransport({ fetchImpl: globalThis.fetch });
      await activeStore.load();
      // 缺陷 2：把落盘的 seen 读回来，崩溃窗口内重投的同一批消息不会在重启后再回一次。
      seen = activeStore.seenSet?.() ?? new Set();
      if (activeStore.hasCredentials()) {
        emitState('已绑定', 'ok');
        ctx.log('info', `微信 iLink 已绑定（逻辑 QQ ${c.logicQq || '未设'}，白名单 ${c.allowUsers.length}）`);
        // 缺陷 6：上线通知不阻塞中枢启动（超时上限 5s，失败只记 warn）。
        try {
          await withTimeout(activeTransport.notify({ token: activeStore.credentials().token, start: true }), 5000, '微信上线通知');
        } catch (err) { ctx.log('warn', `微信上线通知失败：${String(err?.message ?? err)}`); }
      } else {
        emitState('未绑定', 'off');
        ctx.log('info', '微信 iLink 未绑定：运行 tools/wechat-login.mjs 扫码后重启适配器');
      }
      // 合并中枢 signal 与本地 stop signal：任一中止都停下长轮询
      loopAbort = new AbortController();
      const onCtxAbort = () => loopAbort?.abort();
      if (ctx.signal?.aborted) loopAbort.abort();
      else ctx.signal?.addEventListener?.('abort', onCtxAbort, { once: true });
      loopPromise = loop(loopAbort.signal).finally(() => {
        ctx.signal?.removeEventListener?.('abort', onCtxAbort);
      });
    },

    async stop() {
      running = false;
      try { loopAbort?.abort(); } catch { /* 忽略 */ }
      // 缺陷 11：stop 里每一步都不能把异常抛成 unhandledRejection（hub 收到会 exit(1)）
      try {
        const c = activeStore?.credentials();
        if (c) await withTimeout(activeTransport?.notify({ token: c.token, start: false }), 2000, '微信下线通知');
      } catch { /* 退出通知失败不阻塞 */ }
      // 缺陷 1：signal 先中断在途长轮询；即便如此也不无限等，留 registry 的 5s 上限余量。
      try { await withTimeout(loopPromise ?? Promise.resolve(), 4000, '微信轮询收尾'); } catch { /* 循环自己吞错或超时，都不阻塞退出 */ }
      loopPromise = null;
      activeStore = null;
      activeTransport = null;
      ctxRef = null;
    },

    // 契约要求：本适配器没有可执行动作（扫码走 CLI）
    async onAction() { throw new Error('微信适配器没有可执行动作'); },

    get config() { return cfg(); },
    connected() { return Boolean(activeStore?.hasCredentials?.()); },
    metrics() { return { ...counts }; },

    // 测试注入点（生产不用）：写入 injected，start() 重建实例时也会保留
    _inject(deps) {
      if (deps?.transport) injected.transport = deps.transport;
      if (deps?.store) injected.store = deps.store;
    },
  };
}

export default createWechatAdapter();
