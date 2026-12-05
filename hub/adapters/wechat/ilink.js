// 微信 iLink 协议层 —— 纯 HTTP/JSON，Node 原生 fetch 实现，零第三方依赖。
//
// 来源：69gg/weixin-ilink-client（MIT）的 2.4.6 线协议兼容实现，用 Node 重写。
// 端点全部是 HTTPS + JSON，没有 WebSocket；长轮询靠 getupdates 的 read timeout。
//
// 边界：
//   * 本文件只做「线上协议 ↔ JS 对象」，不做会话、去重、大脑调用（那是 adapter/index.js）；
//   * 不存凭据、不写盘（凭据与游标在 store.js）；
//   * 所有 URL 强制 https，防被配置成 http 把 token 送出去。

import { randomBytes, randomUUID } from 'node:crypto';
import { readJson } from '../../core/http-drain.js';

// 读 JSON：真实 fetch 响应走 readJson（顺便完整消费 body，防 undici paused 断言）；
// 测试里的极简假响应只有 json()，也能兜住。
async function readJsonBody(res) {
  if (res && typeof res.text === 'function') return await readJson(res);
  try { return await res?.json?.() ?? null; } catch { return null; }
}

export const PROTOCOL_COMPAT_VERSION = '2.4.6';
export const DEFAULT_API_BASE_URL = 'https://ilinkai.weixin.qq.com';
export const DEFAULT_CDN_BASE_URL = 'https://novac2c.cdn.weixin.qq.com/c2c';
export const DEFAULT_BOT_TYPE = '3';
export const API_TIMEOUT_MS = 15000;
export const LONG_POLL_TIMEOUT_MS = 35000;
export const STALE_TOKEN_ERROR_CODE = -14;
export const QR_SESSION_TTL_MS = 5 * 60 * 1000;
export const SEEN_MESSAGE_LIMIT = 2048;

// 客户端版本按 major.minor.patch 编成 uint32（2.4.6 → 0x020406）
export function encodeClientVersion(version = PROTOCOL_COMPAT_VERSION) {
  const parts = String(version).split('.').slice(0, 3).map((p) => {
    const n = Number.parseInt(p, 10);
    return Number.isFinite(n) ? n : 0;
  });
  while (parts.length < 3) parts.push(0);
  const [major, minor, patch] = parts;
  return (((major & 0xff) << 16) | ((minor & 0xff) << 8) | (patch & 0xff)) >>> 0;
}

export const ILINK_APP_CLIENT_VERSION = encodeClientVersion();

// 只接受绝对 HTTPS URL。二维码 redirect 给的 host 也走这里二次校验。
export function requireHttpsUrl(raw, label = 'URL') {
  let u;
  try { u = new URL(String(raw ?? '')); } catch { throw new Error(`${label} 不是合法 URL`); }
  if (u.protocol !== 'https:' || !u.hostname) throw new Error(`${label} 必须是绝对 HTTPS URL`);
  return u;
}

export function redirectBaseUrl(host) {
  const h = String(host ?? '').trim();
  // 只收裸 host，带路径/端口/用户名都不接受
  if (!/^[A-Za-z0-9.-]+$/.test(h) || h.includes('..')) throw new Error('二维码重定向 host 不合法');
  return `https://${h}`;
}

// 每次请求的 X-WECHAT-UIN：4 随机字节 → uint32 十进制字符串 → base64
export function randomWechatUin() {
  const n = randomBytes(4).readUInt32BE(0);
  return Buffer.from(String(n), 'ascii').toString('base64');
}

export function baseInfo() {
  return { channel_version: PROTOCOL_COMPAT_VERSION, bot_agent: `lingxi-ilink/1.0.0` };
}

function authHeaders(token, { authenticated = true } = {}) {
  const headers = {
    'iLink-App-Id': 'bot',
    'iLink-App-ClientVersion': String(ILINK_APP_CLIENT_VERSION),
  };
  if (!authenticated) return headers;
  headers['Content-Type'] = 'application/json';
  headers['AuthorizationType'] = 'ilink_bot_token';
  headers['X-WECHAT-UIN'] = randomWechatUin();
  if (String(token ?? '').trim()) headers.Authorization = `Bearer ${String(token).trim()}`;
  return headers;
}

// 从响应里取错误码：errcode / ret 都可以，非 0 即失败。
// 上游有时把码写成字符串（如 "-14"），必须认，否则 token 过期被当成功（缺陷 9）。
export function responseErrorCode(payload) {
  for (const key of ['errcode', 'ret']) {
    const raw = payload?.[key];
    if (typeof raw === 'number' || typeof raw === 'string') {
      const v = Number(raw);
      if (Number.isInteger(v) && v !== 0) return v;
    }
  }
  return 0;
}

