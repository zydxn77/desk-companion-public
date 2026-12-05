// 团本指挥（raid caller）—— 2026-11-25
//
// 做什么：盯着游戏画面，按他**自己录的**副本机制，自动喊出指挥口令（TTS 播报）。
// 不做什么：绝不碰游戏输入（键鼠 / 驱动 / 反作弊）。这里只有「读屏幕 + 说话」。
//         模型只做选择题（当前画面命中哪条机制），不自己编口令、不替他指挥。
//
// 数据流：定时截图 → 模型判断命中哪条 → 门控（冷却/去重）→ 流式 TTS 播报。
// 机制档案：data/raid/<boss>.json；运行状态：data/raid/active.json。
// 运行时状态（上次喊了什么）只在内存，重启就清空 —— 合理：重开团该重新喊。
//
// 本文件只做纯函数与文件存取，不碰中枢 / 模型 / 总线。接线在 hub/index.js。

import { readFile, writeFile, mkdir, readdir, unlink } from 'node:fs/promises';
import path from 'node:path';

export const MAX_CUES = 40;              // 单个副本最多 40 条机制，防止 prompt 撑爆
export const DEFAULT_GAP_MS = 6000;      // 两次播报之间的最短间隔
export const DEFAULT_INTERVAL_MS = 5000; // 看图轮询间隔
export const SAME_CUE_LOCK_MS = 30_000;  // 同一条机制多久内不重复喊（机制会持续好几秒）

