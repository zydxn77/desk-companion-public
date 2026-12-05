#!/usr/bin/env node
// tools/persona.mjs —— 人格的「源」与「导出」（B 方案，2026-11-15 定）
//
//   源    data/personality/current.md      Personality Core 拥有；桌面大脑直接读它
//   导出  ~/.dsh/AGENTS.md 的两段标记区    宿主每个会话注入的就是这段
//
// 为什么反过来：AGENTS.md 一旦是源，人改文件就等于改人格，没有版本也没有批准。
// 现在改人格只有一条路 —— 提候选 → 人工 promote → 生成新版本 → 同步导出。
//
// 用法：
//   node tools/persona.mjs init              从 AGENTS.md 抽出正本，并在其中插标记（一次性）
//   node tools/persona.mjs sync              current.md → AGENTS.md
//   node tools/persona.mjs check             对不对得上（漂移返回 1）
//   node tools/persona.mjs version           看正本版本日期戳
//   node tools/persona.mjs log               版本与候选一览
//   node tools/persona.mjs propose --text <文件|文本> --why "为什么改"
//   node tools/persona.mjs promote <候选id> [--why "..."]
//   node tools/persona.mjs show [persona|facts]
//
// 2026-11-24：补版本 SSOT（借鉴 BaiShou-Next 的 docs/1-AI-Code 版本表）——
//   正本头部带 `> 版本：YYYY-MM-DD`，promote 时自动盖当天；总表在 docs/0-规则索引.md。
//   正本里 persona/facts 两段之间的 `<!-- 风格沿革（不进人格，只留档） -->` 块属于留档，
//   既不是人格也不是事实，但 promote 重建正本时必须原样带回，不能冲掉（历史踩过这个坑）。

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DIR = path.join(ROOT, 'data', 'personality');
const CUR = path.join(DIR, 'current.md');
const VERS = path.join(DIR, 'versions');
const CANDIDATES = path.join(DIR, 'candidates');
const LOG = path.join(DIR, 'log.jsonl');
const AGENTS = process.env.LINGXI_AGENTS_FILE || path.join(process.env.USERPROFILE || '', '.dsh', 'AGENTS.md');

const REGIONS = ['persona', 'facts'];

const args = process.argv.slice(2);
const cmd = args[0] || 'help';
const flag = (name, dflt = '') => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? String(args[i + 1] ?? '') : dflt;
};

function readText(file) {
  return fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
}
function writeText(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, text, 'utf8');
  fs.renameSync(tmp, file);
}
function ts() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}
function log(entry) {
  fs.mkdirSync(DIR, { recursive: true });
  fs.appendFileSync(LOG, `${JSON.stringify({ ts: new Date().toISOString(), ...entry })}\n`, 'utf8');
}
function die(msg) {
  console.error(`[persona] ${msg}`);
  process.exit(1);
}

/** 从一份带标记的文本里取出某一段的正文（不含标记行）。
 *  标记必须**独占一行**才认 —— 正文里提到 `<!-- persona:begin -->` 这种字面量不会被误当成标记。
 */
function region(text, name) {
  const lines = String(text).split(/\r?\n/);
  const i = lines.findIndex((l) => l.trim() === `<!-- ${name}:begin -->`);
  const j = lines.findIndex((l) => l.trim() === `<!-- ${name}:end -->`);
  if (i < 0 || j < 0 || j < i) return null;
  return lines.slice(i + 1, j).join('\n').replace(/^\s+/, '').replace(/\s+$/, '');
}

/** 用它替换 AGENTS.md 里同名标记区。标记缺失就报错，绝不猜位置。 */
function replaceRegion(text, name, body) {
  const lines = String(text).split(/\r?\n/);
  const i = lines.findIndex((l) => l.trim() === `<!-- ${name}:begin -->`);
  const j = lines.findIndex((l) => l.trim() === `<!-- ${name}:end -->`);
  if (i < 0 || j < 0 || j < i) throw new Error(`AGENTS.md 缺少 ${name} 标记区（标记须独占一行）`);
  return [...lines.slice(0, i + 1), ...String(body).replace(/\s+$/, '').split('\n'), ...lines.slice(j)].join('\n');
}

function today() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/** 取正本头部版本戳；没有就返回空串。改这个日期 = 宣告人格结构变了。 */
function versionStamp(text) {
  return />\s*版本：(\d{4}-\d{2}-\d{2})/.exec(String(text ?? ''))?.[1] ?? '';
}

/** 取 persona:end 与 facts:begin 之间的「风格沿革」留档块（含标记行）。
 *  这块不进人格导出，但 promote 重建正本时必须带回 —— 它是语气演变的证据，不是可丢弃的注释。
 */
function historyBlock(text) {
  const lines = String(text ?? '').split(/\r?\n/);
  const i = lines.findIndex((l) => l.trim() === '<!-- persona:end -->');
  const j = lines.findIndex((l) => l.trim() === '<!-- facts:begin -->');
  if (i < 0 || j <= i) return '';
  const mid = lines.slice(i + 1, j).join('\n').trim();
  // 只认带「风格沿革」标记的块；其它夹在中间的东西不擅自保留
  if (!/风格沿革/.test(mid)) return '';
  return mid;
}

