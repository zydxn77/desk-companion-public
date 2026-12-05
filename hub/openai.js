// OpenAI 兼容接口 —— 让 AstrBot（或任何 OpenAI 客户端）把「她」当成一个模型。
//
// 为什么这么做（§13.23）：QQ 消息的脏活（@、图片、语音、长消息、掉线）交给 AstrBot，
// 但「她是谁、记得什么」只在我们这儿 —— 于是桌面聊天和 QQ 共用同一个 brain 和同一份记忆。
//
// 端点：
//   POST /v1/chat/completions   兼容 OpenAI（支持 stream:false / true）
//   GET  /v1/models             只列一个 "lingxi"
// 认证：Authorization: Bearer <token>（默认就是 hub 的 token）

import http from 'node:http';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { makeGroupPolicy } from './qq-group-policy.js';

function sendJson(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(body) });
  res.end(body);
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', (c) => { raw += c; if (raw.length > 1_000_000) { reject(new Error('body too large')); req.destroy(); } });
    req.on('end', () => { try { resolve(raw ? JSON.parse(raw) : {}); } catch (err) { reject(err); } });
    req.on('error', reject);
  });
}

function textOf(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map((p) => (typeof p === 'string' ? p : p?.text ?? '')).join('');
  return '';
}

// AstrBot 把 QQ 图片转成 OpenAI 多模态 content 块（data:image/...;base64）。
// 中枢的图片入口是 meta.images（文件路径或 data URL），这里原样转过去；
// 只收 data URL / 公网 http(s)，别把奇怪的协议塞进模型请求。
export function imagesOf(content) {
  if (!Array.isArray(content)) return [];
  return content
    .map((p) => (p?.type === 'image_url' ? p?.image_url?.url : null))
    .filter((u) => typeof u === 'string' && (/^data:image\//i.test(u) || /^https?:\/\//i.test(u)))
    .slice(0, 3);
}

// 通用通道的会话键：只放行会话 id 常用的安全字符，避免奇怪 header 钻进存储/文件名。
function safeSession(raw, fallback) {
  const s = String(raw ?? '').trim();
  return /^[A-Za-z0-9_:\-]{1,120}$/.test(s) ? s : fallback;
}

// 从 AstrBot 发来的提示词里判「这是谁的会话」。
//
// 2026-11-12 实测：AstrBot（astrbot_plugin_group_chat_plus 拼的 prompt）里**没有**
// `<system_reminder>`，也没有群号；能看到的线索只有
//   [系统信息-当前对话对象] 安那(早点睡（ID:12345678901）
//   [At:12345678902|你]
// 所以按「强证据 → 弱证据」分层判。
//
// ⚠️ 2026-11-15 审核改口：**「只有用户 ID」不再足以判成私聊**。
// 群消息（没人 @ 她的时候）在 AstrBot 里长得和私聊**一模一样**——同样只有「当前对话对象 + 用户 ID」，
// 没有群号、没有 @。按旧逻辑群消息会被判成 `qq:private:<id>`，于是「群聊不排危险确认」这条不变式失效，
// 而且确认键 `qq:private:<id>` 对「他在群里发起的」和「他在私聊里发起的」是同一个。
// 现在只认**明确的私聊标记**；判不出来就给 `qq:unjudged`（不排危险确认）。
// 代价如实说：QQ 私聊的危险动作在 AstrBot 给结构化身份之前都确认不了 —— 宁可少做，不可错放。
export function judgeQqSession(raw, { trustPromptIdentity = false } = {}) {
  const text = String(raw ?? '');
  const reminder = (/<system_reminder>([\s\S]*?)<\/system_reminder>/i.exec(text)?.[1] ?? '');
  const groupId = (
    /群(?:聊|号|组)?\s*[:：]\s*([0-9]{5,12})/.exec(reminder)?.[1]
    ?? /群聊\s*([0-9]{5,12})/.exec(text)?.[1]
    ?? /群(?:聊|号|组)?\s*[:：]\s*([0-9]{5,12})/.exec(text)?.[1]
    ?? ''
  );
  // 有人 @ 她 —— 只会在群里出现（私聊没有 @ 元素）
  const atHint = /\[At[:：][^\]]*\]/.test(text) || /\[CQ:at,qq=/.test(text);
  const userId = (
    /（ID[:：]\s*([0-9]{5,})）/.exec(text)?.[1]
    ?? /\(ID[:：]\s*([0-9]{5,})\)/.exec(text)?.[1]
    // AstrBot 的 reminder 写的是「User ID: 12345678901, Nickname: …」
    ?? /(?:User\s*ID|用户\s*ID|用户|QQ\s*号?|UID|发送者|sender)[^0-9]{0,8}([0-9]{5,})/i.exec(text)?.[1]
    ?? /(?:User\s*ID|用户|QQ|UID|发送者|sender)[^0-9]{0,8}([0-9]{5,})/i.exec(reminder)?.[1]
    ?? ''
  );
  // 明确的私聊标记（这几类词只会出现在私聊语境里）
  const privateHint = /(私聊|私信|单聊|好友消息|好友会话)/.test(text);
  if (groupId) return { session: `qq:group:${groupId}`, why: '群号', reminder: !!reminder };
  if (atHint) return { session: 'qq:group', why: '有 @ 元素（只会在群里）', reminder: !!reminder };
  if (privateHint && userId) return { session: `qq:private:${userId}`, why: '明确的私聊标记', reminder: !!reminder };
  if (trustPromptIdentity && userId) return { session: `qq:private:${userId}`, why: '提示词身份（已开启 trustPromptIdentity）', reminder: !!reminder };
  return { session: 'qq', why: userId ? '只有用户 ID，分不清私聊还是群' : '没线索', reminder: !!reminder };
}

export async function startOpenAI({ port = 8791, token, channels = {}, registry, log, settings, groupPolicy: groupPolicyCfg }) {
  const groupPolicy = makeGroupPolicy(groupPolicyCfg);
  // 通用平台通道：每把 token 对应一个 channel，未来接什么平台都在这里加一行配置。
  // 默认 token（config.openai.token/tokenFile）保持 qq，向后兼容 AstrBot 那套。
  const byToken = new Map();
  for (const [name, raw] of Object.entries(channels || {})) {
    const cfg = typeof raw === 'string' ? { tokenFile: raw } : (raw || {});
    let key = String(cfg.token ?? '').trim();
    if (!key && cfg.tokenFile) {
      try { key = readFileSync(path.resolve(cfg.tokenFile), 'utf8').trim(); } catch { /* 缺文件就跳过 */ }
    }
    if (key) byToken.set(key, { channel: name, config: cfg });
  }
  if (token && !byToken.has(token)) byToken.set(token, { channel: 'qq', config: {} });

  const server = http.createServer(async (req, res) => {
    try {
      if (req.method === 'GET' && req.url.startsWith('/v1/models')) {
        return sendJson(res, 200, {
          object: 'list',
          data: [{ id: 'lingxi', object: 'model', created: 0, owned_by: 'desk-companion' }],
        });
      }
      if (req.method !== 'POST' || !req.url.startsWith('/v1/chat/completions')) {
        return sendJson(res, 404, { error: { message: 'not found' } });
      }
      let channel = 'qq';
      let channelCfg = {};
      if (token || byToken.size) {
        const auth = String(req.headers.authorization ?? '');
        const bearer = auth.startsWith('Bearer ') ? auth.slice(7) : '';
        const hit = byToken.get(bearer);
        if (!hit) return sendJson(res, 401, { error: { message: 'bad api key' } });
        channel = hit.channel;
        channelCfg = hit.config;
      }

      const body = await readJson(req);
      const messages = Array.isArray(body.messages) ? body.messages : [];
      const lastUser = [...messages].reverse().find((m) => m.role === 'user');
      // AstrBot 自己按 QQ 会话维护上下文；把它给的历史（去掉 system、去掉最后那条 user）
      // 传进去，QQ 的私聊/群就不会串到桌面那条历史上。
      const context = messages
        .filter((m) => m && (m.role === 'user' || m.role === 'assistant'))
        .map((m) => ({ role: m.role, content: textOf(m.content) }))
        .filter((m) => m.content.trim());
      const historyOnly = context.slice(0, -1).slice(-12);
      const rawLast = textOf(lastUser?.content);
      const images = imagesOf(lastUser?.content);
      let session;
      let text;
      let askMeta;

      if (channel === 'qq') {
        // AstrBot 把会话信息塞在提示词里；分层判定（见 judgeQqSession）
        const judged = judgeQqSession(rawLast);
        // 判不出会话时 judge 退回 'qq'；有 @ 但没群号时退回 'qq:group' —— 这两个都是**共享桶**：
        // 历史会串、反思会把不同群/不同人压成「他说的」。都改成独立的 unjudged 桶
        // （复核 Phase4-4 #3：'qq:group' 这个桶之前漏了）。
        const rawSession = judged.session;
        session = rawSession === 'qq' ? 'qq:unjudged'
          : (rawSession === 'qq:group' ? 'qq:group:unjudged' : rawSession);
        log?.write?.('info', 'openai', `QQ 会话判定：${session}（${judged.why}${judged.reminder ? '，有 reminder' : ''}）`);
        if (rawSession === 'qq' || rawSession === 'qq:group') {
          // 判不出来才留个短尾巴，方便下次补规则（不外泄整段对话）
          log?.write?.('warn', 'openai', `QQ 会话没判出来，提示词开头：${rawLast.slice(0, 160)}`);
        }

        // 两道群闸口：菜单里的「群对话」总开关 + config.qq.groupPolicy 的按群白名单。
        // 关掉/未放行时连大脑都不叫，返回空串 —— AstrBot 收到空回复什么都不发，报错它会重试。
        const groupShut = settings?.get?.('qqGroupChat') === false;
        const groupDenied = !groupPolicy.allows(session);
        if (session.startsWith('qq:group') && (groupShut || groupDenied)) {
          log?.write?.('info', 'openai', groupShut ? '群对话已关，这条不回'
            : `群策略未放行（mode=${groupPolicy.mode}），这条不回`);
          const eid = `chatcmpl-${Date.now().toString(36)}`;
          const ecreated = Math.floor(Date.now() / 1000);
          if (body.stream) {
            res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache', connection: 'keep-alive' });
            res.write(`data: ${JSON.stringify({ id: eid, object: 'chat.completion.chunk', created: ecreated, model: body.model ?? 'lingxi', choices: [{ index: 0, delta: { role: 'assistant', content: '' }, finish_reason: null }] })}\n\n`);
            res.write(`data: ${JSON.stringify({ id: eid, object: 'chat.completion.chunk', created: ecreated, model: body.model ?? 'lingxi', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`);
            res.write('data: [DONE]\n\n');
            return res.end();
          }
          return sendJson(res, 200, {
            id: eid, object: 'chat.completion', created: ecreated, model: body.model ?? 'lingxi',
            choices: [{ index: 0, message: { role: 'assistant', content: '' }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
          });
        }
        text = rawLast
          .replace(/<system_reminder>[\s\S]*?<\/system_reminder>/gi, ' ')
          // AstrBot 的提示词骨架：这些不是他说的话。不剥掉的话，`isConfirmReply`（要求整句很短）
          // 永远匹配不上，QQ 上的危险动作确认就是个死门（2026-11-15 审核抓到）。
          .replace(/\[系统信息-当前对话对象\][^\n[]*/g, ' ')
          .replace(/\[At[:：][^\]]*\]/g, ' ')
          .replace(/\[CQ:at,qq=\d+\]/g, ' ')
          .replace(/=+\s*以上全部是历史消息\s*/g, ' ')
          .replace(/\s+/g, ' ')
          .trim();
        askMeta = { channel: 'qq', session, messages: historyOnly, images };
      } else {
        // 通用通道（DSH / 以后任何平台）：token 已经证明身份，session 由配置或 header 给。
        // 不把客户端发来的 messages 当历史 —— 让灵溪按 session 自己记，跟桌面/QQ 一份真相。
        const fallback = safeSession(channelCfg.session, `${channel}:default`);
        session = safeSession(req.headers['x-lingxi-session'], fallback);
        log?.write?.('info', 'openai', `通道会话判定：${session}（channel=${channel}）`);
        text = String(rawLast ?? '').trim();
        askMeta = { channel, session, images };
      }
      // 只发图、没有文字（群里 @她 + 一张图）也要让她看见，别在这层挡成 400。
      if (!text && images.length) text = '[图片]';
      if (!text) return sendJson(res, 400, { error: { message: '没有 user 消息' } });

      let answer;
      try {
        answer = await registry.askBrain(text, askMeta);
      } catch (err) {
        log?.write?.('warn', 'openai', `问大脑失败：${String(err?.message ?? err)}`);
        return sendJson(res, 503, { error: { message: String(err?.message ?? err) } });
      }

      const id = `chatcmpl-${Date.now().toString(36)}`;
      const created = Math.floor(Date.now() / 1000);

      if (body.stream) {
        res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache', connection: 'keep-alive' });
        const chunk = (delta, finish = null) => `data: ${JSON.stringify({
          id, object: 'chat.completion.chunk', created, model: body.model ?? 'lingxi',
          choices: [{ index: 0, delta, finish_reason: finish }],
        })}\n\n`;
        res.write(chunk({ role: 'assistant', content: answer }));
        res.write(chunk({}, 'stop'));
        res.write('data: [DONE]\n\n');
        return res.end();
      }

      return sendJson(res, 200, {
        id,
        object: 'chat.completion',
        created,
        model: body.model ?? 'lingxi',
        choices: [{ index: 0, message: { role: 'assistant', content: answer }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
      });
    } catch (err) {
      log?.write?.('warn', 'openai', `请求处理失败：${String(err?.message ?? err)}`);
      try { sendJson(res, 500, { error: { message: String(err?.message ?? err) } }); } catch { /* 已断开 */ }
    }
  });

  // AstrBot（httpx）会复用连接；Node 默认 5 秒就关空闲连接，于是它那边报 ConnectionResetError。
  // 把 keep-alive 拉长，避免这条无意义的日志。
  server.keepAliveTimeout = 65000;
  server.headersTimeout = 66000;

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  });

  const actual = server.address().port;
  log?.write?.('info', 'openai', `OpenAI 兼容接口已监听 127.0.0.1:${actual}`);

  return {
    port: actual,
    // 2026-12-03：确认后把新群加进白名单，运行时立即生效（不用重启中枢）。
    allowGroup: (id) => groupPolicy.add(id),
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}