function assertRet(payload, operation) {
  const code = responseErrorCode(payload);
  if (code !== 0) {
    const err = new Error(`iLink ${operation} 失败（${code}）：${String(payload?.errmsg ?? '')}`);
    err.code = code;
    err.operation = operation;
    throw err;
  }
  return payload;
}

// 传输层：可注入 fetch，测试里塞假实现即可，不打真实网络
export class IlinkTransport {
  constructor({ fetchImpl = globalThis.fetch, baseUrl = DEFAULT_API_BASE_URL, timeoutMs = API_TIMEOUT_MS } = {}) {
    if (typeof fetchImpl !== 'function') throw new Error('fetchImpl 必须是函数');
    this.fetch = fetchImpl;
    this.baseUrl = requireHttpsUrl(baseUrl, 'baseUrl').href.replace(/\/$/, '');
    this.timeoutMs = Number(timeoutMs) || API_TIMEOUT_MS;
  }

  // signal：外部中止（适配器 stop / 中枢退出）。与内部超时共用一个 controller，
  // 任一触发都立即打断 fetch 和 body 读取，别让 stop() 卡在 35s 长轮询上。
  async _request(method, url, { body, token, timeoutMs, authenticated = true, signal } = {}) {
    requireHttpsUrl(url, '请求地址');
    const controller = new AbortController();
    const onAbort = () => controller.abort();
    if (signal?.aborted) controller.abort();
    else signal?.addEventListener?.('abort', onAbort, { once: true });
    const ms = Number(timeoutMs) || this.timeoutMs;
    const timer = setTimeout(() => controller.abort(), ms);
    let res;
    let payload;
    try {
      res = await this.fetch(url, {
        method,
        headers: authHeaders(token, { authenticated }),
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: controller.signal,
      });
      if (!res?.ok) {
        // 非 2xx：读 body 里的 errcode（如 401/403 表示 token 过期），别只看状态码（缺陷 8）
        const detail = await readJsonBody(res);
        const code = responseErrorCode(detail);
        const err = new Error(`iLink HTTP ${res?.status ?? '?'}${code ? ` (${code})` : ''}`);
        err.status = res?.status;
        err.code = code;
        throw err;
      }
      // body 读取也纳入超时/中止（缺陷 6）：响应头到了但 body 停滞时同样要能被 stop 解开。
      payload = await Promise.race([
        readJsonBody(res).then((v) => ({ value: v })),
        new Promise((_, reject) => {
          const onAbortBody = () => {
            const e = new Error('iLink 请求中止');
            e.name = 'AbortError';
            reject(e);
          };
          if (controller.signal.aborted) return onAbortBody();
          controller.signal.addEventListener('abort', onAbortBody, { once: true });
        }),
      ]).then((r) => r.value);
    } catch (err) {
      if (controller.signal.aborted && !signal?.aborted) {
        const timeoutErr = new Error(`iLink 请求超时（${ms}ms）`);
        timeoutErr.isTimeout = true;
        throw timeoutErr;
      }
      throw err;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener?.('abort', onAbort);
    }
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw new Error('iLink 响应不是对象');
    return payload;
  }

  // ① 扫码：POST get_bot_qrcode?bot_type=3  body {local_token_list:[…]} → {qrcode, qrcode_img_content}
  async startQrLogin({ localTokens = [], botType = DEFAULT_BOT_TYPE } = {}) {
    const tokens = localTokens.map((t) => String(t).trim()).filter(Boolean).slice(-10);
    const url = `${this.baseUrl}/ilink/bot/get_bot_qrcode?bot_type=${encodeURIComponent(botType)}`;
    const payload = await this._request('POST', url, { body: { local_token_list: tokens } });
    if (typeof payload.qrcode !== 'string' || !payload.qrcode.trim()) throw new Error('扫码响应缺 qrcode');
    if (typeof payload.qrcode_img_content !== 'string' || !payload.qrcode_img_content.trim()) throw new Error('扫码响应缺二维码内容');
    return { qrcode: payload.qrcode.trim(), qrcodeUrl: payload.qrcode_img_content.trim(), currentBaseUrl: this.baseUrl };
  }

