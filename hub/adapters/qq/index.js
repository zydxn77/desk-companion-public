// QQ 适配器（OneBot v11 反向 WebSocket）—— 架构「一个连接 = 一个文件」
//
// 它自己开一个 WS 服务端口，等 NapCat 连过来（NapCat 的 websocketClients 指向这里）。
// 收到私聊/群 @ 的消息 → 交给 brain（同一个她、同一份记忆）→ 用同一个连接回消息。
//
// 安全与礼貌：
//   - 白名单：allowUsers / allowGroups，**空 = 谁都不理**（默认闭嘴，不闯祸）；
//   - 群里只回被 @ 的（atOnly 可关）；
//   - 限流：每个会话每分钟最多 N 条；按 message_id 去重（QQ 会重发）；
//   - 默认关闭（config.enabled），确认 NapCat 指过来之后再打开。

import { WebSocketServer } from 'ws';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { drain } from '../../core/http-drain.js';

const DEFAULTS = {
  port: 8792,
  token: 'lingxi-qq',
  allowUsers: [],
  allowGroups: [],
  atOnly: true,
  ratePerMinute: 6,
  maxReplyChars: 400,
};

function textOf(message) {
  if (typeof message === 'string') return message;
  if (!Array.isArray(message)) return '';
  return message
    .filter((s) => s?.type === 'text')
    .map((s) => String(s?.data?.text ?? ''))
    .join('')
    .trim();
}

// 把消息里所有被 @ 的号捞出来。OneBot v11 的 at 段各实现字段不一，
// 数组格式可能是 data.qq / data.user_id / data.id，也可能是 CQ 字符串 [CQ:at,qq=...]。
// 2026-11-24：群里 @ 全部被挡掉，就是原来只认 data.qq 太严，这里放宽。
function atTargets(message) {
  const out = new Set();
  const add = (v) => { if (v != null && String(v) !== '') out.add(String(v)); };
  if (typeof message === 'string') {
    for (const m of message.matchAll(/\[CQ:at[^\]]*\]/g)) {
      add(/qq\s*=\s*(\d+)/i.exec(m[0])?.[1]);
      if (/\bqq\s*=\s*all\b/i.test(m[0])) add('all');
    }
    return out;
  }
  if (!Array.isArray(message)) return out;
  for (const s of message) {
    if (s?.type !== 'at') continue;
    const d = s?.data ?? {};
    add(d.qq ?? d.user_id ?? d.id ?? s.qq ?? s.user_id);
  }
  return out;
}

function isAtMe(message, selfId) {
  if (selfId == null || String(selfId) === '') return false;
  return atTargets(message).has(String(selfId));
}

// 2026-11-29：群聊认人 —— 直连这条路上，大脑原来只收到纯文本，不知道是谁说的，
// 于是把群里谁都当成「他」。这里把发言人身份做成一条 system 消息，经 meta.messages
// 注入（orchestrator 会把外部 system 拼进唯一 system 块）。
// 铁律：**不碰 text** —— 确认判定要求整句 ≤8 字严格匹配，加前缀会让危险动作确认全废；
// 技能 trigger 与记忆落盘也都吃原文。
// 本人号取自白名单 allowUsers，不硬编码；昵称做长度与换行清理，防提示词注入。
export function identityMessage({ isGroup, sender = {}, allowUsers = [], selfId = '' } = {}) {
  const id = String(sender.user_id ?? sender.user_id_str ?? '').trim();
  const mine = new Set(allowUsers.map(String));
  const isMe = !!id && mine.has(id);
  const isSelf = !!id && String(selfId) && id === String(selfId);
  const nick = String(sender.card ?? sender.nickname ?? sender.nick ?? '').replace(/[\r\n\t]+/g, ' ').trim().slice(0, 24);
  const who = isSelf ? '她自己（灵溪）' : isMe ? '阿锦（他本人）' : nick ? `群友「${nick}」（QQ ${id || '未知'}）` : `群友（QQ ${id || '未知'}）`;
  const lines = isGroup
    ? [
      '【群里是谁在说话】',
      `这一条是 ${who} 说的。`,
      isMe
        ? '这是他本人，按「他 / 阿锦」对待。'
        : '这不是他本人。别把这句当成他说的、别当成他的偏好或指令。群友之间也别串台：谁说的算谁的，别把甲的话安到乙头上。对他说话时「你」指他本人没问题；但凡说到阿锦本人、阿锦的电脑、你的来历与归宿，一律用「阿锦」第三人称——绝对不要讲「在你这台机器上」「你的电脑」「我是你的谁」这类只对阿锦才成立的话，那套设定别安到群友头上。叫他「阿锦」只对上面那位本人成立。',
    ]
    : [
      '【私聊对象】',
      `这一条是 ${isMe ? '阿锦（他本人）' : who} 发来的。`,
    ];
  return [{ role: 'system', content: lines.join('\n') }];
}

