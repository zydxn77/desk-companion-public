// 通过 AstrBot 的 OpenAPI 发 QQ 消息（给「主动消息」用）
//
// AstrBot 的 OpenAPI：POST /api/v1/im/messages {umo, message}
//   umo = "<平台id>:<FriendMessage|GroupMessage>:<qq号或群号>"
// 鉴权用后台会话 cookie（登录一次，缓存到期重登）。
// 密码在 private/astrbot-pass.txt，不进配置、不进日志。

import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { drain } from './core/http-drain.js';

export function makeAstrbotSender({ config = {}, log, root }) {
  const cfg = {
    baseUrl: 'http://127.0.0.1:6185',
    username: 'dafeiyu',
    passwordFile: 'private/astrbot-pass.txt',
    botId: '灵溪',
    ...config,
  };
  let cookie = '';
  let cookieAt = 0;

  async function password() {
    try {
      const raw = await readFile(path.join(root, cfg.passwordFile), 'utf8');
      return raw.trim();
    } catch { return ''; }
  }

  async function login() {
    const pw = await password();
    if (!pw) throw new Error('没有 AstrBot 后台密码文件');
    const res = await fetch(`${cfg.baseUrl}/api/v1/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: cfg.username, password: pw }),
    });
    if (!res.ok) {
      await drain(res);
      throw new Error(`AstrBot 登录失败 ${res.status}`);
    }
    await drain(res);   // 只取 header 里的 cookie，body 也要读完
    const list = res.headers.getSetCookie?.() ?? [];
    cookie = list.map((c) => c.split(';')[0]).join('; ');
    cookieAt = Date.now();
    if (!cookie) throw new Error('AstrBot 登录没拿到 cookie');
    log?.write?.('info', 'hub', 'AstrBot OpenAPI 已登录');
  }

  async function ensureCookie() {
    if (!cookie || Date.now() - cookieAt > 6 * 3600 * 1000) await login();
  }

  async function send({ umo, text }) {
    const msg = String(text ?? '').trim();
    if (!msg) return { ok: false, error: '空消息' };
    for (let attempt = 0; attempt < 2; attempt++) {
      await ensureCookie();
      const res = await fetch(`${cfg.baseUrl}/api/v1/im/messages`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie },
        body: JSON.stringify({ umo, message: msg }),
      });
      if (res.status === 401 || res.status === 403) { await drain(res); cookie = ''; continue; }
      if (!res.ok) {
        const detail = await res.text().catch(() => '');
        return { ok: false, error: `HTTP ${res.status} ${detail.slice(0, 120)}` };
      }
      await drain(res);   // 成功也只读状态：body 必须读完
      return { ok: true };
    }
    return { ok: false, error: '鉴权失败' };
  }

  return { send, login, config: cfg };
}
