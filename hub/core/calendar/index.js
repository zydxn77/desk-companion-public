// X26：ICS 只读日历 —— 解析 .ics，给出「今天/明天」的日程，进上下文。
//
// 边界：
//   * 只读，不写回；不做 OAuth；
//   * 时区简化：带 Z 的按 UTC，其余按本机本地时间（他这台机器就是 Asia/Shanghai）；
//   * RRULE 只展开 DAILY / WEEKLY（够用），其余重复规则当单次事件；
//   * 订阅链接可能带私人 token，配置里只放 private/ 下的路径，别进日志。

import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';

function unfold(text) {
  return String(text ?? '').replace(/\r?\n[ \t]/g, '');
}

function unescapeText(s) {
  return String(s ?? '')
    .replace(/\\n/gi, '\n')
    .replace(/\\,/g, ',')
    .replace(/\\;/g, ';')
    .replace(/\\\\/g, '\\');
}

function parseIcsDate(value, params = '') {
  const v = String(value ?? '').trim();
  const allDay = /VALUE=DATE/i.test(params) || /^\d{8}$/.test(v);
  if (allDay) {
    const y = Number(v.slice(0, 4));
    const m = Number(v.slice(4, 6)) - 1;
    const d = Number(v.slice(6, 8));
    return { date: new Date(y, m, d), allDay: true };
  }
  const m = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(Z)?$/.exec(v);
  if (!m) return null;
  const [, Y, M, D, h, mi, s, z] = m;
  const date = z
    ? new Date(Date.UTC(+Y, +M - 1, +D, +h, +mi, +s))
    : new Date(+Y, +M - 1, +D, +h, +mi, +s);
  return { date, allDay: false };
}

function parseRRule(value) {
  const out = {};
  for (const part of String(value ?? '').split(';')) {
    const [k, v] = part.split('=');
    if (k && v) out[k.toUpperCase()] = v;
  }
  return out;
}

/** 解析一段 ICS 文本 → 事件数组（未展开 RRULE）。 */
export function parseIcs(text) {
  const lines = unfold(text).split(/\r?\n/);
  const out = [];
  let cur = null;
  for (const line of lines) {
    if (/^BEGIN:VEVENT/i.test(line)) { cur = {}; continue; }
    if (/^END:VEVENT/i.test(line)) {
      if (cur && cur.start) out.push(cur);
      cur = null;
      continue;
    }
    if (!cur) continue;
    const idx = line.indexOf(':');
    if (idx < 0) continue;
    const head = line.slice(0, idx);
    const value = line.slice(idx + 1);
    const name = head.split(';')[0].toUpperCase();
    const params = head;
    if (name === 'DTSTART') { const d = parseIcsDate(value, params); if (d) cur.start = d.date, cur.allDay = d.allDay; }
    else if (name === 'DTEND') { const d = parseIcsDate(value, params); if (d) cur.end = d.date; }
    else if (name === 'SUMMARY') cur.summary = unescapeText(value);
    else if (name === 'LOCATION') cur.location = unescapeText(value);
    else if (name === 'RRULE') cur.rrule = parseRRule(value);
    else if (name === 'EXDATE') cur.exdate = (cur.exdate ?? []).concat(value.split(',').map((s) => s.trim()));
  }
  return out.map((e) => ({ ...e, end: e.end ?? new Date(e.start.getTime() + (e.allDay ? 86400000 : 3600000)) }));
}

function sameDay(a, b) {
  return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
}