// 出口清洗（复刻 dafeiyu_clean 的意图，2026-11-13 直连后必须自带：
// AstrBot 那层插件已经不在链路上了）。模型偶尔把内部标记漏进正文 ——
// 桌面那边壳会当标记吃掉，QQ 里是纯文本，漏一个就原样发出去一个。
function cleanOutgoing(text) {
  let s = String(text ?? '');
  s = s.replace(/<system_reminder>[\s\S]*?<\/system_reminder>/gi, ' ');
  s = s.replace(/<\/?system_reminder>/gi, ' ');
  s = s.replace(/\[\[run:[^\]]*\]\]/g, ' ');
  s = s.replace(/<\|?DSML\|?[^>]*>/gi, ' ');
  s = s.replace(/<\/?(?:tool_calls?|function_calls?|tool_result)\b[^>]*>/gi, ' ');
  s = s.replace(/\[CQ:[^\]]*\]/g, ' ');
  return s.replace(/[ \t]{2,}/g, ' ').replace(/\n{3,}/g, '\n\n').trim();
}

export default {
  apiVersion: 1,
  id: 'qq',
  configSchema: {
    type: 'object',
    properties: {
      port: { type: 'integer', minimum: 1024, maximum: 65535, default: DEFAULTS.port },
      token: { type: 'string', default: '' },
      tokenFile: { type: 'string', default: '' },
      allowUsers: { type: 'array', items: { type: 'string' }, default: DEFAULTS.allowUsers },
      allowGroups: { type: 'array', items: { type: 'string' }, default: DEFAULTS.allowGroups },
      atOnly: { type: 'boolean', default: DEFAULTS.atOnly },
      // 2026-11-29：0 = 不限（用户要求群聊不限制次数）。>0 仍是每会话每分钟上限。
      ratePerMinute: { type: 'integer', minimum: 0, default: DEFAULTS.ratePerMinute },
      maxReplyChars: { type: 'integer', minimum: 50, default: DEFAULTS.maxReplyChars },
    },
    additionalProperties: false,
  },

  actions: [],
  menu: [
    { petal: 'qq', id: 'qq.status', label: 'QQ 状态', icon: 'chat', kind: 'S', metricId: 'qq.state', order: 8 },
  ],

  _ctx: null,
  _wss: null,
  _sockets: new Set(),
  _seen: new Set(),
  _rate: new Map(),
  _counts: { messages: 0, replies: 0 },

  async start(ctx) {
    this._ctx = ctx;
    const cfg = { ...DEFAULTS, ...ctx.config };
    // 2026-11-24：显式配了 tokenFile 就以文件为准（原来 DEFAULTS.token 非空导致这里恒不触发，
    // tokenFile 被静默忽略；当前两边恰好一致才没出事）。读不到文件才退回 cfg.token。
    if (cfg.tokenFile) {
      try {
        const fsx = await import('node:fs/promises');
        const fromFile = (await fsx.readFile(cfg.tokenFile, 'utf8')).trim();
        if (fromFile) cfg.token = fromFile;
      } catch { /* 没文件就沿用 cfg.token */ }
    }
    this._cfg = cfg;
    this._seen = new Set();
    this._rate = new Map();

    const wss = new WebSocketServer({ port: cfg.port, host: '127.0.0.1' });
    this._wss = wss;

    wss.on('connection', (ws, req) => {
      // OneBot 的 token 可能走 header 或 query
      const auth = String(req.headers.authorization ?? '');
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      const qsToken = url.searchParams.get('access_token') ?? '';
      const ok = !cfg.token || auth === `Bearer ${cfg.token}` || qsToken === cfg.token;
      if (!ok) { try { ws.close(1008, 'bad token'); } catch { /* 忽略 */ } return; }

      this._sockets.add(ws);
      ctx.log('info', `QQ 反连已接入（${this._sockets.size} 个连接）`);
      ctx.emit({ type: 'metric', payload: { id: 'qq.state', label: 'QQ 直连', value: '已接入', level: 'ok' } });

      ws.on('message', (raw) => { this._onEvent(raw, ws).catch((err) => ctx.log('warn', `处理消息失败：${String(err?.message ?? err)}`)); });
      ws.on('close', () => {
        this._sockets.delete(ws);
        if (this._sockets.size === 0) {
          ctx.emit({ type: 'metric', payload: { id: 'qq.state', label: 'QQ 直连', value: '断开', level: 'off' } });
        }
      });
      ws.on('error', () => { /* close 会来 */ });
    });

    wss.on('error', (err) => ctx.log('warn', `QQ 服务端口 ${cfg.port} 起不来：${String(err?.message ?? err)}`));
    ctx.log('info', `QQ 适配器监听 127.0.0.1:${cfg.port}（白名单用户 ${cfg.allowUsers.length} / 群 ${cfg.allowGroups.length}）`);
  },

  // 主动消息用：往某个会话发一句话（需要至少有一个反连客户端）
  sendText(session, text) {
    if (!this._sockets?.size) return { ok: false, error: 'QQ 没连上' };
    const m = /^qq:(private|group):(.+)$/.exec(String(session ?? ''));
    if (!m) return { ok: false, error: '会话格式不对' };
    const [, kind, id] = m;
    const ws = [...this._sockets][0];
    const body = cleanOutgoing(text).slice(0, this._cfg.maxReplyChars ?? 400) || '';
    if (!body) return { ok: false, error: '清洗后没有内容' };
    const action = kind === 'group'
      ? { action: 'send_group_msg', params: { group_id: Number(id), message: [{ type: 'text', data: { text: body } }] }, echo: 'p' + Date.now() }
      : { action: 'send_private_msg', params: { user_id: Number(id), message: [{ type: 'text', data: { text: body } }] }, echo: 'p' + Date.now() };
    try { ws.send(JSON.stringify(action)); return { ok: true }; }
    catch (err) { return { ok: false, error: String(err?.message ?? err) }; }
  },

  // 2026-11-25：发一条语音消息（OneBot v11 record 段）。
  // file 传本地绝对路径 —— NapCat 自己会转 silk 上传，我们不做编码。
  // 收件人白名单由中枢调用方校验（跟 sendToQQ 同一套），这里只管按已校验的 session 发。
  sendVoice(session, absPath) {
    if (!this._sockets?.size) return { ok: false, error: 'QQ 没连上' };
    const m = /^qq:(private|group):(.+)$/.exec(String(session ?? ''));
    if (!m) return { ok: false, error: '会话格式不对' };
    const file = String(absPath ?? '').trim();
    if (!file) return { ok: false, error: '没有音频文件' };
    const [, kind, id] = m;
    // file:/// URI（Windows 盘符路径要带前导 /）；NapCat 接受 file URI / 本地路径 / base64
    const uri = /^[a-zA-Z]:[\\/]/.test(file) ? `file:///${file.replace(/\\/g, '/')}` : file;
    const action = kind === 'group'
      ? { action: 'send_group_msg', params: { group_id: Number(id), message: [{ type: 'record', data: { file: uri } }] }, echo: 'v' + Date.now() }
      : { action: 'send_private_msg', params: { user_id: Number(id), message: [{ type: 'record', data: { file: uri } }] }, echo: 'v' + Date.now() };
    const ws = [...this._sockets][0];
    try { ws.send(JSON.stringify(action)); return { ok: true, sent: uri }; }
    catch (err) { return { ok: false, error: String(err?.message ?? err) }; }
  },

  // 契约要求有 onAction；它没有可执行动作
  async onAction() {
    throw new Error('qq 适配器没有可执行动作');
  },

  async stop() {
    for (const ws of this._sockets) { try { ws.close(); } catch { /* 忽略 */ } }
    this._sockets.clear();
    if (this._wss) { await new Promise((r) => this._wss.close(() => r())); this._wss = null; }
    this._ctx = null;
  },

  get config() { return this._cfg; },

  // 2026-11-23：中枢的「QQ 链路」那格要显示「现在接入了什么」——反向 WS 的真实连接数
  connected() { return this._sockets?.size ?? 0; },

  // 把消息里的图片下载到本地，返回路径列表
  async _saveImages(message) {
    const urls = [];
    if (Array.isArray(message)) {
      for (const seg of message) {
        if (seg?.type !== 'image') continue;
        const u = seg?.data?.url || seg?.data?.file;
        if (u && /^https?:\/\//.test(u)) urls.push(u);
      }
    }
    if (!urls.length) return [];
    const dir = path.join(this._ctx?.dataDir ?? 'data', 'images');
    await mkdir(dir, { recursive: true });
    const out = [];
    for (const u of urls.slice(0, 3)) {
      try {
        const res = await fetch(u, { signal: AbortSignal.timeout(15000) });
        if (!res.ok) { await drain(res); continue; }
        const buf = Buffer.from(await res.arrayBuffer());
        const file = path.join(dir, `qq-${Date.now()}-${randomUUID().slice(0, 6)}.png`);
        await writeFile(file, buf);
        out.push(file);
      } catch { /* 单张失败不影响文字 */ }
    }
    return out;
  },

  _allowedUser(id) { return this._cfg.allowUsers.map(String).includes(String(id)); },
  _allowedGroup(id) { return this._cfg.allowGroups.map(String).includes(String(id)); },

  // 2026-12-03：加群白名单的运行时入口（确认后调用）。只增不删，重复加返回 false。
  allowGroup(rawId) {
    const id = String(rawId ?? '').trim();
    if (!/^\d{5,12}$/.test(id)) return false;
    this._cfg.allowGroups ??= [];
    if (this._cfg.allowGroups.map(String).includes(id)) return false;
    this._cfg.allowGroups.push(id);
    return true;
  },

  // 2026-11-22：被挡下的消息也要留痕 —— 不然「QQ 不回」时查不出是没收到、还是被白名单/@ 挡了。
  // 同一个原因一分钟只记一次，免得群里刷屏把日志冲掉。
  _drop(reason, detail) {
    const now = Date.now();
    this._dropAt ??= new Map();
    if (now - (this._dropAt.get(reason) ?? 0) < 60_000) return;
    this._dropAt.set(reason, now);
    try { this._ctx?.log?.('info', `QQ 这条没处理：${reason}${detail ? `（${detail}）` : ''}`); } catch { /* 日志不拖垮 */ }
  },

  _rateOk(session) {
    // 0 = 不限：不过滤、不记账，直接放行（他明确要求群聊不限制次数）。
    if (!this._cfg.ratePerMinute) return true;
    const now = Date.now();
    const arr = (this._rate.get(session) ?? []).filter((t) => now - t < 60_000);
    if (arr.length >= this._cfg.ratePerMinute) { this._rate.set(session, arr); return false; }
    arr.push(now);
    this._rate.set(session, arr);
    return true;
  },

  async _onEvent(raw, ws) {
    const ctx = this._ctx;
    if (!ctx) return;
    let ev;
    try { ev = JSON.parse(raw.toString()); } catch { return; }

    // 只处理消息事件；心跳/生命周期忽略
    if (ev.post_type !== 'message' || !ev.message_type) return;
    if (ev.message_id && this._seen.has(String(ev.message_id))) return;
    if (ev.message_id) {
      this._seen.add(String(ev.message_id));
      if (this._seen.size > 500) this._seen = new Set([...this._seen].slice(-250));
    }

    const selfId = ev.self_id;
    const isGroup = ev.message_type === 'group';
    const userId = String(ev.sender?.user_id ?? ev.user_id ?? '');
    const groupId = String(ev.group_id ?? '');
    const atMe = isAtMe(ev.message, selfId);

    if (isGroup) {
      if (!this._allowedGroup(groupId)) { this._drop('群不在白名单', `group=${groupId}`); return; }
      if (this._cfg.atOnly && !atMe) {
        // 2026-11-24：真机排查用 —— 把 @ 目标和原始消息结构留一条，限频避免刷屏。
        this._drop('群里没 @ 她', `group=${groupId} self=${selfId} at=${[...atTargets(ev.message)].join(',') || '(无)'} raw=${JSON.stringify(ev.message)?.slice(0, 300)}`);
        return;
      }
    } else if (ev.message_type === 'private') {
      if (!this._allowedUser(userId)) { this._drop('私聊号不在白名单', `user=${userId}`); return; }
    } else {
      this._drop('不是私聊/群消息', `type=${ev.message_type}`);
      return;
    }

    let text = textOf(ev.message).replace(new RegExp(`\\[CQ:at,qq=${selfId}\\]`, 'g'), '').trim();
    // 图片：下载到本地，把路径塞进文字里，大脑可以用 look 工具看
    const images = await this._saveImages(ev.message);
    if (images.length) {
      text = (text ? text + ' ' : '') + images.map((p) => `（图片：${p}）`).join(' ');
    }
    if (!text) return;

    const session = isGroup ? `qq:group:${groupId}` : `qq:private:${userId}`;
    if (!this._rateOk(session)) {
      ctx.log('info', `限流：${session} 一分钟超过 ${this._cfg.ratePerMinute} 条`);
      return;
    }

    this._counts.messages += 1;
    // 群聊认人：把「这句是谁说的」作为治理级信息交给大脑，走 system 通道（不碰 text）。
    // 本人号取白名单 allowUsers，不硬编码；群里除本人外一律标成群友。
    const identity = identityMessage({
      isGroup,
      sender: ev.sender ?? {},
      allowUsers: this._cfg.allowUsers ?? [],
      selfId,
    })[0]?.content ?? '';
    let reply;
    try {
      reply = await ctx.ask(text, { channel: 'qq', session, identity });
    } catch (err) {
      ctx.log('warn', `QQ 回话失败：${String(err?.message ?? err)}`);
      return;
    }
    if (!reply) return;
    const cut = cleanOutgoing(reply).slice(0, this._cfg.maxReplyChars);
    if (!cut) { ctx.log('warn', '清完没剩下字，这条不发'); return; }

    const action = isGroup
      ? { action: 'send_group_msg', params: { group_id: Number(groupId), message: [{ type: 'text', data: { text: cut } }] }, echo: `r${Date.now()}` }
      : { action: 'send_private_msg', params: { user_id: Number(userId), message: [{ type: 'text', data: { text: cut } }] }, echo: `r${Date.now()}` };
    // 2026-11-22：连接被换掉（NapCat 重连很勤）时，send 不报错但消息会丢 —— 至少留一句
    if (ws.readyState !== 1) ctx.log('warn', `QQ 回发时连接不是打开状态（${ws.readyState}），这条可能丢`);
    try { ws.send(JSON.stringify(action)); this._counts.replies += 1; } catch (err) { ctx.log('warn', `回发失败：${String(err?.message ?? err)}`); }

    ctx.emit({ type: 'metric', payload: { id: 'qq.today', label: 'QQ 消息', value: this._counts.messages, unit: '条', level: 'ok' } });
  },
};
