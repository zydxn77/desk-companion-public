// 宿主长期记忆的只读摘要 —— 让桌面这边也知道「~/.dsh/memory/长期记忆.md」记了什么。
//
// 边界（2026-11-20 定）：
//   · 只读：不写回、不改源文件、不进她的记忆库（memory.jsonl 一条都不加）；
//   · 只摘几节：称呼与关系 / 信用卡还款 / 备忘 —— 别的都是给宿主看的运行笔记，塞进人格上下文只会稀释；
//   · 按 mtime 缓存：文件没变就不重解析，每轮对话最多一次 stat；
//   · 读不到 / 格式变了 → 返回空串，绝不抛（记忆读不到不该拖垮对话）。
//
// 为什么不用 jsonl 同步：那是「把宿主的散文拆成条目」，会造出第二份真相，还得解决谁覆盖谁。
// 这里只做「念一段」，和 diary 同一种做法。

import { readFileSync, statSync } from 'node:fs';

export const WANTED_SECTIONS = ['称呼与关系', '信用卡还款', '备忘'];

/** 从整份 Markdown 里抽出想要的几节：返回 [{ title, body: string[] }] */
export function extractSections(text, wanted = WANTED_SECTIONS) {
  const lines = String(text ?? '').split(/\r?\n/);
  const out = [];
  let cur = null;
  for (const line of lines) {
    const m = /^##\s+(.+?)\s*$/.exec(line);
    if (m) {
      const hit = wanted.find((w) => m[1].startsWith(w));
      cur = hit ? { title: hit, body: [] } : null;
      if (cur) out.push(cur);
      continue;
    }
    if (cur) cur.body.push(line);
  }
  return out.filter((s) => s.body.some((l) => l.trim()));
}

/** 全文里最近几条带日期的段落（`**2026-11-19：...**` 这种），不管它挂在哪一节。
 *  历史上有些记录是直接追加在文件末尾的，不按节走 —— 只按节取会漏掉最新的。 */
export function extractRecentDated(text, limit = 4) {
  const lines = String(text ?? '').split(/\r?\n/);
  const hits = [];
  for (const line of lines) {
    if (/^\s*\*\*20\d{2}-\d{2}-\d{2}/.test(line)) hits.push(line.trim());
  }
  return hits.slice(-limit);
}

/** 拼成一小块上下文；每节限量、每行截断，备忘取最近几条 */
export function composeBlock(sections, maxChars = 900, recent = []) {
  const LIMITS = { '称呼与关系': 2, '信用卡还款': 3, '备忘': 2 };
  const parts = [];
  for (const s of sections) {
    let body = s.body
      .map((l) => l.replace(/\s+$/, '').trim())
      .filter((l) => l && !l.startsWith('>'));      // 丢掉「格式说明」这类给宿主看的行
    if (!body.length) continue;
    const lim = LIMITS[s.title] ?? 4;
    // 备忘是往后追加的：取最后几条；其余取前几条
    body = s.title === '备忘' ? body.slice(-lim) : body.slice(0, lim);
    body = body.map((l) => (l.length > 90 ? l.slice(0, 89) + '…' : l));
    parts.push(`· ${s.title}`);
    parts.push(...body);
  }
  if (recent.length) {
    parts.push('· 最近记的');
    parts.push(...recent.map((l) => (l.length > 90 ? l.slice(0, 89) + '…' : l)));
  }
  if (!parts.length) return '';
  let out = '【宿主那边记着的】\n' + parts.join('\n');
  if (out.length > maxChars) {
    const cut = out.slice(0, maxChars);
    const at = cut.lastIndexOf('\n');
    out = (at > 0 ? cut.slice(0, at) : cut) + '\n…（记忆太长，按预算省了）';
  }
  return out;
}

const cache = new Map();   // file -> { mtimeMs, text }

/** 只读摘要。file 为空 / 读不到 → 返回 '' */
export function hostMemoryBlock({ file, maxChars = 900 } = {}) {
  if (!file) return '';
  try {
    const st = statSync(file);
    const hit = cache.get(file);
    if (hit && hit.mtimeMs === st.mtimeMs) return hit.text;
    const raw = readFileSync(file, 'utf8');
    const text = composeBlock(extractSections(raw), maxChars, extractRecentDated(raw));
    cache.set(file, { mtimeMs: st.mtimeMs, text });
    return text;
  } catch {
    return '';
  }
}
