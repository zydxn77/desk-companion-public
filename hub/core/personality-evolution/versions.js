// 人格版本管理 —— V2 T8.8
//
// 人格正本 `data/personality/current.md` 是「她是谁」的本体；`versions/` 里每一份都是它的完整快照。
// 这一层只做三件事：**看、比、回滚**。写入一律原子（tmp → rename），回滚前先给当前版本拍一张快照 ——
// 回滚本身也必须可回滚。
//
// 与 `tools/persona.mjs` 共用同一套文件约定（版本文件名 `<YYYYMMDD-HHMMSS>.md`、日志 `log.jsonl`），
// 所以命令行与这条 API 看到的是同一本账，不是第二套版本库。
//
// 回滚之后会顺手同步到 `~/.dsh/AGENTS.md` 的两段导出区（否则宿主读到的是旧人格）。

import { mkdir, readdir, readFile, rename, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';

const REGIONS = ['persona', 'facts'];

export function makeVersions({ dir, agentsFile = null, now = () => Date.now() } = {}) {
  if (!dir) throw new Error('makeVersions 需要 dir（data/personality）');
  const cur = path.join(dir, 'current.md');
  const versDir = path.join(dir, 'versions');
  const logFile = path.join(dir, 'log.jsonl');
  const agents = agentsFile ?? process.env.LINGXI_AGENTS_FILE ?? path.join(process.env.USERPROFILE || '', '.dsh', 'AGENTS.md');

  const stamp = (ms) => {
    const d = new Date(ms);
    const p = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
  };

  async function writeText(file, text) {
    await mkdir(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    await writeFile(tmp, text, 'utf8');
    await rename(tmp, file);
  }
  async function readText(file) {
    return (await readFile(file, 'utf8')).replace(/^\uFEFF/, '');
  }
  async function log(entry) {
    await mkdir(dir, { recursive: true });
    await writeFile(logFile, `${JSON.stringify({ ts: new Date(now()).toISOString(), ...entry })}\n`, { flag: 'a', encoding: 'utf8' });
  }

  function region(text, name) {
    const lines = String(text).split(/\r?\n/);
    const i = lines.findIndex((l) => l.trim() === `<!-- ${name}:begin -->`);
    const j = lines.findIndex((l) => l.trim() === `<!-- ${name}:end -->`);
    if (i < 0 || j < 0 || j < i) return null;
    return lines.slice(i + 1, j).join('\n').replace(/^\s+/, '').replace(/\s+$/, '');
  }
  function replaceRegion(text, name, body) {
    const lines = String(text).split(/\r?\n/);
    const i = lines.findIndex((l) => l.trim() === `<!-- ${name}:begin -->`);
    const j = lines.findIndex((l) => l.trim() === `<!-- ${name}:end -->`);
    if (i < 0 || j < 0 || j < i) throw new Error(`AGENTS.md 缺少 ${name} 标记区（标记须独占一行）`);
    return [...lines.slice(0, i + 1), ...String(body).replace(/\s+$/, '').split('\n'), ...lines.slice(j)].join('\n');
  }

  async function list() {
    let names = [];
    try { names = await readdir(versDir); } catch { return []; }
    const out = [];
    for (const n of names) {
      if (!n.endsWith('.md')) continue;
      const full = path.join(versDir, n);
      try {
        const s = await stat(full);
        out.push({ name: n.replace(/\.md$/, ''), file: full, bytes: s.size, mtime: s.mtimeMs });
      } catch { /* 忽略 */ }
    }
    return out.sort((a, b) => a.name.localeCompare(b.name));
  }

  async function read(name) {
    const key = String(name ?? '').trim();
    const file = path.join(versDir, `${key}.md`);
    try { return await readText(file); } catch (err) {
      const e = new Error(`没有这个版本：${key}`);
      e.code = 'NO_VERSION';
      throw e;
    }
  }

  async function current() {
    try { return await readText(cur); } catch { return null; }
  }

  // 当前版本拍快照（回滚前 / 人工确认后都可以拍一张）
  async function snapshot({ action = 'snapshot', why = '', traceId = null } = {}) {
    const text = await current();
    if (text == null) {
      const e = new Error('人格正本不存在，不能拍快照');
      e.code = 'NO_CURRENT';
      throw e;
    }
    const name = `${stamp(now())}${action === 'pre-rollback' ? '-pre-rollback' : ''}`;
    const file = path.join(versDir, `${name}.md`);
    await writeText(file, text);
    await log({ action, why, file: path.relative(dir, file).replace(/\\/g, '/'), bytes: text.length, traceId });
    return { name, file, bytes: text.length };
  }

  // 行级比较（够用就行：加/删/改三类）
  function diffText(aText, bText) {
    const a = String(aText ?? '').split(/\r?\n/);
    const b = String(bText ?? '').split(/\r?\n/);
    const setA = new Set(a);
    const setB = new Set(b);
    const added = b.filter((l) => l.trim() && !setA.has(l));
    const removed = a.filter((l) => l.trim() && !setB.has(l));
    return { added, removed, changedLines: added.length + removed.length };
  }

  async function compare(aName, bName) {
    const A = await read(aName);
    const B = await read(bName);
    const d = diffText(A, B);
    return { a: aName, b: bName, ...d };
  }

  // 回滚：先把当前拍下来（pre-rollback），再把目标版本写成正本；随后同步 AGENTS.md
  async function rollback(name, { why = '', traceId = null, syncAgents = true } = {}) {
    const target = await read(name);
    // 先验目标版本：两个标记区都要在。缺标记的版本滚进去，之后 persona.mjs 会直接 die（正本卡死）。
    for (const r of REGIONS) {
      if (region(target, r) == null) {
        const e = new Error(`版本 ${name} 缺少 ${r} 标记区，不能回滚`);
        e.code = 'BAD_VERSION';
        throw e;
      }
    }
    const pre = await snapshot({ action: 'pre-rollback', why: why || `回滚到 ${name} 之前的存档`, traceId });
    await writeText(cur, target);
    let synced = false;
    if (syncAgents) {
      try {
        let agentsText = await readText(agents);
        for (const r of REGIONS) agentsText = replaceRegion(agentsText, r, region(target, r));
        await writeText(agents, agentsText);
        synced = true;
      } catch (err) {
        // 同步失败不回滚正本：正本是权威，导出物可以补跑 sync。
        // 但要留一个待同步标记 —— 否则宿主会一直用旧人格而没人知道。
        try {
          await writeText(path.join(dir, 'pending-sync.json'), JSON.stringify({
            at: now(), version: name, reason: String(err?.message ?? err), traceId,
          }));
        } catch { /* 标记写不进去就只能靠日志 */ }
        await log({ action: 'rollback-sync-failed', to: name, error: String(err?.message ?? err), traceId });
      }
    }
    await log({ action: 'rollback', to: name, pre: pre.name, why, traceId, syncedAgents: synced });
    return { ok: true, to: name, pre: pre.name, syncedAgents: synced };
  }

  return { dir, cur, versDir, list, read, current, snapshot, compare, rollback, log, diffText };
}
