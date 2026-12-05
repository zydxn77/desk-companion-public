// 她自己的日记 —— X3（2026-11-16，计划外能力，已登记）
//
// 日记是宿主侧插件写的（每天收一次尾），以前只有宿主会话读它；桌面灵溪读不到。
// 这一层让桌面也能「记得自己昨天想对他说什么」，但只做三件事：
//
//   1. **只读「想对他说什么」那一段**，不把整天流水（工作日志、别人说的话）搬进上下文；
//   2. **只给桌面渠道**（channels 可配）—— QQ 群/私聊一律不给：那是不特定的人能看见的地方；
//   3. **不写盘、不进记忆、不落日志原文**。日记是她的私话，读进上下文只是为了让她自己接得上。
//
// 失败一律静默退化（目录不在、文件坏了、没有那一栏）—— 日记不该拖垮对话。

import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';

const SECTION_RE = /^——\s*(.+?)\s*——\s*$/;

function dateKey(d) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

// 取某一节（从标题行到下一个标题行）。找不到就返回空串。
export function extractSection(text, heading = '想对他说什么') {
  const lines = String(text ?? '').split(/\r?\n/);
  const start = lines.findIndex((l) => {
    const m = SECTION_RE.exec(l.trim());
    return m && m[1].includes(heading);
  });
  if (start < 0) return '';
  const out = [];
  for (let i = start + 1; i < lines.length; i++) {
    if (SECTION_RE.test(lines[i].trim())) break;
    out.push(lines[i]);
  }
  return out.join('\n').trim();
}

export function makeDiary({ config = {}, now = () => Date.now() } = {}) {
  const cfg = {
    enabled: false,
    dir: '',
    days: 2,
    maxChars: 500,
    section: '想对他说什么',
    channels: ['desktop'],
    ...config,
  };

  async function readRecent({ days = cfg.days } = {}) {
    const out = [];
    const n = Math.max(1, Math.min(14, Number(days) || 2));
    for (let i = 0; i < n; i++) {
      const d = new Date(Number(now()) - i * 86_400_000);
      const key = dateKey(d);
      try {
        const raw = await readFile(path.join(cfg.dir, `${key}.txt`), 'utf8');
        const body = extractSection(raw, cfg.section);
        if (body) out.push({ date: key, text: body });
      } catch { /* 没这天、读不了、没那一栏：跳过 */ }
    }
    // 窗口内一份都没有（日记停更/中间断了）→ 取最近还在的那一份。
    // 否则「她昨天想说什么」会因为她几天没写就整块消失，反而更不像同一个人。
    if (!out.length && cfg.fallbackLatest !== false) {
      try {
        const names = (await readdir(cfg.dir)).filter((f) => /^\d{4}-\d{2}-\d{2}\.txt$/.test(f)).sort().reverse();
        if (names[0]) {
          const raw = await readFile(path.join(cfg.dir, names[0]), 'utf8');
          const body = extractSection(raw, cfg.section);
          if (body) out.push({ date: names[0].slice(0, 10), text: body, fallback: true });
        }
      } catch { /* 目录都读不了就算了 */ }
    }
    return out;
  }

  async function blockFor(channel = 'desktop') {
    if (!cfg.enabled || !cfg.dir) return '';
    if (!(cfg.channels ?? []).includes(String(channel))) return '';
    const rows = await readRecent();
    if (!rows.length) return '';
    let text = rows.map((r) => `- ${r.date.slice(5)}：${r.text}`).join('\n');
    if (text.length > cfg.maxChars) text = `${text.slice(0, cfg.maxChars).trimEnd()}…`;
    return `【你最近写给他的日记（只有你自己看得到）】\n${text}`;
  }

  return { blockFor, readRecent, enabled: () => !!cfg.enabled, dir: cfg.dir };
}
