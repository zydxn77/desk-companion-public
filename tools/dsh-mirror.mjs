#!/usr/bin/env node
/**
 * DSH → 灵溪账本 记账镜像（只读 DSH 会话，不改 DSH 任何配置）
 *
 * 为什么是「镜像」而不是「换脑」：
 *   DSH 是带完整工具链的 Agent（账号登录制，token 白名单禁止发到本地）。
 *   把它的模型端点改到 8791 会让工具调用全废。所以它继续用 DeepSeek，
 *   这里只把它的对话增量抄进灵溪的 chat.jsonl，让它跟 QQ 一样进同一本账、
 *   参与反思/日结/记忆归一化。
 *
 * 用法：
 *   node tools/dsh-mirror.mjs                 # 增量同步一次（只收新消息）
 *   node tools/dsh-mirror.mjs --backfill=3    # 首次：补最近 3 天的历史会话
 *   node tools/dsh-mirror.mjs --watch         # 常驻，每 30 秒扫一次
 *   node tools/dsh-mirror.mjs --dry-run       # 只统计，不写
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import zlib from 'node:zlib';
import { spawnSync } from 'node:child_process';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname).replace(/^\/([A-Za-z]:)/, '$1'), '..');
const DSHS = path.join(os.homedir(), '.dsh', 'sessions');
// 写独立账本，不塞进 chat.jsonl —— 后者被 _loadHistory 只取最后 200 行，
// DSH 全量历史会把桌面/QQ 的上下文挤出去。独立文件由 brain 适配器按限额并入。
const LEDGER = path.join(ROOT, 'data', 'brain', 'chat-dsh.jsonl');
const STATE = path.join(ROOT, 'data', 'brain', 'dsh-mirror-state.json');
const ZSTD_MAGIC = 0xFD2FB528;

// zstd 解压需要 Node 24；系统 node 是 22 时自动用 DSH 自带的 Node 24 重跑。
const NODE24_CANDIDATES = [
  path.join(os.homedir(), '.dsh', 'dsh-runtimes', 'dsh-primary-runtime', 'dependencies', 'node', 'bin', 'node.exe'),
  'C:/Users/<用户名>/AppData/Local/Programs/DeepSeek Harness/resources/runtime/primary-runtime/dependencies/node/bin/node.exe',
];
if (!zlib.zstdDecompressSync && process.platform === 'win32') {
  const node24 = NODE24_CANDIDATES.find((p) => fs.existsSync(p));
  if (!node24) {
    console.error('需要 Node 24（内置 zstd），且没找到 DSH 自带的 node.exe');
    process.exit(2);
  }
  const args = [new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'), ...process.argv.slice(2)];
  const r = spawnSync(node24, args, { stdio: 'inherit' });
  process.exit(r.status ?? 1);
}

const argv = process.argv.slice(2);
const watch = argv.includes('--watch');
const dry = argv.includes('--dry-run');
const backfillArg = argv.find((a) => a.startsWith('--backfill='));
const backfillDays = backfillArg ? Number(backfillArg.split('=')[1]) || 0 : 0;

function walk(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else if (e.name === 'session.v4.jsonl.zstd') out.push(p);
  }
  return out;
}

/** 扫描拼接的 zstd frame，只取结构完整的帧（正在写的尾帧跳过，下次补）。 */
function framesOf(buf) {
  const frames = [];
  let off = 0;
  while (off < buf.length) {
    const start = off;
    if (buf.length - off < 4) break;
    if (buf.readUInt32LE(off) !== ZSTD_MAGIC) break;
    off += 4;
    if (off === buf.length) break;
    const d = buf.readUInt8(off); off += 1;
    if ((d & 0x18) !== 0) break;
    const csf = d >>> 6, ss = (d & 0x20) !== 0, ck = (d & 0x04) !== 0, dict = d & 3;
    const db = dict === 3 ? 4 : dict;
    const csb = csf === 0 ? (ss ? 1 : 0) : (1 << csf);
    off += (ss ? 0 : 1) + db + csb;
    let ok = true;
    for (;;) {
      if (buf.length - off < 3) { ok = false; break; }
      const bh = buf.readUIntLE(off, 3); off += 3;
      const last = (bh & 1) !== 0, bt = (bh >>> 1) & 3, bs = bh >>> 3;
      const pb = bt === 1 ? 1 : bs;
      if (buf.length - off < pb) { ok = false; break; }
      off += pb;
      if (last) break;
    }
    if (!ok) break;
    if (ck) { if (buf.length - off < 4) { ok = false; break; } off += 4; }
    if (!ok) break;
    frames.push([start, off]);
  }
  return frames;
}

function readSession(file) {
  const buf = fs.readFileSync(file);
  let text = '';
  for (const [s, e] of framesOf(buf)) {
    try { text += zlib.zstdDecompressSync(buf.subarray(s, e)).toString('utf8'); }
    catch { /* 单帧坏了不拖垮整个会话 */ }
  }
  const lines = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line) continue;
    try { lines.push(JSON.parse(line)); } catch { /* 忽略半行 */ }
  }
  return lines;
}

/** 真人消息：source.kind === 'user'；其余 approval/instructions/context/time 全是注入。 */
function userText(ev) {
  if (ev?.type !== 'user/message' || ev?.data?.source?.kind !== 'user') return '';
  return (ev.data.content ?? [])
    .filter((c) => c?.type === 'text' && typeof c.text === 'string')
    .map((c) => c.text)
    .join('\n')
    .trim();
}

