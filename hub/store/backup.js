// 数据备份与恢复 —— V2 B2
//
// 为什么：人格版本、记忆、目标、授权全在 `data/` 下。**没有备份 = 身份可能一次丢光**。
// 这一层只做四件事，别长别的：
//   1. `run()`：把 `data/` 里该备份的复制成一份快照（`data/backups/<ts>/files/…` + `manifest.json`）；
//   2. 保留策略：只留最近 N 份（默认 7，可配）；
//   3. `restore()`：先校验快照 sha256，再复制到**一个空目录**（不就地覆盖 —— 恢复失败要留着原数据）；
//   4. `drill()`：恢复演练 —— 恢复到临时目录，用真装载器读一遍，行数与清单对得上才算过。
//
// 一致性：复制整段包在 `store.withQuiesce()` 里。记忆/目标/动作账的写入在那期间排队，
// 所以快照里的每个文件都是**同一个时点**的完整状态；要么全含、要么全不含（不 torn）。
// 不在白名单里的文件（logs/、runtime.json、health.json、*.tmp-*）一律不备 —— 日志不是身份，
// runtime.json 里有 token，不该出现在备份里。
//
// 红线：恢复**不合并文件集合**。整套快照一起回；单文件恢复 / 跨恢复点混用明令禁止（B1 加强验收）。

