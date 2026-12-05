// 微信 iLink 的本地状态：凭据、游标、每个 peer 的 context_token、去重集合。
//
// 边界：
//   * 凭据只写本地文件，默认 data/wechat/credentials.json；绝不进事件、不进 health；
//   * Windows 上 chmod 0600 作用有限（文件 ACL 才是真的），但仍尽力设一次；
//   * JSON 原子写（临时文件 + rename），避免中途断电写坏 token。

import { readFile, writeFile, rename, chmod, mkdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { SEEN_MESSAGE_LIMIT } from './ilink.js';

const CONTEXT_TOKEN_LIMIT = 64;   // 缺陷 4：context_token 按 peer 存，别让陌生人无限撑大凭据文件
const PEER_SAVE_THROTTLE_MS = 60_000;  // 缺陷 4：同一 ID 一分钟最多落盘一次写

const EMPTY = Object.freeze({
  accountId: '',
  token: '',
  userId: '',
  baseUrl: '',
  cursor: '',
  contextTokens: {},
  seen: [],
  // 白名单外来找她的人：只记 ID 和时刻，不记正文。用来让运维把 ID 填进 allowUsers
  peers: [],
  pauseUntil: 0,
  boundAt: 0,
});

export function normalizeState(raw) {
  const s = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const ctx = s.contextTokens && typeof s.contextTokens === 'object' && !Array.isArray(s.contextTokens)
    ? s.contextTokens : {};
  const contextTokens = {};
  // 缺陷 4：读回时也裁剪到上限，历史大文件不会一直带着一堆僵尸 peer。
  for (const [k, v] of Object.entries(ctx).slice(-CONTEXT_TOKEN_LIMIT)) {
    if (typeof v === 'string' && v) contextTokens[k] = v;
  }
  return {
    accountId: String(s.accountId ?? ''),
    token: String(s.token ?? ''),
    userId: String(s.userId ?? ''),
    baseUrl: String(s.baseUrl ?? ''),
    cursor: String(s.cursor ?? ''),
    contextTokens,
    seen: Array.isArray(s.seen) ? s.seen.filter((x) => typeof x === 'string').slice(-SEEN_MESSAGE_LIMIT) : [],
    peers: Array.isArray(s.peers) ? s.peers.filter((p) => p && typeof p.id === 'string' && p.id).slice(-20) : [],
    pauseUntil: Number(s.pauseUntil) || 0,
    boundAt: Number(s.boundAt) || 0,
  };
}

export class WechatStore {
  constructor(file) {
    if (!file || typeof file !== 'string') throw new Error('缺少凭据文件路径');
    this.file = file;
    this.state = { ...EMPTY };
    this.mtimeMs = 0;   // 缺陷 7：乐观锁，写前确认文件没被外部（CLI 解绑/重登）改过
  }

  async load() {
    try {
      const text = await readFile(this.file, 'utf8');
      this.state = normalizeState(JSON.parse(text));
      try { this.mtimeMs = (await stat(this.file)).mtimeMs; } catch { this.mtimeMs = 0; }
    } catch (err) {
      if (err?.code !== 'ENOENT') throw err;
      this.state = { ...EMPTY, contextTokens: {}, seen: [], peers: [] };
      this.mtimeMs = 0;
    }
    return this.state;
  }

  async save() {
    // 缺陷 7：若文件在我们 load 之后被别的进程改过（--unbind / 重新扫码），
    // 拒绝把旧内存 state 整份写回，否则新 token 会被旧 token 覆盖。
    if (this.mtimeMs) {
      let cur = 0;
      try { cur = (await stat(this.file)).mtimeMs; } catch { /* 文件没了，按外部改动处理 */ }
      if (!cur || cur !== this.mtimeMs) {
        const err = new Error('微信凭据文件已被外部修改，本实例状态已过期，请重启中枢后再操作');
        err.code = 'WECHAT_STORE_STALE';
        throw err;
      }
    }
    await mkdir(path.dirname(this.file), { recursive: true });
    const tmp = `${this.file}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
    // JSON.stringify 固定顺序：凭据字段不参与事件，只落这个文件
    await writeFile(tmp, JSON.stringify(this.state, null, 2), { encoding: 'utf8', mode: 0o600 });
    try { await chmod(tmp, 0o600); } catch { /* Windows 上忽略 */ }
    await rename(tmp, this.file);
    // 刷新乐观锁标记：之后本实例再 save 时，文件仍然「是自己写的」
    try { this.mtimeMs = (await stat(this.file)).mtimeMs; } catch { this.mtimeMs = 0; }
    return this.file;
  }

  hasCredentials() {
    return Boolean(this.state.token && this.state.accountId && this.state.userId);
  }

  credentials() {
    if (!this.hasCredentials()) return null;
    return {
      token: this.state.token,
      accountId: this.state.accountId,
      userId: this.state.userId,
      baseUrl: this.state.baseUrl,
    };
  }

  async bind(credentials, { now = Date.now() } = {}) {
    this.state = {
      ...this.state,
      accountId: String(credentials?.accountId ?? '').trim(),
      token: String(credentials?.token ?? '').trim(),
      userId: String(credentials?.userId ?? '').trim(),
      baseUrl: String(credentials?.baseUrl ?? '').trim(),
      cursor: '',
      contextTokens: {},
      peers: [],
      pauseUntil: 0,
      boundAt: Number(now) || Date.now(),
    };
    if (!this.hasCredentials()) throw new Error('凭据不完整');
    await this.save();
    return this.credentials();
  }

  async unbind() {
    this.state = { ...EMPTY, contextTokens: {}, seen: [], peers: [] };
    await this.save();
  }

  // 记录找过她的来源 ID（仅 ID + 时刻，不落正文），供 --status 显示给用户填白名单。
  // 缺陷 4：同一 ID 一分钟内只落盘一次，陌生人不反复重写含 token 的凭据文件。
  async rememberPeer(peer, { now = Date.now() } = {}) {
    const p = String(peer ?? '').trim();
    if (!p) return false;
    const prev = this.state.peers.find((x) => x.id === p);
    if (prev && Number(prev.at) && now - Number(prev.at) < PEER_SAVE_THROTTLE_MS) return false;
    const rest = this.state.peers.filter((x) => x.id !== p);
    this.state.peers = [...rest, { id: p, at: now }].slice(-20);
    await this.save();
    return true;
  }

  seenSet() {
    return new Set(this.state.seen);
  }

  async markSeen(key) {
    const k = String(key ?? '');
    if (!k || this.state.seen.includes(k)) return false;
    this.state.seen.push(k);
    if (this.state.seen.length > SEEN_MESSAGE_LIMIT) {
      this.state.seen = this.state.seen.slice(-SEEN_MESSAGE_LIMIT);
    }
    await this.save();
    return true;
  }

  contextToken(peer) {
    return this.state.contextTokens[String(peer ?? '')] ?? '';
  }

  async rememberContext(peer, token) {
    const p = String(peer ?? '');
    const t = String(token ?? '');
    if (!p || !t || this.state.contextTokens[p] === t) return;
    // 新 peer 且已达上限：挤掉最早写入的一个（对象键保持插入顺序）
    const keys = Object.keys(this.state.contextTokens);
    if (!this.state.contextTokens[p] && keys.length >= CONTEXT_TOKEN_LIMIT) {
      delete this.state.contextTokens[keys[0]];
    }
    this.state.contextTokens[p] = t;
    await this.save();
  }

  async setCursor(cursor) {
    const c = String(cursor ?? '');
    if (!c || this.state.cursor === c) return;
    this.state.cursor = c;
    await this.save();
  }

  async setPauseUntil(ts) {
    this.state.pauseUntil = Number(ts) || 0;
    await this.save();
  }

  pauseRemaining(now = Date.now()) {
    return Math.max(0, this.state.pauseUntil - now);
  }
}