  // ② 轮询扫码状态：GET get_qrcode_status?qrcode=…[&verify_code=…]（不带鉴权头）
  async pollQrLogin({ baseUrl, qrcode, verifyCode = '', timeoutMs = LONG_POLL_TIMEOUT_MS } = {}) {
    const root = requireHttpsUrl(baseUrl || this.baseUrl, 'baseUrl').href.replace(/\/$/, '');
    let url = `${root}/ilink/bot/get_qrcode_status?qrcode=${encodeURIComponent(qrcode)}`;
    if (verifyCode) url += `&verify_code=${encodeURIComponent(verifyCode)}`;
    return await this._request('GET', url, { timeoutMs, authenticated: false });
  }

  // ③ 长轮询收消息：POST getupdates {get_updates_buf, base_info}
  // signal：适配器 stop 时打断在途长轮询（缺陷 1）。
  async getUpdates({ token, cursor = '', timeoutMs = LONG_POLL_TIMEOUT_MS, signal } = {}) {
    const url = `${this.baseUrl}/ilink/bot/getupdates`;
    return await this._request('POST', url, {
      token,
      timeoutMs,
      signal,
      body: { get_updates_buf: String(cursor ?? ''), base_info: baseInfo() },
    });
  }

  // ④ 发文本：POST sendmessage {msg:{item_list:[{type:1,text_item:{text}}]}, base_info}
  async sendText({ token, peerId, text, contextToken = '' } = {}) {
    const peer = String(peerId ?? '').trim();
    const body = String(text ?? '');
    if (!peer) throw new Error('收件人不能为空');
    if (!body) throw new Error('文本不能为空');
    const msg = {
      from_user_id: '',
      to_user_id: peer,
      client_id: `lingxi-ilink-${randomUUID()}`,
      message_type: 2,       // BOT
      message_state: 2,      // FINISH
      item_list: [{ type: 1, text_item: { text: body } }],
    };
    if (String(contextToken ?? '').trim()) msg.context_token = String(contextToken).trim();
    const url = `${this.baseUrl}/ilink/bot/sendmessage`;
    assertRet(await this._request('POST', url, { token, body: { msg, base_info: baseInfo() } }), 'sendmessage');
    return { clientId: msg.client_id };
  }

  // ⑤ 会话开始/结束通知
  async notify({ token, start = true } = {}) {
    const op = start ? 'notifystart' : 'notifystop';
    const url = `${this.baseUrl}/ilink/bot/msg/${op}`;
    assertRet(await this._request('POST', url, { token, body: { base_info: baseInfo() } }), op);
  }
}

// getupdates 响应 → 规范化消息数组。只认 USER 类型的文本/语音转写；
// 图片/文件/视频这类媒体第一版只记一条占位，交给大脑知道「对方发了东西」。
export const ITEM = Object.freeze({ TEXT: 1, IMAGE: 2, VOICE: 3, FILE: 4, VIDEO: 5 });

export function parseInbound(raw) {
  const value = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const items = Array.isArray(value.item_list) ? value.item_list : [];
  let text = '';
  const media = [];
  for (const it of items) {
    if (!it || typeof it !== 'object') continue;
    const type = Number(it.type) || 0;
    if (type === ITEM.TEXT) {
      const t = String(it?.text_item?.text ?? '');
      if (t) text = text ? `${text}\n${t}` : t;
    } else if (type === ITEM.VOICE) {
      const t = String(it?.voice_item?.text ?? '');
      if (t) text = text ? `${text}\n${t}` : t;
      else media.push('语音');
    } else if (type === ITEM.IMAGE) media.push('图片');
    else if (type === ITEM.FILE) media.push(`文件：${String(it?.file_item?.file_name ?? '')}`.trim());
    else if (type === ITEM.VIDEO) media.push('视频');
  }
  if (media.length) text = (text ? `${text} ` : '') + `（微信${media.join('、')}）`;
  const messageId = String(value.message_id ?? '');
  const clientId = String(value.client_id ?? '');
  const from = String(value.from_user_id ?? '');
  const seqRaw = value.seq;
  const seq = Number(seqRaw) || 0;
  const account = String(value.account_id ?? '');
  // 去重键（缺陷 3）：优先 message_id/client_id；都没有才用 seq+from，
  // seq 也缺时不能退化成常量（否则同一人后续消息全被当重复丢弃）——
  // 这时用「来源 + 规范化正文」的轻量哈希，保证不同内容有不同键。
  let dedupeKey;
  if (messageId || clientId) {
    dedupeKey = `${account}:${messageId || clientId}`;
  } else if (seqRaw !== undefined && seqRaw !== null && seqRaw !== '' && Number.isFinite(Number(seqRaw))) {
    dedupeKey = `${account}:${seq}:${from}`;
  } else {
    // FNV-1a 32 位，够本地去重；不引入 crypto 依赖
    const basis = `${from}\u0000${text}`;
    let h = 0x811c9dc5;
    for (let i = 0; i < basis.length; i++) {
      h ^= basis.charCodeAt(i);
      h = Math.imul(h, 0x01000193) >>> 0;
    }
    dedupeKey = `${account}:txt:${from}:${h.toString(16)}`;
  }
  return {
    text: text.trim(),
    from,
    to: String(value.to_user_id ?? ''),
    contextToken: String(value.context_token ?? ''),
    messageId,
    clientId,
    seq,
    dedupeKey,
  };
}