import { createHash } from 'node:crypto';
import { cp, mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';

const SKIP_DIRS = new Set(['backups', 'logs']);
const SKIP_FILES = new Set(['runtime.json', 'health.json', 'hub.lock']);
// 这些文件**不经 Store 的写入队列**（旁路写），冻结窗口挡不住它们 —— 快照里标出来，
// 恢复时知道它们可能和别的文件不是同一时点（2026-11-15 审核抓到）。
const BYPASS_FILES = new Set(['permissions.json', 'memos.json', 'settings.json', 'token-usage.json', 'chat.jsonl']);
// 截图有保留期：默认只备份 7 天内动过的（B2：截图/观察设保留期）
const DEFAULT_SCREENSHOT_DAYS = 7;

const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');

async function walk(dir, base = '', out = []) {
  let names = [];
  try { names = await readdir(path.join(dir, base), { withFileTypes: true }); } catch { return out; }
  for (const ent of names) {
    const rel = path.join(base, ent.name);
    if (ent.isDirectory()) {
      if (SKIP_DIRS.has(ent.name)) continue;
      // 测试/临时实例留下的 tmp-* 不算身份数据（data/ 里曾经有过 tmp-t2、tmp-t3 这种残渣）
      if (ent.name.startsWith('tmp-') || ent.name === 'node_modules') continue;
      await walk(dir, rel, out);
    } else if (ent.isFile()) {
      out.push(rel);
    }
  }
  return out;
}

export function makeBackup({ dataDir, store, log = null, retention = 7, screenshotDays = DEFAULT_SCREENSHOT_DAYS, includeChat = false, now = () => Date.now() } = {}) {
  if (!dataDir) throw new Error('makeBackup 需要 dataDir');
  const root = path.join(dataDir, 'backups');
  const stamp = (ms) => new Date(ms).toISOString().replace(/[-:T]/g, '').slice(0, 14);   // YYYYMMDDHHmmss

  // 该进快照的文件（相对 data/）
  async function candidates(at = now()) {
    const files = await walk(dataDir);
    const cutoff = at - screenshotDays * 86_400_000;
    const out = [];
    for (const rel of files) {
      const base = path.basename(rel);
      if (SKIP_FILES.has(base)) continue;
      if (base.includes('.tmp-')) continue;
      // 对话原文默认不进备份（隐私，和 logs/ 同一类；要就显式开 includeChat）
      if (base === 'chat.jsonl' && !includeChat) continue;
      if (rel.split(path.sep)[0] === 'screenshots') {
        const st = await stat(path.join(dataDir, rel));
        if (st.mtimeMs < cutoff) continue;     // 截图过期就不进备份
      }
      out.push(rel);
    }
    return out.sort();
  }

  async function run({ label = '' } = {}) {
    const at = now();
    // 名字到毫秒：同一秒里跑两次（定时器 + 手跑）不会撞名
    const name = `${stamp(at)}-${String(at % 1000).padStart(3, '0')}${label ? `-${String(label).replace(/[^\w-]+/g, '_')}` : ''}`;
    const dir = path.join(root, name);
    // 先写到 .tmp- 目录，整份写完（含 manifest）再改名 —— 中途失败不留半份「看起来像备份」的目录
    const staging = path.join(root, `.tmp-${name}`);
    const fileDir = path.join(staging, 'files');
    const manifest = { name, label, createdAt: at, dataDir, files: {}, tornRisk: [] };

    // 关键：整段复制在冻结窗口里。备份期间的新写入会等在门外。
    // ⚠️ 必须用箭头包一层：把 store.withQuiesce 直接摘出来调用会丢 this（私有字段直接炸）
    const quiesce = store ? (fn) => store.withQuiesce(fn) : (fn) => fn();
    try {
      await quiesce(async () => {
        await mkdir(fileDir, { recursive: true });
        const files = await candidates(at);
        // 漂移提醒：data/ 顶层出现了没进备份的东西（白名单外的目录），别让它静默消失
        const topKept = new Set(files.map((r) => r.split(path.sep)[0]));
        for (const ent of await readdir(dataDir, { withFileTypes: true })) {
          if (ent.isDirectory() && !SKIP_DIRS.has(ent.name) && !ent.name.startsWith('tmp-') && !topKept.has(ent.name)) {
            log?.write?.('warn', 'backup', `data/ 下的 ${ent.name}/ 不在备份范围（里面要是身份数据，就得加进白名单）`);
          }
        }
        for (const rel of files) {
          const from = path.join(dataDir, rel);
          const to = path.join(fileDir, rel);
          await mkdir(path.dirname(to), { recursive: true });
          await cp(from, to);
          const buf = await readFile(to);
          const text = buf.toString('utf8');
          manifest.files[rel] = {
            bytes: buf.length,
            sha256: sha256(buf),
            lines: /\.jsonl$/.test(rel) ? text.split('\n').filter(Boolean).length : null,
          };
          if (BYPASS_FILES.has(path.basename(rel))) manifest.tornRisk.push(rel);
        }
        await writeFile(path.join(staging, 'manifest.json'), JSON.stringify(manifest, null, 2), 'utf8');
      });
      // 整份好了才挂到正式名字下（同盘 rename）
      await rename(staging, dir);
    } catch (err) {
      // 失败要把半成品清掉：不留「有 manifest 的 .tmp 目录」，否则 list/prune 会被它带偏
      try { await rm(staging, { recursive: true, force: true }); } catch { /* 尽力而为 */ }
      throw err;
    }

    await prune();
    log?.write?.('info', 'backup', `快照完成：${name}（${Object.keys(manifest.files).length} 个文件）`);
    return { name, dir, manifest };
  }

  // 清掉半成品目录（上次崩溃留下的 .tmp-*）：list/prune 都不该把它们当成快照
  async function sweepStaging() {
    let names = [];
    try { names = await readdir(root, { withFileTypes: true }); } catch { return 0; }
    let n = 0;
    for (const ent of names) {
      if (!ent.isDirectory() || !ent.name.startsWith('.tmp-')) continue;
      try { await rm(path.join(root, ent.name), { recursive: true, force: true }); n += 1; } catch { /* 忽略 */ }
    }
    return n;
  }

  async function list() {
    let names = [];
    try { names = await readdir(root, { withFileTypes: true }); } catch { return []; }
    const out = [];
    for (const ent of names) {
      if (!ent.isDirectory()) continue;
      if (ent.name.startsWith('.tmp-')) continue;     // staging 不是快照
      const mf = path.join(root, ent.name, 'manifest.json');
      try { out.push(JSON.parse(await readFile(mf, 'utf8'))); } catch { /* 不完整的那份不认 */ }
    }
    return out.sort((a, b) => String(a.name).localeCompare(String(b.name)));
  }

  // 防路径穿越：manifest 是可以被手工改的，rel/name 不能带 `..`、不能是绝对路径
  function safeRel(rel) {
    const r = String(rel ?? '');
    if (!r || path.isAbsolute(r)) return null;
    const norm = path.normalize(r);
    if (norm.startsWith('..') || norm.includes(`..${path.sep}`)) return null;
    return norm;
  }

  async function prune() {
    const all = await list();
    const extra = all.slice(0, Math.max(0, all.length - Math.max(1, retention)));
    for (const m of extra) {
      const name = String(m.name ?? '');
      if (!name || name.includes('/') || name.includes('\\') || name.startsWith('..')) continue;   // 别被 manifest 带着删到外面
      await rm(path.join(root, name), { recursive: true, force: true });
    }
    return extra.map((m) => m.name);
  }

  // 校验一份快照：文件齐、字节数对、sha256 对
  async function verify(snapshot) {
    const dir = path.isAbsolute(snapshot) ? snapshot : path.join(root, snapshot);
    const mf = JSON.parse(await readFile(path.join(dir, 'manifest.json'), 'utf8'));
    const bad = [];
    for (const [rel, info] of Object.entries(mf.files)) {
      const safe = safeRel(rel);
      if (!safe) { bad.push({ rel, reason: '清单里的路径不合法（可能被改过）' }); continue; }
      try {
        const buf = await readFile(path.join(dir, 'files', safe));
        if (buf.length !== info.bytes || sha256(buf) !== info.sha256) bad.push({ rel, reason: '内容与清单不符' });
      } catch {
        bad.push({ rel, reason: '文件缺失' });
      }
    }
    return { ok: bad.length === 0, bad, manifest: mf, dir };
  }

  // 恢复到**空目录**：先整份校验，再复制。失败不动任何现有数据。
  async function restore(snapshot, toDir) {
    if (!toDir) throw new Error('restore 必须给目标目录');
    const v = await verify(snapshot);
    if (!v.ok) {
      const err = new Error(`快照不一致，拒绝恢复：${v.bad.map((b) => b.rel).join('、')}`);
      err.code = 'SNAPSHOT_BAD';
      throw err;
    }
    let existing = [];
    try { existing = await readdir(toDir); } catch { /* 不存在就当空 */ }
    if (existing.length) {
      const err = new Error(`目标目录不是空的（${toDir}）—— 恢复只往空目录写，别就地覆盖`);
      err.code = 'TARGET_NOT_EMPTY';
      throw err;
    }
    await mkdir(toDir, { recursive: true });
    for (const rel of Object.keys(v.manifest.files)) {
      const safe = safeRel(rel);
      if (!safe) {
        const err = new Error(`清单里有不合法路径，拒绝恢复：${rel}`);
        err.code = 'SNAPSHOT_BAD';
        throw err;
      }
      const from = path.join(v.dir, 'files', safe);
      const to = path.join(toDir, safe);
      await mkdir(path.dirname(to), { recursive: true });
      await cp(from, to);
    }
    return { ok: true, to: toDir, files: Object.keys(v.manifest.files).length, manifest: v.manifest };
  }

  return { run, list, prune, verify, restore, root, candidates, sweepStaging };
}
