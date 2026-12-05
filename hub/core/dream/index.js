// 睡眠整理（dreaming）—— 每天一次，把「他这一天什么时候醒着、什么时候找我」整理成一份作息档案。
//
// 借鉴 Anthropic《The components of agent memory》的 dreaming：后台、离线、不打断对话，
// 翻当天的真实痕迹做整理。但只借机制，不借「自动写记忆」——
//
// 三条红线（跟项目一贯口径一致）：
//   1. **只用真实时间戳统计，不编造事件**。模型只把统计数字润色成一句话，提示词里写死不许加戏。
//   2. **作息是「关于他的事实」，不是人格**。所以不进 personality-evolution（那儿的 category 都是人格特质），
//      独立落 data/dream/，可看可删；将来要提规律候选，走 observation 的人工确认，不自动生效。
//   3. **失败静默**：材料不够、读不了、模型没接上 → 跳过或用模板句，绝不影响对话。
//
// 本文件只做纯函数与编排，不碰中枢、不碰总线。接线在 hub/index.js。

import { readFile, writeFile, mkdir, access, readdir } from 'node:fs/promises';
import path from 'node:path';

export const BUCKETS = Object.freeze(['凌晨', '早上', '上午', '中午', '下午', '晚上', '深夜']);

export function dateKey(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

// 小时 → 时段。用本地时间（跟日记、life 的作息判断一致）。
export function bucketOfHour(h) {
  const n = Number(h);
  if (!Number.isFinite(n) || n < 0 || n > 23) return '';
  if (n < 6) return '凌晨';
  if (n < 9) return '早上';
  if (n < 12) return '上午';
  if (n < 14) return '中午';
  if (n < 18) return '下午';
  if (n < 22) return '晚上';
  return '深夜';
}

const hhmm = (d) => `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;

/**
 * 把一天里「他」的发言统计成作息信号（纯函数，可单测）。
 * rows 是 chat.jsonl 解析后的对象数组；这里自己按 day 过滤，方便测试灌多天数据。
 * 只数 role=user：助理说的话（含主动）不算他的作息。
 */
export function summarizeDay({ rows = [], day = '', minMessages = 3 } = {}) {
  const mine = [];
  for (const r of (Array.isArray(rows) ? rows : [])) {
    if (r?.role !== 'user' || !r?.ts) continue;
    const d = new Date(r.ts);
    if (Number.isNaN(d.getTime())) continue;
    if (day && dateKey(d) !== day) continue;
    mine.push({ d, h: d.getHours(), channel: String(r.channel ?? 'desktop') });
  }

  const counts = Object.fromEntries(BUCKETS.map((b) => [b, 0]));
  const hours = new Map();
  const channels = {};
  let first = null;
  let last = null;
  for (const m of mine) {
    const b = bucketOfHour(m.h);
    if (b) counts[b] += 1;
    hours.set(m.h, (hours.get(m.h) ?? 0) + 1);
    channels[m.channel] = (channels[m.channel] ?? 0) + 1;
    if (!first || m.d < first) first = m.d;
    if (!last || m.d > last) last = m.d;
  }

  let peakHour = null;
  let peakCount = 0;
  for (const [h, c] of hours) {
    if (c > peakCount || (c === peakCount && peakHour !== null && h < peakHour)) { peakHour = h; peakCount = c; }
  }
  const peakBucket = peakHour === null ? '' : bucketOfHour(peakHour);
  const spanMinutes = first && last ? Math.round((last - first) / 60_000) : 0;
  const total = mine.length;
  const confidence = total >= 12 ? 'high' : (total >= minMessages ? 'medium' : 'low');

  return {
    day,
    count: total,
    enough: total >= Math.max(1, Number(minMessages) || 3),
    confidence,
    firstAt: first ? hhmm(first) : '',
    lastAt: last ? hhmm(last) : '',
    spanMinutes,
    peakHour,
    peakBucket,
    buckets: counts,
    channels,
    activeHours: [...hours.keys()].sort((a, b) => a - b),
  };
}

// 从统计里读出「规律」句子——只陈述数字能支持的事实，不推测动机。
// 例：「深夜仍有来往」「上午安静」。用于落档与上下文，不进人格。
export function patternNotes(s) {
  if (!s || !s.enough) return [];
  const out = [];
  const b = s.buckets ?? {};
  if ((b['深夜'] ?? 0) >= 2) out.push('深夜还在说话');
  if ((b['凌晨'] ?? 0) >= 1) out.push('凌晨也醒着');
  if ((b['上午'] ?? 0) === 0 && (s.count ?? 0) >= 5) out.push('上午没怎么聊');
  if (s.spanMinutes && s.spanMinutes >= 600) out.push(`从 ${s.firstAt} 聊到 ${s.lastAt}`);
  return out.slice(0, 3);
}

// 模板兜底总结：模型没接上时用，仍然只陈述统计数字。
export function templateSummary(s) {
  if (!s || !s.enough) return '';
  const parts = [];
  if (s.firstAt && s.lastAt) parts.push(`你在 ${s.firstAt} 到 ${s.lastAt} 之间跟我说过话`);
  parts.push(`一共 ${s.count} 次`);
  if (s.peakBucket) parts.push(`多是${s.peakBucket}`);
  const notes = patternNotes(s);
  if (notes.length) parts.push(notes.join('；'));
  return `${parts.join('，')}。`;
}

export const DREAM_SYSTEM = [
  '你把一份作息统计改写成两三句家常话，像顺口提起，不像报告。',
  '只用给出的统计数字和时段，不要编造他做了什么、去了哪里、心情如何。',
  '不要写日期，不要分点，不要写「根据统计」这类字眼。第一人称是我，称呼他为你。',
].join('\n');

export function buildRoutinePrompt({ day, stats, summary = '' } = {}) {
  const lines = [
    `日期：${day}`,
    `他今天找我的次数：${stats?.count ?? 0}`,
    `最早 ${stats?.firstAt || '无'}，最晚 ${stats?.lastAt || '无'}，跨度 ${stats?.spanMinutes ?? 0} 分钟`,
    `活跃时段：${BUCKETS.filter((b) => (stats?.buckets?.[b] ?? 0) > 0).map((b) => `${b}${stats.buckets[b]}次`).join('、') || '无'}`,
    `最多话的时段：${stats?.peakBucket || '无'}`,
    `观察到的规律（已从数字读出，可以用）：${patternNotes(stats).join('；') || '无'}`,
  ];
  if (summary) lines.push(`已写好的老实版本（可以润色，但不许加事实）：${summary}`);
  lines.push('', '把上面写成两三句顺口的话，提醒我留意他的作息即可。只许用这些数字，不许编他做了什么。');
  return lines.join('\n');
}

// 读模型输出：取前几行非空文字，去掉常见的「总结：」前缀和引号，压到 200 字内。
export function parseRoutineText(raw) {
  const text = String(raw ?? '').trim();
  if (!text) return '';
  const line = text.split(/\r?\n/).map((s) => s.trim()).filter(Boolean)[0] ?? '';
  return line.replace(/^(总结|作息|好吧|好的)[：:，,\s]*/, '').replace(/^["「]|[」"]$/g, '').slice(0, 200);
}

// 累计档案：把最近若干天的作息压成一段上下文块（只桌面用）。
export function buildRoutineBlock({ days = [], maxChars = 300 } = {}) {
  const rows = (Array.isArray(days) ? days : [])
    .filter((d) => d?.summary)
    .sort((a, b) => String(a.day).localeCompare(String(b.day)))
    .slice(-7);
  if (!rows.length) return '';
  const lines = rows.map((d) => `- ${String(d.day).slice(5)}：${String(d.summary).replace(/\s+/g, ' ').slice(0, 90)}`);
  let text = `【我记着的他的作息】\n${lines.join('\n')}`;
  if (text.length > maxChars) text = `${text.slice(0, maxChars).trimEnd()}…`;
  return text;
}

// —— 编排器 ——
export function makeDreamer({
  dir,
  logPath,
  generate = null,          // (args) => string；大脑没接上就传 null，用模板句
  now = () => Date.now(),
  log = () => {},
  minMessages = 3,
  keepDays = 14,
  maxChars = 300,
  readText = (p) => readFile(p, 'utf8'),
  writeJson = async (p, obj) => { await mkdir(path.dirname(p), { recursive: true }); await writeFile(p, `${JSON.stringify(obj, null, 2)}\n`, 'utf8'); },
} = {}) {
  if (!dir) throw new Error('睡眠整理需要 dir');

  async function loadRows() {
    try {
      const raw = await readText(logPath);
      return String(raw).split(/\r?\n/).filter(Boolean).map((line) => {
        try { return JSON.parse(line); } catch { return null; }
      }).filter(Boolean);
    } catch { return []; }
  }

  async function exists(day) {
    try { await access(path.join(dir, `${day}.json`)); return true; } catch { return false; }
  }

  async function recent({ days = 7 } = {}) {
    let names = [];
    try { names = (await readdir(dir)).filter((f) => /^\d{4}-\d{2}-\d{2}\.json$/.test(f)).sort().reverse(); } catch { return []; }
    const out = [];
    for (const n of names.slice(0, Math.max(1, days))) {
      try {
        const row = JSON.parse(await readText(path.join(dir, n)));
        if (row?.summary) out.push(row);
      } catch { /* 坏档跳过 */ }
    }
    return out;
  }

  async function contextBlock({ days = 7, channel = 'desktop' } = {}) {
    if (String(channel) !== 'desktop') return '';
    return buildRoutineBlock({ days: await recent({ days }), maxChars });
  }

  // 整理某一天。已有档案不覆盖（她的作息档案不是可重刷的报表）。
  async function run({ day = '', force = false } = {}) {
    const key = day || dateKey(new Date(Number(now())));
    if (!force && await exists(key)) return { ok: false, skipped: 'already', day: key };
    const rows = await loadRows();
    const stats = summarizeDay({ rows, day: key, minMessages });
    if (!stats.enough) return { ok: false, skipped: 'few', day: key, count: stats.count };
    const fallback = templateSummary(stats);
    let summary = fallback;
    let byModel = false;
    if (typeof generate === 'function') {
      try {
        const out = parseRoutineText(await generate({
          system: DREAM_SYSTEM,
          prompt: buildRoutinePrompt({ day: key, stats, summary: fallback }),
          maxTokens: 220,
        }));
        if (out && out.length >= 6) { summary = out; byModel = true; }
      } catch (err) {
        log('warn', `睡眠整理：模型没接上，用模板句（${String(err?.message ?? err)}）`);
      }
    }
    const row = {
      version: 1, day: key, generatedAt: new Date(Number(now())).toISOString(),
      signals: stats, summary, byModel, source: 'chat.jsonl',
    };
    await writeJson(path.join(dir, `${key}.json`), row);
    // 最近档案的快照，给上下文注入用（只留最近 keepDays 天，滚动清理旧档）
    const all = await recent({ days: keepDays });
    const merged = [...all.filter((d) => d.day !== key), row]
      .sort((a, b) => String(a.day).localeCompare(String(b.day)));
    await writeJson(path.join(dir, 'latest.json'), { updatedAt: row.generatedAt, days: merged.slice(-keepDays) });
    log('info', `睡眠整理：${key}（${stats.count} 条，${byModel ? '模型' : '模板'}）`);
    return { ok: true, day: key, summary, count: stats.count, byModel, signals: stats };
  }

  return { run, recent, contextBlock, exists, dir, summarizeDay, buildRoutineBlock };
}

export default makeDreamer;