/** 回复正文：只取 text 块，reasoning/tool-call 不进账本。 */
function assistantText(ev) {
  if (ev?.type !== 'assistant/message' || ev?.data?.message?.role !== 'assistant') return '';
  return (ev.data.message.content ?? [])
    .filter((c) => c?.type === 'text' && typeof c.text === 'string')
    .map((c) => c.text)
    .join('\n')
    .trim();
}

function loadState() {
  try { return JSON.parse(fs.readFileSync(STATE, 'utf8')); }
  catch { return { version: 1, sessions: {} }; }
}
function saveState(s) {
  fs.mkdirSync(path.dirname(STATE), { recursive: true });
  const tmp = STATE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(s, null, 2), 'utf8');
  fs.renameSync(tmp, STATE);
}

function iso(ms) {
  const d = new Date(ms);
  return Number.isNaN(d.getTime()) ? new Date().toISOString() : d.toISOString();
}

function syncOnce() {
  const files = walk(DSHS).filter((f) => {
    if (!backfillDays) return true;
    return fs.statSync(f).mtimeMs >= Date.now() - backfillDays * 86400000;
  });
  const state = loadState();
  const newRows = [];
  let scanned = 0, events = 0;

  for (const f of files) {
    scanned++;
    let lines;
    try { lines = readSession(f); } catch (e) { console.warn('跳过', path.basename(path.dirname(f)), String(e.message).slice(0, 80)); continue; }
    const header = lines.find((l) => l?.type === 'session');
    if (!header?.id) continue;
    const short = String(header.id).replace(/^session-/, '').slice(0, 8);
    const session = `dsh:${short}`;
    const seen = new Set(state.sessions[session]?.seen ?? []);

    // 一个 turn 里 assistant 会发十几条纯 tool-call 消息；正文 text 只在最后一两条。
    // 按 seq 切 turn（turn/start 开新轮），每轮只收「最后一个有正文的 assistant」，
    // 这样账本里是一问一答，不会把十几条中间步骤塞进去污染反思。
    const picked = new Map(); // seq -> {ev, text}
    let lastTurn = -1;
    for (const ev of lines) {
      events++;
      if (typeof ev?.seq !== 'number') continue;
      // turn/start 记轮次号，不清 user —— 真人消息在它之后才到（seq 11 → 17）。
      if (ev.type === 'turn/start') { lastTurn = ev.seq; continue; }
      if (seen.has(ev.seq)) continue;
      if (ev.type === 'user/message') {
        const text = userText(ev);
        if (text) picked.set(ev.seq, { ev, text, role: 'user' });
      } else if (ev.type === 'assistant/message') {
        const text = assistantText(ev);
        if (text) picked.set(ev.seq, { ev, text, role: 'assistant', turn: lastTurn });
      }
    }
    // 同一轮里有多条正文时只留最后一条 —— 中间那些「我先看看」「补好了」也是正文，
    // 但属于过程步骤；只留收尾那条，账本才是一问一答，不污染反思。
    const lastByTurn = new Map();
    for (const [seq, p] of picked) {
      if (p.role === 'assistant' && p.turn >= 0) lastByTurn.set(p.turn, seq);
    }
    const keep = new Set();
    for (const [seq, p] of picked) {
      if (p.role === 'user') { keep.add(seq); continue; }
      if (p.turn >= 0 && lastByTurn.get(p.turn) === seq) keep.add(seq);
      else if (p.turn < 0) keep.add(seq); // 没有 turn 标记的会话（老格式）全留
    }
    for (const seq of keep) {
      const { ev, text, role } = picked.get(seq);
      seen.add(ev.seq);
      newRows.push({ ts: iso(ev.time), role, text, channel: 'dsh', session, _seq: ev.seq, _file: header.id });
    }
    if (seen.size) {
      state.sessions[session] = { seen: [...seen], file: header.id, updatedAt: new Date().toISOString() };
    }
  }

  newRows.sort((a, b) => Date.parse(a.ts) - Date.parse(b.ts) || a._seq - b._seq);
  const clean = newRows.map(({ _seq, _file, ...r }) => r);

  console.log(`扫描 ${scanned} 个会话 / ${events} 条事件 → 新增 ${clean.length} 条`);
  if (dry) {
    for (const r of clean.slice(-6)) console.log('  ', r.ts, r.role, r.session, JSON.stringify(r.text.slice(0, 70)));
    return clean.length;
  }
  if (clean.length) {
    fs.mkdirSync(path.dirname(LEDGER), { recursive: true });
    const fd = fs.openSync(LEDGER, 'a');
    try {
      for (const r of clean) fs.writeSync(fd, JSON.stringify(r) + '\n');
    } finally { fs.closeSync(fd); }
    saveState(state);
  }
  for (const r of clean.slice(-4)) console.log('  +', r.ts, r.role, r.session, JSON.stringify(r.text.slice(0, 70)));
  return clean.length;
}

if (watch) {
  console.log('DSH 记账镜像常驻：每 30 秒扫一次。Ctrl+C 停。');
  syncOnce();
  const t = setInterval(() => { try { syncOnce(); } catch (e) { console.warn('扫描失败', String(e.message).slice(0, 120)); } }, 30000);
  process.on('SIGINT', () => { clearInterval(t); process.exit(0); });
} else {
  try { syncOnce(); }
  catch (e) { console.error(String(e.stack || e)); process.exit(1); }
}