export function parseUpdates(payload) {
  const p = payload && typeof payload === 'object' ? payload : {};
  const code = responseErrorCode(p);
  if (code === STALE_TOKEN_ERROR_CODE) {
    const err = new Error('iLink token 已过期，需暂停');
    err.code = STALE_TOKEN_ERROR_CODE;
    err.stale = true;
    throw err;
  }
  if (code !== 0) {
    const err = new Error(`iLink getupdates 失败（${code}）：${String(p.errmsg ?? '')}`);
    err.code = code;
    throw err;
  }
  const msgs = Array.isArray(p.msgs) ? p.msgs.map(parseInbound) : [];
  const nextCursor = String(p.get_updates_buf ?? '');
  const timeoutMsRaw = Number(p.longpolling_timeout_ms);
  return {
    messages: msgs.filter((m) => m.text),
    nextCursor,
    timeoutMs: Number.isFinite(timeoutMsRaw) && timeoutMsRaw > 0 ? timeoutMsRaw : null,
  };
}

// 扫码状态常量（上游拼写成 scaned，照抄，别自作主张改对）
export const QR = Object.freeze({
  WAIT: 'wait',
  SCANNED: 'scaned',
  CONFIRMED: 'confirmed',
  EXPIRED: 'expired',
  REDIRECT: 'scaned_but_redirect',
  NEED_CODE: 'need_verifycode',
  CODE_BLOCKED: 'verify_code_blocked',
  BOUND: 'binded_redirect',
});

export function parseQrStatus(payload) {
  const p = payload && typeof payload === 'object' ? payload : {};
  const status = String(p.status ?? '');
  if (!Object.values(QR).includes(status)) throw new Error(`未知扫码状态：${status}`);
  const out = { status, message: '', credentials: null, redirectHost: '' };
  if (status === QR.REDIRECT) {
    out.redirectHost = String(p.redirect_host ?? '');
    if (!out.redirectHost) throw new Error('扫码重定向缺 redirect_host');
    out.message = '已扫码，切换到新端点';
  } else if (status === QR.CONFIRMED) {
    for (const key of ['ilink_bot_id', 'bot_token', 'ilink_user_id']) {
      if (typeof p[key] !== 'string' || !p[key].trim()) throw new Error(`扫码确认缺 ${key}`);
    }
    out.credentials = {
      accountId: String(p.ilink_bot_id).trim(),
      token: String(p.bot_token).trim(),
      userId: String(p.ilink_user_id).trim(),
      baseUrl: String(p.baseurl ?? '').trim(),
    };
    out.message = '登录成功';
  } else {
    const messages = {
      [QR.WAIT]: '等待扫码',
      [QR.SCANNED]: '已扫码，等待确认',
      [QR.EXPIRED]: '二维码已过期',
      [QR.NEED_CODE]: '需要验证码',
      [QR.CODE_BLOCKED]: '验证码尝试过多，已被限制',
      [QR.BOUND]: '该微信已绑定',
    };
    out.message = messages[status] ?? status;
  }
  return out;
}

// 出口清洗：复用 QQ 那套（内部标记不能原样发到微信）
export function cleanOutgoing(text) {
  let s = String(text ?? '');
  s = s.replace(/<system_reminder>[\s\S]*?<\/system_reminder>/gi, ' ');
  s = s.replace(/<\/?system_reminder>/gi, ' ');
  s = s.replace(/\[\[run:[^\]]*\]\]/g, ' ');
  s = s.replace(/<\|?DSML\|?[^>]*>/gi, ' ');
  s = s.replace(/<\/?(?:tool_calls?|function_calls?|tool_result)\b[^>]*>/gi, ' ');
  s = s.replace(/\[CQ:[^\]]*\]/g, ' ');
  return s.replace(/[ \t]{2,}/g, ' ').replace(/\n{3,}/g, '\n\n').trim();
}
