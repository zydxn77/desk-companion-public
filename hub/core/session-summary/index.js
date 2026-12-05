// 会话摘要（六分区 + 跨会话继承）—— 借鉴 NagaAgent 的上下文压缩。
//
// 灵溪原本只有「token 裁剪」（从尾部删行）和「对话→长期事实」（reflection/daily），
// 没有任何可回注到下一会话的摘要段。这里补上这一层：
//   - 六分区：关键事实 / 用户偏好 / 重要决定 / 待办事项 / 背景信息 / 最近状态
//   - 按 session 键存取（desktop / qq:private:* / qq:group:*），新会话自动继承上一份
//   - 注入用一条 system 里的一个块（orchestrator 的 sysParts），绝不新开第二条 system
//
// 纯函数（parse/format/shouldInherit）单独导出给单测；存储走注入的 store，零硬编码路径。

import { appendFile, readFile, rename } from 'node:fs/promises';
import path from 'node:path';

export const SECTIONS = Object.freeze([
  '关键事实', '用户偏好', '重要决定', '待办事项', '背景信息', '最近状态',
]);

// 六分区标题（模型输出用 ## 标题；这里容错认「## 关键事实」「关键事实：」「【关键事实】」三种）。
function headerRegex() {
  return new RegExp('(?:^|\\n)\\s*(?:##\\s*|【)?(' + SECTIONS.join('|') + ')(?:】|\\s*[:：])?\\s*', 'g');
}

// 把模型自由文本解析成六分区。找不到标题就整段塞进「最近状态」，绝不丢内容。
export function parseSummary(text) {
  const src = String(text ?? '').trim();
  const out = Object.fromEntries(SECTIONS.map((s) => [s, []]));
  if (!src) return out;
  const re = headerRegex();
  const marks = [];
  let m;
  while ((m = re.exec(src)) !== null) marks.push({ start: m.index, end: re.lastIndex, key: m[1] });
  if (!marks.length) {
    out['最近状态'] = src.split('\n').map((l) => l.trim()).filter(Boolean).slice(0, 8);
    return out;
  }
  for (let i = 0; i < marks.length; i++) {
    const cur = marks[i];
    const bodyEnd = i + 1 < marks.length ? marks[i + 1].start : src.length;
    const body = src.slice(cur.end, bodyEnd);
    out[cur.key] = body.split('\n')
      .map((l) => l.trim().replace(/^[-*•]\s*/, ''))
      .filter((l) => l && !/^##/.test(l))
      .slice(0, 8);
  }
  return out;
}

// 六分区 → 注入块。空分区不输出，最多 maxChars，超了从尾部行删（保留标题顺序）。
export function formatSummaryBlock(sections, { maxChars = 600 } = {}) {
  const lines = [];
  for (const s of SECTIONS) {
    const arr = Array.isArray(sections?.[s]) ? sections[s].filter(Boolean) : [];
    if (!arr.length) continue;
    lines.push(`【${s}】`);
    for (const item of arr) lines.push(`- ${String(item).slice(0, 90)}`);
  }
  if (!lines.length) return '';
  let text = lines.join('\n');
  while (text.length > maxChars && lines.length > 2) {
    lines.pop();
    text = lines.join('\n');
  }
  return text.length > maxChars ? text.slice(0, maxChars) : text;
}

// 该 session 是否允许带摘要：QQ 群与未判会话不注入私有摘要（沿用 reflection 的过滤）。
export function shouldInherit(session) {
  const s = String(session ?? 'desktop');
  if (!s || s === 'desktop') return true;
  if (s.includes(':unjudged')) return false;
  if (/^qq:group/.test(s)) return false;
  return true;
}

// 摘要生成提示词：强制六分区标题，宁缺毋滥，不编造。
export const SUMMARY_SYSTEM = [
  '你在压缩一段对话，供下一次对话接上上下文。',
  '只按下面六个标题输出，每个标题下最多 3 条短句，没有就整段省略标题：',
  ...SECTIONS.map((s) => `## ${s}`),
  '只写对话里真实出现过的事实，不推测、不编造、不写情绪评价。',
  '用中文，每条不超过 40 字。',
].join('\n');

export function createSessionSummaries({ dir, fileName = 'session-summaries.jsonl', log } = {}) {
  const file = path.join(dir, fileName);
  let cache = null; // Map<session, {sections, ts}>
  async function load() {
    if (cache) return cache;
    cache = new Map();
    try {
      const raw = await readFile(file, 'utf8');
      for (const line of raw.split('\n').filter(Boolean)) {
        try {
          const row = JSON.parse(line);
          if (row?.session && row?.sections) cache.set(row.session, row);
        } catch { /* 坏行跳过 */ }
      }
    } catch { /* 没有文件就是没有摘要 */ }
    return cache;
  }
  return {
    file,
    async get(session) {
      const map = await load();
      return map.get(String(session ?? 'desktop')) ?? null;
    },
    async blockFor(session) {
      if (!shouldInherit(session)) return '';
      const row = await this.get(session);
      if (!row) return '';
      const body = formatSummaryBlock(row.sections);
      return body ? `【上次聊到（摘要，非原文）】\n${body}` : '';
    },
    async save(session, sections) {
      const map = await load();
      const row = { session: String(session ?? 'desktop'), ts: new Date().toISOString(), sections };
      map.set(row.session, row);
      // 追加一行；同一 session 多条时以最后一条为准（load 覆盖写 Map），不做原地改写。
      try {
        await appendFile(file, JSON.stringify(row) + '\n', 'utf8');
      } catch (err) {
        log?.('warn', `会话摘要没写进去：${String(err?.message ?? err)}`);
      }
      return row;
    },
    async archive() {
      // 换页/清历史时把当前摘要存档，不删（与 chat.jsonl 的 archive 策略一致）。
      try {
        await rename(file, file.replace(/\.jsonl$/, `-archive-${Date.now()}.jsonl`));
        cache = null;
      } catch { /* 没文件可存档 */ }
    },
  };
}
