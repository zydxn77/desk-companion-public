// 便笺 —— 中枢自己的持久化状态（架构 §13.5 的数据归属表）
//
// 为什么在中枢而不是壳本地：便笺是「她记着的事」，属于她的记忆，不是界面偏好。
// 但**不能塞进五类封套** —— 它不是「世界现在什么样」，所以走 快照 + 控制消息（t:'memos'）。
//
// 写入必须原子：tmp + rename。直接 writeFile 到目标文件，断电/崩溃时能留下半个 JSON。

import { readFile, writeFile, rename, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

const MAX_ITEMS = 200;
const MAX_TEXT = 200;

export class MemoStore {
  #file;
  #items = [];
  #dirty = false;
  #writing = null;

  constructor(file) {
    this.#file = file;
  }

  async load() {
    try {
      const raw = JSON.parse(await readFile(this.#file, 'utf8'));
      const items = Array.isArray(raw?.items) ? raw.items.slice(0, MAX_ITEMS) : [];
      // 2026-12-05：一次性提醒响过即删。老数据里 fired=true 的一次性项是
      // 「已经响过但没清掉」的遗留，加载时顺手清掉，别让提醒页一直挂着。
      const kept = items.filter((it) => !(it.fired && !it.repeat));
      this.#items = kept;
      if (kept.length !== items.length) this.#scheduleSave();
    } catch {
      this.#items = []; // 没有文件 / 文件坏了 —— 当空，不抛
    }
    return this.list();
  }

  list() {
    return this.#items.map((i) => ({ ...i }));
  }

  add(text) {
    const t = String(text ?? '').replace(/\s+/g, ' ').trim().slice(0, MAX_TEXT);
    if (!t) throw new Error('便笺不能是空的');
    if (this.#items.length >= MAX_ITEMS) throw new Error(`便笺最多 ${MAX_ITEMS} 条`);
    const due = parseDue(t);
    const item = {
      id: randomUUID(), text: due.text || t, kind: due.kind ?? 'todo', done: false, ts: Date.now(),
      ...(due.dueAt ? { dueAt: due.dueAt, repeat: due.repeat, hhmm: due.hhmm, firedDay: null } : {}),
      ...(due.cond ? { cond: due.cond } : {}),
    };
    this.#items.push(item);
    this.#scheduleSave();
    return this.list();
  }

  toggle(id) {
    const it = this.#items.find((i) => i.id === id);
    if (!it) throw new Error('没有这条便笺');
    it.done = !it.done;
    it.ts = Date.now();
    this.#scheduleSave();
    return this.list();
  }

  update(id, text) {
    const it = this.#items.find((i) => i.id === id);
    if (!it) throw new Error('没有这条便笺');
    const t = String(text ?? '').replace(/\s+/g, ' ').trim().slice(0, MAX_TEXT);
    if (!t) throw new Error('便笺不能是空的');
    const due = parseDue(t);
    it.text = due.text || t;
    it.kind = due.kind ?? 'todo';
    if (due.dueAt) {
      it.dueAt = due.dueAt; it.repeat = due.repeat; it.hhmm = due.hhmm;
      it.fired = false; it.firedDay = null;
    } else {
      delete it.dueAt; delete it.repeat; delete it.hhmm; delete it.fired; delete it.firedDay;
    }
    if (due.cond) it.cond = due.cond; else delete it.cond;
    it.ts = Date.now();
    this.#scheduleSave();
    return this.list();
  }

  remove(id) {
    const n = this.#items.length;
    this.#items = this.#items.filter((i) => i.id !== id);
    if (this.#items.length === n) throw new Error('没有这条便笺');
    this.#scheduleSave();
    return this.list();
  }

  // 到点的便笺：返回这一拍该提醒的。
  // 2026-12-05：一次性提醒响过即删（事项完成自动清掉）——直接从 #items 移除，
  // 返回项带 autoRemoved:true 让中枢把新列表推给提醒页；每天重复的按「日」标记保留。
  dueNow(now = new Date()) {
    const dayKey = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
    const out = [];
    const removed = new Set();
    let changed = false;
    for (const it of this.#items) {
      if (it.done || !it.dueAt) continue;
      if (it.repeat === 'daily') {
        if (!it.hhmm || it.firedDay === dayKey) continue;
        const [h, m] = it.hhmm.split(':').map(Number);
        const due = new Date(now); due.setHours(h, m, 0, 0);
        if (now.getTime() >= due.getTime()) {
          it.firedDay = dayKey; changed = true; out.push({ ...it });
        }
      } else if (!it.fired && now.getTime() >= Number(it.dueAt)) {
        // 一次性：响过就删。副本留给闹钟播报，正本从列表移除。
        changed = true; removed.add(it.id);
        out.push({ ...it, autoRemoved: true });
      }
    }
    if (removed.size) this.#items = this.#items.filter((i) => !removed.has(i.id));
    if (changed) this.#scheduleSave();
    return out;
  }

  // 串行 + 合并：连点几下只落一次盘，且永远不留半截文件
  #scheduleSave() {
    this.#dirty = true;
    if (this.#writing) return;
    this.#writing = (async () => {
      try {
        while (this.#dirty) {
          this.#dirty = false;
          const dir = path.dirname(this.#file);
          await mkdir(dir, { recursive: true });
          const tmp = `${this.#file}.tmp`;
          await writeFile(tmp, JSON.stringify({ v: 1, items: this.#items }, null, 2), 'utf8');
          await rename(tmp, this.#file);
        }
      } finally {
        this.#writing = null;
      }
    })();
  }

  // 测试用：等落盘完成
  async flush() {
    while (this.#writing) await this.#writing;
  }
}

export { MAX_ITEMS };

// —— 便笺闹钟（2026-11-12）：文字末尾可带时间 ——
//   "买电池 @21:30"        → 今天 21:30 一次
//   "还卡 @每天21:30"      → 每天 21:30
// 2026-12-03：中文写法也认（给 QQ/对话里说「晚上11.58提醒我抢东西」用）：
//   "晚上11.58提醒我抢东西" / "提醒我抢东西 11点58" / "十一点半叫我吃药"
//   "每天晚上11:58提醒我抢东西" / "明晚8点提醒我看直播"
// 中文写法若算出来的时间已经过去，自动顺延一天；@HH:MM 老写法保持原语义（过去就立刻响）。

const CN_DIGIT = { 零: 0, 〇: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };

function cnNumber(s) {
  const t = String(s ?? '').trim();
  if (!t) return null;
  if (/^\d+$/.test(t)) return Number(t);
  if (t === '十') return 10;
  if (/^十[零〇一二两三四五六七八九]$/.test(t)) return 10 + CN_DIGIT[t[1]];
  const m = /^([一二两三四五六七八九])十([零〇一二两三四五六七八九])?$/.exec(t);
  if (m) return CN_DIGIT[m[1]] * 10 + (m[2] ? CN_DIGIT[m[2]] : 0);
  return CN_DIGIT[t] ?? null;
}

function cnMinute(s) {
  const t = String(s ?? '').trim();
  if (!t) return 0;
  if (t === '半') return 30;
  if (t === '一刻') return 15;
  if (t === '三刻') return 45;
  return cnNumber(t);
}

// 注意：只匹配「明确是时间」的写法；裸小数 3.14 不会被当成 03:14。
const CN_TIME_RE = /(?<repeat>每天|每日|天天)?\s*(?<day>大后天|后天|明天|明晚|今天|今晚)?\s*(?<period>凌晨|早上|早晨|上午|中午|下午|傍晚|晚上|夜里)?\s*(?<h>\d{1,2}|[零〇一二两三四五六七八九十]{1,3})\s*(?<sep>点|时|:|：|\.)\s*(?<min>[0-5]?\d|半|一刻|三刻|[零〇一二两三四五六七八九十]{1,3})?\s*(?<fen>分)?/;
const REMIND_INTENT = /(提醒|记得|叫我|别忘|别忘了|闹钟|到点)/;

function parseChineseDue(text, now) {
  const raw = String(text ?? '');
  const m = CN_TIME_RE.exec(raw);
  if (!m) return null;
  const g = m.groups;
  const explicit = !!(g.repeat || g.day || g.period || g.fen);
  // 冒号/全角冒号本身就是时间信号；「点/时/.」要配时段词、每天、日期词或提醒意图，
  // 免得「版本3.2」「第3点」被误认成闹钟。
  if (g.sep !== ':' && g.sep !== '：' && !explicit && !REMIND_INTENT.test(raw)) return null;

  let h = cnNumber(g.h);
  const min = cnMinute(g.min);
  if (h == null || min == null || h > 23 || min > 59) return null;

  // 「明晚/今晚」被日期组吃掉，不会再进 period 组，得单独补上
  const evening = ['下午', '傍晚', '晚上', '夜里'].includes(g.period)
    || g.day === '今晚' || g.day === '明晚';
  if (evening && h < 12) h += 12;
  if ((g.period === '凌晨' || g.period === '早上' || g.period === '早晨' || g.period === '上午') && h === 12) h = 0;
  // 「晚上12点」按半夜算，顺延到第二天 00:00
  const midnight = evening && h === 12;
  if (midnight) h = 0;

  let dayOffset = g.day === '明天' || g.day === '明晚' ? 1
    : g.day === '后天' ? 2
      : g.day === '大后天' ? 3 : 0;
  if (midnight) dayOffset += 1;

  const d = new Date(now);
  d.setHours(h, min, 0, 0);
  d.setDate(d.getDate() + dayOffset);
  // 中文说法里的「晚上8点」在说出时已过 → 用户显然指明天，顺延一天
  if (!g.repeat && d.getTime() <= now.getTime()) d.setDate(d.getDate() + 1);
  if (g.repeat && d.getTime() <= now.getTime()) d.setDate(d.getDate() + 1);

  const body = (raw.slice(0, m.index) + ' ' + raw.slice(m.index + m[0].length))
    .replace(/\s+/g, ' ')
    .replace(/^[，,。！!；;：:\s]+|[，,。！!；;\s]+$/g, '')
    // 2026-12-05：剥词表补齐口语连接词。「今晚11.55也提醒我说抢扫码枪」原来会
    // 留下「也提醒我说抢扫码枪」当正文，到点念出来很怪；「说/一下/记得我」同理。
    .replace(/^(?:也|还|就|再|请|帮我|麻烦你|麻烦|记得|提醒我说|提醒我|提醒|叫我说|叫我|叫我记得|到时|到点|帮我记着|帮我记得|记一下|说|一下)+/i, '')
    .replace(/(?:提醒我说|提醒我|提醒|记得|叫我|说一下|说)$/i, '')
    .trim();

  return {
    text: body || '提醒',
    kind: 'time',
    cond: null,
    dueAt: d.getTime(),
    repeat: g.repeat ? 'daily' : null,
    hhmm: `${String(h).padStart(2, '0')}:${String(min).padStart(2, '0')}`,
  };
}

export function parseDue(text, now = new Date()) {
  const raw = String(text ?? '');

  // 2026-11-20：提醒事项分三种
  //   待办 "交话费"                              只列着，不响
  //   定时 "交话费 @每天21:30"                    到点响
  //   条件 "看沪深300 #条件 沪深300 price <= 2500" 行情到了才响（交给盯盘）
  const c = /#\s*条件\s+(\S+)(?:\s+(price|changePct|volume))?\s*(>=|<=|>|<)?\s*(-?[\d.]+)\s*$/.exec(raw);
  if (c) {
    const field = c[2] ?? 'price';
    const op = c[3] ?? '<=';
    const value = Number(c[4]);
    if (!Number.isFinite(value)) return { text: raw, kind: 'todo', cond: null, dueAt: null, repeat: null, hhmm: null };
    return {
      text: raw.slice(0, c.index).trim() || `${c[1]} ${op} ${value}`,
      kind: 'cond',
      cond: { query: c[1], field, op, value },
      dueAt: null, repeat: null, hhmm: null,
    };
  }

  const m = /@\s*(每天)?\s*([01]?\d|2[0-3])[:：]([0-5]\d)\s*$/.exec(raw);
  if (!m) {
    const zh = parseChineseDue(raw, now);
    if (zh) return zh;
    return { text: raw, kind: 'todo', cond: null, dueAt: null, repeat: null, hhmm: null };
  }
  const hh = Number(m[2]);
  const mm = Number(m[3]);
  const repeat = m[1] ? 'daily' : null;
  const d = new Date(now);
  d.setHours(hh, mm, 0, 0);
  return {
    text: raw.slice(0, m.index).trim(),
    kind: 'time',
    cond: null,
    dueAt: d.getTime(),
    repeat,
    hhmm: `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}`,
  };
}