const clamp = (n, lo, hi) => Math.min(hi, Math.max(lo, Number.isFinite(Number(n)) ? Number(n) : lo));
const slug = (s) => String(s ?? '').trim().toLowerCase().replace(/[^\w\u4e00-\u9fa5-]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'boss';

/**
 * 规范化一条机制（纯函数，可单测）。
 *   name       短名，给模型认、给他看（"分散"）
 *   say        真正喊出口的指挥语（"所有人分散，别站火圈！"）—— 缺省用 name
 *   hint       画面特征描述，给模型判断用（"屏幕出现红色圆圈 / 脚下有火圈"）
 *   phase      可选阶段标记（"P1"）
 *   cooldownMs 这条机制自己的冷却，和全局 minGap 取大者
 *   enabled    默认 true
 */
// 2026-11-25 DBM 式规则字段：OCR 关键词 / 区域取色 / 模板比对。
// 规范化都放这里（单一真相源），matcher.js 只做判定，hub/index.js 只做接线。
const toList = (v) => (Array.isArray(v) ? v : String(v ?? '').split(/[,，、|]/))
  .map((x) => String(x).trim()).filter(Boolean).slice(0, 12);

function normalizeColor(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const n = (v, d = 0) => Number.isFinite(Number(v)) ? Number(v) : d;
  let rgb = Array.isArray(raw.rgb) ? raw.rgb.slice(0, 3).map((x) => Math.max(0, Math.min(255, Math.round(Number(x) || 0)))) : null;
  // 支持 '#RRGGBB' 字符串，工具调用时比数组好写
  if (!rgb) {
    const hex = /^#?([\da-f]{6})$/i.exec(String(raw.rgb ?? raw.hex ?? '').trim());
    if (hex) rgb = [0, 2, 4].map((i) => parseInt(hex[1].slice(i, i + 2), 16));
  }
  if (!rgb || rgb.length < 3) return null;
  return {
    x: Math.max(0, Math.round(n(raw.x))), y: Math.max(0, Math.round(n(raw.y))),
    w: Math.max(1, Math.min(4000, Math.round(n(raw.w, 8)))), h: Math.max(1, Math.min(4000, Math.round(n(raw.h, 8)))),
    rgb, tol: Math.max(0, Math.min(255, Math.round(n(raw.tol, 40)))),
    ratio: Math.max(0.05, Math.min(1, n(raw.ratio, 0.5))),
  };
}

function normalizeImage(raw) {
  if (!raw) return null;
  const file = String(raw.file ?? raw ?? '').trim();
  if (!file) return null;
  // 只留文件名，挡路径穿越（模板统一放 data/raid/templates/）
  const base = file.split(/[\\/]/).pop().replace(/[^a-zA-Z0-9_\-\u4e00-\u9fa5.]/g, '').slice(0, 80);
  if (!base) return null;
  return { file: base, threshold: Math.max(0.5, Math.min(0.99, Number(raw.threshold ?? raw.thr ?? 0.86) || 0.86)) };
}

export function normalizeCue(raw = {}, now = 0) {
  const name = String(raw?.name ?? '').trim().slice(0, 24);
  const id = String(raw?.id ?? '').trim() || `cue_${now}_${slug(name)}`;
  return {
    id: id.slice(0, 60),
    name,
    say: String(raw?.say ?? name).trim().slice(0, 120) || name,
    hint: String(raw?.hint ?? '').trim().slice(0, 300),
    phase: String(raw?.phase ?? '').trim().slice(0, 24),
    cooldownMs: clamp(raw?.cooldownMs ?? 0, 0, 300_000),
    enabled: raw?.enabled !== false,
    // DBM 式检测规则（缺省为空，旧档案完全兼容）
    match: toList(raw.match),
    matchMode: /all/i.test(String(raw.matchMode ?? '')) ? 'all' : 'any',
    notMatch: toList(raw.notMatch),
    color: normalizeColor(raw.color),
    image: normalizeImage(raw.image),
  };
}

/** 构造给模型的判断题 prompt。答案是选择题，不让它自由发挥。 */
export function buildJudgePrompt(archive, { ocr = '' } = {}) {
  const cues = (Array.isArray(archive?.cues) ? archive.cues : []).filter((c) => c?.enabled !== false);
  if (!cues.length) return '';
  const lines = cues.map((c, i) => {
    const phase = c.phase ? `（${c.phase}）` : '';
    return `${i + 1}. [${c.id}] ${c.name}${phase}：画面特征 = ${c.hint || '（无描述，仅凭名字判断）'}`;
  });
  const ocrBlock = String(ocr ?? '').trim()
    ? `\n\n画面上 OCR 读到的文字（只作参考，别当唯一依据）：\n${String(ocr).slice(0, 600)}`
    : '';
  return [
    `你在帮团长看游戏画面。当前副本：${String(archive?.name ?? '未命名').slice(0, 60)}。`,
    '下面列出了他录好的机制。判断**当前画面里正在发生**哪一条：',
    '',
    ...lines,
    '',
    '规则：',
    '- 只输出一个机制 id（方括号里的，例如 cue_1）；一条都不符合就只输出 NONE。',
    '- 不要解释，不要输出别的字，不要自己发明机制。',
    '- 只有画面里**明确出现**该特征才算命中；看不清、拿不准就输出 NONE。',
    ocrBlock,
  ].filter((x) => x !== undefined).join('\n');
}

/**
 * 从模型回答里解析命中的机制（纯函数，可单测）。
 * 优先完全匹配 id / 名字；再宽松包含，但必须唯一命中，避免模型含糊时误喊。
 */
export function parseJudgement(text, cues = []) {
  const s = String(text ?? '').trim().slice(0, 300);
  if (!s) return null;
  const valid = (Array.isArray(cues) ? cues : []).filter((c) => c && c.enabled !== false);
  // 明确否定：任何形式的「没有/NONE」都没命中（除非同时点名了某条机制）
  const named = valid.filter((c) => {
    const id = String(c.id ?? '');
    const name = String(c.name ?? '');
    return (id && s.toLowerCase().includes(id.toLowerCase()))
      || (name.length >= 2 && s.includes(name));
  });
  if (!named.length) return null;
  if (named.length === 1) return named[0];
  // 多条都提到 → 优先完全相等的那条；仍不唯一就不喊（宁可漏报不可误报）
  const exact = named.filter((c) => {
    const id = String(c.id ?? '');
    const name = String(c.name ?? '');
    return s === id || s === name;
  });
  return exact.length === 1 ? exact[0] : null;
}

/**
 * 播报门控（纯函数，可单测）。
 * 同一条机制短时间内不重复喊；不同机制也要过最短间隔，避免碎嘴。
 */
export function shouldAnnounce({ cue, now = Date.now(), last = null, minGapMs = DEFAULT_GAP_MS } = {}) {
  if (!cue || cue.enabled === false) return false;
  const gap = Math.max(clamp(minGapMs, 0, 600_000), Number(cue.cooldownMs) || 0);
  if (!last || !last.cueId) return true;
  const elapsed = now - Number(last.at ?? 0);
  if (last.cueId === cue.id) return elapsed >= Math.max(gap, SAME_CUE_LOCK_MS);
  return elapsed >= gap;
}

/** 把档案渲染成给人看的一段文本（可溯源，不加工成结论）。 */
export function renderArchive(archive) {
  if (!archive) return '（没有这个副本档案）';
  const cues = Array.isArray(archive.cues) ? archive.cues : [];
  const head = `# ${archive.name ?? archive.id ?? '未命名'}\n机制 ${cues.length} 条：`;
  const lines = cues.map((c, i) => {
    const off = c.enabled === false ? '（已停用）' : '';
    const phase = c.phase ? `[${c.phase}]` : '';
    const rule = [];
    if ((c.match ?? []).length) rule.push(`字[${c.match.join(',')}]${c.matchMode === 'all' ? '全中' : '任一'}`);
    if (c.color) rule.push(`色[${c.color.x},${c.color.y} ${c.color.rgb.join(',')}]`);
    if (c.image) rule.push(`图[${c.image.file}]`);
    const how = rule.length ? `规则：${rule.join(' + ')}` : '看：' + (c.hint || '（无描述，靠模型）');
    return `${i + 1}. ${c.id} ${phase}${c.name}${off}\n   喊：${c.say}\n   ${how}`;
  });
  return [head, ...lines].join('\n');
}

/**
 * makeRaider —— 档案存取 + 运行时门控。全部依赖注入，便于单测。
 */
export function makeRaider({ dir, now = () => Date.now(), log = () => {}, defaults = {} } = {}) {
  if (!dir) throw new Error('raid 模块缺 dir');

  const activePath = path.join(dir, 'active.json');
  const fileFor = (boss) => path.join(dir, `${slug(boss)}.json`);
  let last = null;          // { cueId, at } —— 上次喊了什么，仅内存
  let busy = false;         // 看图循环的重入锁，避免截图/模型调用堆积
  let runtime = {
    bossId: '', watching: false,
    intervalMs: clamp(defaults.intervalMs ?? DEFAULT_INTERVAL_MS, 1500, 120_000),
    minGapMs: clamp(defaults.minGapMs ?? DEFAULT_GAP_MS, 0, 600_000),
  };

  async function ensureDir() { await mkdir(dir, { recursive: true }); }
  async function readJson(file, fallback) {
    try { return JSON.parse(await readFile(file, 'utf8')); }
    catch { return fallback; }
  }
  async function writeJson(file, obj) {
    await ensureDir();
    await writeFile(file, `${JSON.stringify(obj, null, 2)}\n`, 'utf8');
  }

  async function load(bossId) {
    const id = slug(bossId);
    const a = await readJson(fileFor(id), null);
    if (!a || typeof a !== 'object') return null;
    return { ...a, id: a.id ?? id, cues: Array.isArray(a.cues) ? a.cues : [] };
  }

  async function save(archive) {
    const id = slug(archive?.id ?? archive?.name);
    const clean = {
      id,
      name: String(archive?.name ?? id).slice(0, 60),
      cues: (Array.isArray(archive?.cues) ? archive.cues : []).slice(0, MAX_CUES).map((c) => normalizeCue(c, now())),
      updatedAt: now(),
    };
    await writeJson(fileFor(id), clean);
    return clean;
  }

  async function list() {
    await ensureDir();
    const names = await readdir(dir).catch(() => []);
    const out = [];
    for (const n of names) {
      if (!n.endsWith('.json') || n === 'active.json') continue;
      const a = await readJson(path.join(dir, n), null);
      if (a && typeof a === 'object') out.push({ id: a.id ?? n.replace(/\.json$/, ''), name: a.name ?? '', count: (a.cues ?? []).length });
    }
    return out;
  }

  async function addCue({ boss, name, say, hint, phase, cooldownMs, id, match, matchMode, notMatch, color, image } = {}) {
    const a = (await load(boss)) ?? { id: slug(boss), name: String(boss ?? '').slice(0, 60), cues: [] };
    const cue = normalizeCue({ id, name, say, hint, phase, cooldownMs, match, matchMode, notMatch, color, image }, now());
    if (!cue.name) return { ok: false, error: '机制缺名字' };
    const dup = a.cues.find((c) => c.name === cue.name || c.id === cue.id);
    if (dup) return { ok: false, error: `已经有这条机制：${dup.name}` };
    if (a.cues.length >= MAX_CUES) return { ok: false, error: `机制太多（上限 ${MAX_CUES} 条）` };
    a.cues.push(cue);
    await save(a);
    log('info', `raid 录机制：${a.name} / ${cue.name}`);
    return { ok: true, cue };
  }

  async function removeCue({ boss, cue: cueRef } = {}) {
    const a = await load(boss);
    if (!a) return { ok: false, error: '没有这个副本档案' };
    const key = String(cueRef ?? '').trim();
    const idx = a.cues.findIndex((c) => c.id === key || c.name === key);
    if (idx < 0) return { ok: false, error: '没找到这条机制' };
    const [gone] = a.cues.splice(idx, 1);
    await save(a);
    if (last?.cueId === gone.id) last = null;
    return { ok: true, name: gone.name };
  }

  async function setActive({ boss, watching, intervalMs, minGapMs } = {}) {
    if (boss !== undefined && String(boss ?? '').trim()) runtime.bossId = slug(boss);
    if (watching !== undefined) runtime.watching = watching === true || watching === '1' || watching === 'on';
    if (intervalMs !== undefined) runtime.intervalMs = clamp(intervalMs, 1500, 120_000);
    if (minGapMs !== undefined) runtime.minGapMs = clamp(minGapMs, 0, 600_000);
    await writeJson(activePath, runtime);
    return { ...runtime };
  }

  async function restore() {
    const saved = await readJson(activePath, null);
    if (saved && typeof saved === 'object') {
      runtime = {
        bossId: String(saved.bossId ?? '').slice(0, 60),
        watching: saved.watching === true,
        intervalMs: clamp(saved.intervalMs, 1500, 120_000),
        minGapMs: clamp(saved.minGapMs, 0, 600_000),
      };
    }
    return { ...runtime };
  }

  async function view() {
    const archive = runtime.bossId ? await load(runtime.bossId) : null;
    return {
      ...runtime,
      archive: archive ? { id: archive.id, name: archive.name, cues: archive.cues } : null,
      text: archive ? renderArchive(archive) : '（还没选副本）',
      last,
      busy,
    };
  }

  /** 拼这一轮的判断题。ocr 可选（vision.look 读到的字），给模型多一条线索。 */
  async function prompt({ ocr = '' } = {}) {
    if (!runtime.bossId) return '';
    const a = await load(runtime.bossId);
    return a ? buildJudgePrompt(a, { ocr }) : '';
  }

  /**
   * 消化模型这一轮的回答。命中且过门控就返回该 cue；否则 null。
   * 调用方负责播报 cue.say —— 本模块不碰 TTS。
   */
  /** 门控 + 记录「上次喊了什么」。DBM 规则路径与模型路径共用，避免两条线各自记状态。 */
  function commitCue(cue) {
    if (!runtime.watching || !cue) return null;
    const t = now();
    if (!shouldAnnounce({ cue, now: t, last, minGapMs: runtime.minGapMs })) return null;
    last = { cueId: cue.id, at: t };
    return cue;
  }

  async function decide({ answer, ocr = '' } = {}) {
    if (!runtime.watching || !runtime.bossId) return null;
    const a = await load(runtime.bossId);
    if (!a) return null;
    const cue = parseJudgement(answer, a.cues);
    if (!cue) return null;
    return commitCue(cue);
  }

  function beginTick() {
    if (busy) return false;
    busy = true;
    return true;
  }
  function endTick() { busy = false; }

  async function clear(boss) {
    const id = slug(boss);
    const a = await load(id);
    if (!a) return { ok: false, error: '没有这个副本档案' };
    await unlink(fileFor(id)).catch(() => {});
    if (runtime.bossId === id) {
      runtime.bossId = '';
      runtime.watching = false;
      last = null;
      await writeJson(activePath, runtime).catch(() => {});
    }
    return { ok: true, name: a.name };
  }

  return {
    load, save, list, addCue, removeCue, setActive, restore, view, prompt, decide, commitCue,
    beginTick, endTick, clear,
    get runtime() { return { ...runtime }; },
    get last() { return last ? { ...last } : null; },
    fileFor,
  };
}
