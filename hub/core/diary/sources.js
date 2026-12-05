// 日记的材料来源（2026-11-21）
//
// 一个灵溪、几副身体：桌面聊的、QQ 上聊的、DSH 会话里说的、以及当天记下的事。
// 结算日记时都该算进她这一天 —— 但**只取事实**，不替她编，也不把群聊里别人的话算成她的。
//
// 各来源都只读、失败返回空数组：
//   desktop / qq   data/brain/chat.jsonl（channel 字段区分）
//   dsh            ~/.dsh/sessions/*/<session>/session.v4.jsonl.zstd（多帧拼接的 zstd）
//   memory         data/brain/memory.jsonl 当天记下的 + DSH 长期记忆里当天那段

import { readFile, readdir, stat } from 'node:fs/promises';
import { zstdDecompressSync } from 'node:zlib';
import path from 'node:path';

const ZSTD_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);

export function dateKey(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

const clean = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();

// 桌面 / QQ：chat.jsonl 里同一天、同渠道的对话
export async function collectChat({ logPath, logPaths, day, channels = ['desktop'], maxLines = 60, maxChars = 2600 } = {}) {
  const files = Array.isArray(logPaths) ? logPaths : (logPath ? [logPath] : []);
  const want = new Set(channels);
  const out = [];
  for (const file of files) {
    let raw = '';
    try { raw = await readFile(file, 'utf8'); } catch { continue; }
    for (const line of raw.split(/\r?\n/)) {
    const s = line.trim();
    if (!s) continue;
    let row;
    try { row = JSON.parse(s); } catch { continue; }
    if (!row?.ts || !row?.text || !want.has(row.channel)) continue;
    if (row.session && String(row.session).startsWith('qq:group:')) continue;   // 群聊里别人的话不算她的
    const when = new Date(row.ts);
    if (Number.isNaN(when.getTime()) || dateKey(when) !== day) continue;
    out.push(`${row.role === 'user' ? '他' : '我'}：${clean(row.text).slice(0, 180)}`);
    }
  }
  return capLines(out, maxLines, maxChars);
}

// DSH 会话：session.v4.jsonl.zstd 是「多段 zstd 首尾相接」，得按魔数切帧再逐帧解
export function decodeSessionFrames(buf) {
  const idx = [];
  let i = 0;
  for (;;) {
    const k = buf.indexOf(ZSTD_MAGIC, i);
    if (k < 0) break;
    idx.push(k);
    i = k + 4;
  }
  if (!idx.length) return [];
  const out = [];
  for (let n = 0; n < idx.length; n++) {
    const start = idx[n];
    const end = n + 1 < idx.length ? idx[n + 1] : buf.length;
    try { out.push(zstdDecompressSync(buf.subarray(start, end)).toString('utf8')); } catch { /* 坏帧跳过 */ }
  }
  return out;
}

function textOfMessage(msg) {
  const parts = Array.isArray(msg?.content) ? msg.content : [];
  const texts = [];
  for (const p of parts) {
    if (!p) continue;
    if (p.type === 'text' && p.text) texts.push(p.text);
  }
  return clean(texts.join(' '));
}

export async function collectDsh({ sessionsRoot, day, maxLines = 60, maxChars = 2600 } = {}) {
  let slugs = [];
  try { slugs = await readdir(sessionsRoot); } catch { return []; }
  const lines = [];
  for (const slug of slugs) {
    const dir = path.join(sessionsRoot, slug);
    let entries = [];
    try { if (!(await stat(dir)).isDirectory()) continue; entries = await readdir(dir); } catch { continue; }
    for (const sess of entries) {
      const file = path.join(dir, sess, 'session.v4.jsonl.zstd');
      let buf;
      try { buf = await readFile(file); } catch { continue; }
      for (const chunk of decodeSessionFrames(buf)) {
        for (const l of chunk.split('\n')) {
          const s = l.trim();
          if (!s) continue;
          let e;
          try { e = JSON.parse(s); } catch { continue; }
          if (e.type !== 'user/message' && e.type !== 'assistant/message') continue;
          if (!e.time || dateKey(new Date(e.time)) !== day) continue;
          const t = textOfMessage(e.data?.message ?? e.data);
          if (!t) continue;
          lines.push(`${e.type === 'user/message' ? '他' : '我'}：${t.slice(0, 180)}`);
        }
      }
    }
  }
  return capLines(lines, maxLines, maxChars);
}

// 当天记下的事：中枢记忆 + DSH 长期记忆里那一行
export async function collectMemory({ memoryPath, dshMemoryPath, day, maxLines = 30 } = {}) {
  const out = [];
  try {
    const raw = await readFile(memoryPath, 'utf8');
    for (const line of raw.split(/\r?\n/)) {
      const s = line.trim();
      if (!s) continue;
      let row;
      try { row = JSON.parse(s); } catch { continue; }
      const when = Number(row.createdAt ?? 0);
      if (!when || dateKey(new Date(when)) !== day) continue;
      const text = clean(row.text);
      if (text) out.push(`记下：${text.slice(0, 160)}`);
    }
  } catch { /* 没有就算了 */ }
  try {
    const raw = await readFile(dshMemoryPath, 'utf8');
    const re = new RegExp(`\\*\\*${day}`);
    for (const line of raw.split(/\r?\n/)) {
      if (re.test(line)) out.push(`记下：${clean(line).slice(0, 160)}`);
    }
  } catch { /* 同上 */ }
  return out.slice(-maxLines);
}

function capLines(lines, maxLines, maxChars) {
  let out = lines.slice(-maxLines);
  let text = out.join('\n');
  while (text.length > maxChars && out.length > 3) {
    out = out.slice(1);
    text = out.join('\n');
  }
  return out;
}