function composeCurrent(persona, facts, { version = today(), history = '' } = {}) {
  const parts = [
    '# 人格正本（灵溪）',
    '',
    '> 由 tools/persona.mjs 维护。改这里 = 改她，必须走 propose → promote。',
    '> 桌面大脑直接读本文件；宿主读的是同步到 AGENTS.md 的那两段导出。',
    `> 版本：${version}（日期戳，见 docs/0-规则索引.md）`,
    '',
    '<!-- persona:begin -->',
    persona.trim(),
    '<!-- persona:end -->',
    '',
  ];
  if (history) parts.push(history, '');
  parts.push('<!-- facts:begin -->', facts.trim(), '<!-- facts:end -->', '');
  return parts.join('\n');
}

/** 按标题切出 AGENTS.md 里的原文块（init 用，只跑一次）。 */
function sliceByHeadings(text, fromLine, untilLine) {
  const lines = text.split(/\r?\n/);
  const start = lines.findIndex((l) => l.trim().startsWith(fromLine));
  if (start < 0) die(`AGENTS.md 找不到标题 "${fromLine}"`);
  let end = lines.findIndex((l) => l.trim().startsWith(untilLine));
  if (end < 0) end = lines.length;
  return lines.slice(start, end).join('\n').replace(/\s+$/, '');
}

function snapshot(action, why) {
  fs.mkdirSync(VERS, { recursive: true });
  // 文件名带动作后缀 + 毫秒：同一条命令里 pre-promote 与 promote 几乎必然同秒，
  // 只到秒会把 pre 存档覆盖掉（2026-11-15 审核抓到；手工改过 current.md 再 promote 的那份会丢）。
  const base = `${ts()}-${action}${String(Date.now() % 1000).padStart(3, '0')}`;
  let file = path.join(VERS, `${base}.md`);
  let n = 1;
  while (fs.existsSync(file)) { n += 1; file = path.join(VERS, `${base}-${n}.md`); }
  writeText(file, readText(CUR));
  log({ action, why, file: path.relative(ROOT, file).replace(/\\/g, '/'), bytes: fs.statSync(file).size });
  return file;
}

function cmdSync() {
  if (!fs.existsSync(CUR)) die(`正本不存在：${CUR}（先 init）`);
  const cur = readText(CUR);
  let agents = readText(AGENTS);
  for (const name of REGIONS) {
    const body = region(cur, name);
    if (body == null) die(`正本缺少 ${name} 标记区`);
    agents = replaceRegion(agents, name, body);
  }
  writeText(AGENTS, agents);
  console.log(`[persona] 已同步到 ${AGENTS}`);
}

function cmdInit() {
  if (fs.existsSync(CUR) && !args.includes('--force')) die(`正本已存在：${CUR}（要重建加 --force）`);
  if (fs.existsSync(CUR)) {
    // 正本在、AGENTS 没标记：只补标记并按正本同步
    cmdSync();
    return;
  }
  const agents = readText(AGENTS);
  if (agents.includes('<!-- persona:begin -->')) {
    die('AGENTS.md 里已经有标记，但正本不存在 —— 先手工核对，不要盲目重建');
  }

  const persona = sliceByHeadings(agents, '## 身份', '## 行为准则');
  const facts = sliceByHeadings(agents, '# 必记', '# 长期记忆在哪里');

  const backup = path.join(DIR, `AGENTS.md.bak-${ts()}`);
  writeText(backup, agents);

  // 从后往前插，行号不串
  const lines = agents.split(/\r?\n/);
  const at = (prefix) => {
    const i = lines.findIndex((l) => l.trim().startsWith(prefix));
    if (i < 0) die(`AGENTS.md 找不到 "${prefix}"`);
    return i;
  };
  const inserts = [
    [at('# 长期记忆在哪里'), '<!-- facts:end -->'],
    [at('# 必记'), '<!-- facts:begin -->'],
    [at('## 行为准则'), '<!-- persona:end -->'],
    [at('## 身份'), '<!-- persona:begin -->'],
  ].sort((a, b) => b[0] - a[0]);
  for (const [i, marker] of inserts) lines.splice(i, 0, marker, '');
  writeText(AGENTS, lines.join('\n'));

  writeText(CUR, composeCurrent(persona, facts));
  console.log(`[persona] 已建正本：${CUR}`);
  console.log(`[persona] AGENTS.md 备份：${backup}`);
  snapshot('init', '从 AGENTS.md 抽出初版');
  cmdSync();
}