function fmtTime(d, allDay) {
  if (allDay) return '全天';
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

/** 展开 RRULE（DAILY / WEEKLY），返回 [from, to) 内的发生。 */
function occurrences(ev, from, to) {
  const list = [];
  const push = (start) => {
    const end = new Date(start.getTime() + (ev.end.getTime() - ev.start.getTime()));
    if (end > from && start < to) list.push({ ...ev, start, end });
  };
  const rr = ev.rrule;
  if (!rr || !rr.FREQ) { if (ev.end > from && ev.start < to) list.push(ev); return list; }
  const freq = String(rr.FREQ).toUpperCase();
  const interval0 = Math.max(1, Number(rr.INTERVAL) || 1);
  const count0 = Number(rr.COUNT) || 0;
  const until0 = rr.UNTIL ? parseIcsDate(String(rr.UNTIL).slice(0, 15))?.date : null;
  const dur = ev.end.getTime() - ev.start.getTime();
  // 每月：按 BYMONTHDAY（没有就用开始那天的日）逐月推
  if (freq === 'MONTHLY') {
    const day = Number(rr.BYMONTHDAY) || ev.start.getDate();
    let y = ev.start.getFullYear();
    let m = ev.start.getMonth();
    let n = 0;
    while (n < 400) {
      const cur = new Date(y, m, day, ev.start.getHours(), ev.start.getMinutes(), ev.start.getSeconds());
      if (cur >= to) break;
      if (until0 && cur > until0) break;
      if (count0 && n >= count0) break;
      const end = new Date(cur.getTime() + dur);
      if (end > from && cur < to) list.push({ ...ev, start: cur, end });
      m += interval0;
      n += 1;
    }
    return list;
  }
  if (freq !== 'DAILY' && freq !== 'WEEKLY') { if (ev.end > from && ev.start < to) list.push(ev); return list; }
  const interval = interval0;
  const count = count0;
  const until = until0;
  const step = (freq === 'DAILY' ? 86400000 : 7 * 86400000) * interval;
  let cur = new Date(ev.start.getTime());
  let n = 0;
  while (cur < to && n < 400) {
    if (until && cur > until) break;
    if (count && n >= count) break;
    const end = new Date(cur.getTime() + (ev.end.getTime() - ev.start.getTime()));
    if (end > from && cur < to) push(new Date(cur.getTime()));
    cur = new Date(cur.getTime() + step);
    n += 1;
  }
  return list;
}

export function makeCalendar({ config = {}, log, now = () => Date.now() } = {}) {
  const cfg = { enabled: true, lookaheadDays: 2, sources: [], maxChars: 600, ...config };
  const dir = cfg.dir ?? 'private';
  const cache = new Map();   // key -> { at, events }

  async function loadSource(src) {
    const key = src.url || src.path;
    if (!key) return [];
    const fresh = cache.get(key);
    if (fresh && now() - fresh.at < 10 * 60_000) return fresh.events;
    try {
      let text = '';
      if (src.url) {
        const ac = new AbortController();
        const timer = setTimeout(() => ac.abort(), 15_000);
        try {
          const r = await fetch(src.url, { signal: ac.signal });
          if (!r.ok) throw new Error(`HTTP ${r.status}`);
          text = await r.text();
        } finally { clearTimeout(timer); }
      } else {
        const file = path.resolve(process.cwd(), src.path ?? path.join(dir, 'calendar.ics'));
        try { await stat(file); } catch { return []; }   // 没有文件就当空日历
        text = await readFile(file, 'utf8');
      }
      const events = parseIcs(text).map((e) => ({ ...e, source: src.name ?? '' }));
      cache.set(key, { at: now(), events });
      log?.info?.('calendar', `日历已载入：${src.name ?? key}（${events.length} 条）`);
      return events;
    } catch (err) {
      log?.warn?.('calendar', `日历读不到：${src.name ?? key} —— ${String(err?.message ?? err)}`);
      cache.set(key, { at: now(), events: [] });
      return [];
    }
  }

  async function allEvents() {
    if (!cfg.enabled) return [];
    const sources = (Array.isArray(cfg.sources) && cfg.sources.length ? cfg.sources : [{ name: '默认日历', path: 'private/calendar.ics' }]);
    const lists = await Promise.all(sources.map(loadSource));
    return lists.flat();
  }

  async function upcoming(days = cfg.lookaheadDays) {
    const t = new Date(now());
    const from = new Date(t.getFullYear(), t.getMonth(), t.getDate());
    const to = new Date(from.getTime() + (Number(days) + 1) * 86400000);
    const evs = await allEvents();
    const list = evs.flatMap((e) => occurrences(e, from, to));
    list.sort((a, b) => a.start - b.start);
    return list;
  }

  async function contextBlock() {
    if (!cfg.enabled) return '';
    try {
      const evs = await upcoming();
      if (!evs.length) return '';
      const t = new Date(now());
      const today = [];
      const tomorrow = [];
      for (const e of evs) {
        const d = new Date(t.getTime() + 86400000);
        if (sameDay(e.start, t)) today.push(e);
        else if (sameDay(e.start, d)) tomorrow.push(e);
      }
      const fmt = (e) => {
        const when = e.allDay ? '全天' : `${fmtTime(e.start, false)}–${fmtTime(e.end, false)}`;
        return `- ${when} ${e.summary ?? '(无标题)'}${e.location ? ` @ ${e.location}` : ''}`;
      };
      const lines = [];
      if (today.length) lines.push(`【今天的日程】`, ...today.map(fmt));
      else lines.push('【今天的日程】没有安排。');
      if (tomorrow.length) lines.push('【明天的日程】', ...tomorrow.map(fmt));
      return lines.join('\n').slice(0, Number(cfg.maxChars) || 600);
    } catch (err) {
      log?.warn?.('calendar', `日历生成上下文失败：${String(err?.message ?? err)}`);
      return '';
    }
  }

  return { contextBlock, upcoming, parseIcs, config: () => ({ enabled: cfg.enabled, sources: cfg.sources.length }) };
}