function cmdCheck() {
  if (!fs.existsSync(CUR)) die(`正本不存在：${CUR}`);
  const cur = readText(CUR);
  const agents = readText(AGENTS);
  let bad = 0;
  for (const name of REGIONS) {
    const a = (region(cur, name) ?? '').trim();
    const b = (region(agents, name) ?? '').trim();
    if (a === b) console.log(`[persona] ${name}: 一致（${a.length} 字）`);
    else {
      bad++;
      console.log(`[persona] ${name}: 漂移！正本 ${a.length} 字 / 导出 ${b.length} 字`);
    }
  }
  const v = versionStamp(cur);
  console.log(`[persona] 版本：${v || '（无日期戳，建议 promote 一次补上）'}`);
  if (!v) { bad++; console.log('[persona] 缺版本戳'); }
  process.exit(bad ? 1 : 0);
}

function cmdVersion() {
  if (!fs.existsSync(CUR)) die(`正本不存在：${CUR}`);
  const v = versionStamp(readText(CUR));
  console.log(v || '(无版本戳)');
}

function cmdPropose() {
  let text = flag('text');
  if (text && fs.existsSync(text)) text = readText(text);
  if (!String(text).trim()) die('要给出主张：--text "<新的人格全文或某一段>"');
  const why = flag('why', '(未写原因)');
  fs.mkdirSync(CANDIDATES, { recursive: true });
  const id = ts();
  const file = path.join(CANDIDATES, `${id}.md`);
  writeText(file, `<!-- why: ${why} -->\n\n${String(text).trim()}\n`);
  log({ action: 'propose', why, candidate: id });
  console.log(`[persona] 候选已存：${id}（还没生效，要 promote 才进正本）`);
}

function cmdPromote() {
  const id = args[1];
  if (!id) die('用法：promote <候选id>');
  const file = path.join(CANDIDATES, `${id}.md`);
  if (!fs.existsSync(file)) die(`没有这个候选：${id}`);
  const raw = readText(file);
  const why = /^<!-- why: (.*) -->/.exec(raw)?.[1] ?? flag('why', '(未写原因)');
  const body = raw.replace(/^<!-- why: .* -->\s*/, '').trim();
  // 从 pre-promote 正本里取版本戳与风格沿革留档：候选往往只写 persona 段，
  // 直接 composeCurrent 会把两段之间的沿革注释冲掉（2026-11-24 补，历史踩过）。
  const old = readText(CUR);
  const keepVersion = versionStamp(old);
  const keepHistory = historyBlock(old);
  let next;
  if (body.includes('<!-- persona:begin -->')) {
    // 候选是整份正本：沿用其版本戳；缺沿革块时从旧正本补回
    next = body;
    if (!historyBlock(next) && keepHistory) {
      next = next.replace('<!-- facts:begin -->', `${keepHistory}\n\n<!-- facts:begin -->`);
    }
    if (!versionStamp(next)) {
      next = next.replace('> 桌面大脑直接读本文件；宿主读的是同步到 AGENTS.md 的那两段导出。',
        `> 桌面大脑直接读本文件；宿主读的是同步到 AGENTS.md 的那两段导出。\n> 版本：${today()}（日期戳，见 docs/0-规则索引.md）`);
    }
  } else {
    next = composeCurrent(body, region(old, 'facts') ?? '', { version: today(), history: keepHistory });
  }
  snapshot('pre-promote', `提升 ${id} 之前`);
  writeText(CUR, next);
  snapshot('promote', why);
  fs.renameSync(file, path.join(CANDIDATES, `${id}.promoted.md`));
  cmdSync();
  console.log(`[persona] ${id} 已提升为正本并同步`);
}

function cmdLog() {
  if (!fs.existsSync(LOG)) return console.log('[persona] 还没有记录');
  for (const line of readText(LOG).split('\n')) {
    if (!line.trim()) continue;
    const e = JSON.parse(line);
    console.log(`${e.ts}  ${String(e.action).padEnd(11)} ${String(e.why || '').slice(0, 40)}`);
  }
}

function cmdShow() {
  const cur = readText(CUR);
  const which = args[1];
  if (which) {
    console.log(region(cur, which) ?? `[persona] 没有 ${which}`);
    return;
  }
  for (const name of REGIONS) console.log(`=== ${name} ===\n${region(cur, name)}\n`);
}

const HELP = `用法：
  node tools/persona.mjs init                    一次：从 AGENTS.md 抽出正本并插标记
  node tools/persona.mjs sync                    current.md → AGENTS.md
  node tools/persona.mjs check                   检查导出是否漂移 + 版本戳在不在（异常退出码 1）
  node tools/persona.mjs version                 看正本版本日期戳
  node tools/persona.mjs propose --text <...> --why "..."
  node tools/persona.mjs promote <候选id>
  node tools/persona.mjs log
  node tools/persona.mjs show [persona|facts]`;

try {
  if (cmd === 'init') cmdInit();
  else if (cmd === 'sync') cmdSync();
  else if (cmd === 'check') cmdCheck();
  else if (cmd === 'version') cmdVersion();
  else if (cmd === 'propose') cmdPropose();
  else if (cmd === 'promote') cmdPromote();
  else if (cmd === 'log') cmdLog();
  else if (cmd === 'show') cmdShow();
  else console.log(HELP);
} catch (err) {
  die(err?.message ?? String(err));
}
