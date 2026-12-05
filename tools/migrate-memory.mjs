// 记忆迁移：facts.jsonl（V1）→ memory.jsonl（V2）
//
// 三条要求（计划 T4.2 的验收）：**备份**、**幂等**、**可回滚**。
//
//   node tools/migrate-memory.mjs                # 迁移 data/brain
//   node tools/migrate-memory.mjs --dir <目录>    # 指定 brain 存储目录
//   node tools/migrate-memory.mjs --dry          # 只报数，不写盘
//
// 做法：
//   1. 先把 facts.jsonl 复制成 facts.jsonl.bak-<时间戳>（按内容哈希判重，同一个文件只留一份）；
//   2. 读老行 → 补成新形状（缺 id 的老行用内容指纹派生稳定 id，所以重复跑不会翻倍）；
//   3. 读已有 memory.jsonl，按 id 去重，只**追加**缺的那几行；
//   4. 追加式写，不做「读-改-写整份」 —— 这样中枢同时在 append 也不会被我们盖掉。
// 前置条件：中枢必须停着（脚本会检查 hub.lock 里的 pid 是否还活着；`--force` 可绕过，但不安全）。
//
// 回滚：**不要直接删 memory.jsonl**。迁移后新记的东西与「硬删墓碑」都在它里面；
// 真要撤销这次迁移，见脚本输出里 rollback 那一段（它会告诉你哪份快照对应哪个时间点、会丢什么）。

import { readFile, copyFile, mkdir, readdir, appendFile } from 'node:fs/promises';
import path from 'node:path';
import { normalizeLegacy } from '../hub/core/memory/index.js';

const argv = process.argv.slice(2);
const arg = (name, def = '') => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : def;
};
const DRY = argv.includes('--dry');
const DIR = path.resolve(arg('dir', path.join(process.cwd(), 'data', 'brain')));

const legacyFile = path.join(DIR, 'facts.jsonl');
const newFile = path.join(DIR, 'memory.jsonl');

async function readJsonl(file) {
  try {
    const raw = await readFile(file, 'utf8');
    return raw.split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
  } catch { return null; }   // null = 文件不存在
}

const legacy = await readJsonl(legacyFile);
if (legacy === null) {
  console.log(JSON.stringify({ ok: true, skipped: true, reason: `${legacyFile} 不存在，没什么可迁的` }, null, 2));
  process.exit(0);
}
const existing = (await readJsonl(newFile)) ?? [];
const have = new Set(existing.map((r) => String(r.id)));
const toAdd = [];
for (const row of legacy) {
  const r = normalizeLegacy(row);
  if (!have.has(r.id)) { toAdd.push(r); have.add(r.id); }
}

// 中枢在跑的时候不能迁：这份脚本是「读—改—写」，而中枢同时在 append/rewrite，
// 中间的写入会被我们的整份 rename 抹掉。所以：
//   - 锁路径不写死 DIR/..（storageDir 可配）：同时看 --lock、DIR/..、DIR 三处；
//   - 锁里 pid 已死 = 崩溃残留，不算「在跑」（否则死锁会一直挡住迁移）；
//   - 写盘前再查一次（检查到 rename 之间中枢可能起来），有活锁就放弃。
function pidAlive(pid) {
  const n = Number(pid);
  if (!Number.isFinite(n) || n <= 0) return false;
  try { process.kill(n, 0); return true; } catch (err) { return err?.code === 'EPERM'; }
}

async function liveLock() {
  const explicit = arg('lock', '');
  const candidates = [
    explicit ? path.resolve(explicit) : null,
    path.join(DIR, '..', 'hub.lock'),
    path.join(DIR, 'hub.lock'),
  ].filter(Boolean);
  for (const file of candidates) {
    let lock = null;
    try { lock = JSON.parse(await readFile(file, 'utf8')); } catch { continue; }
    if (lock && pidAlive(lock.pid)) return { file, lock };
  }
  return null;
}

const running = await liveLock();
const FORCED = argv.includes('--force');
if (running && !DRY && !FORCED) {
  console.log(JSON.stringify({
    ok: false,
    reason: `中枢正在跑（${path.basename(running.file)} pid=${running.lock.pid}），迁移会和它的写入打架：请先关掉桌面/中枢再迁；确实要冒险就加 --force`,
    lock: running.lock,
  }, null, 2));
  process.exit(2);
}

// 备份文件按内容判重：只有「内容一样」才复用旧备份，否则新做一份。
// 以前是「只要目录里有任意 .bak 就复用」——回滚点可能是上一次迁移前的旧快照（复核 #6）。
async function fileHash(file) {
  try {
    const { createHash } = await import('node:crypto');
    return createHash('sha1').update(await readFile(file)).digest('hex');
  } catch { return null; }
}

const legacyHash = await fileHash(legacyFile);
let backup = null;
let memBackup = null;
if (!DRY) {
  await mkdir(DIR, { recursive: true });
  const files = await readdir(DIR).catch(() => []);
  const candidates = files.filter((f) => f.startsWith('facts.jsonl.bak-')).sort().reverse();
  for (const f of candidates) {
    const full = path.join(DIR, f);
    if ((await fileHash(full)) === legacyHash) { backup = full; break; }
  }
  if (!backup) {
    const ts = new Date().toISOString().replace(/[:.]/g, '-');
    backup = path.join(DIR, `facts.jsonl.bak-${ts}`);
    await copyFile(legacyFile, backup);
  }
  // memory.jsonl 也要有备份：它承载迁移后新增的全部记录与墓碑，删了就是全丢（复核 #6）。
  // 只在「这次真的要写」时备份，免得每跑一次 dry 就多一份。
  if (toAdd.length) {
    try {
      const ts = new Date().toISOString().replace(/[:.]/g, '-');
      memBackup = path.join(DIR, `memory.jsonl.bak-${ts}`);
      await copyFile(newFile, memBackup);
    } catch { memBackup = null; }   // 还没有 memory.jsonl
  }
}

if (!DRY && toAdd.length) {
  // 检查到这一步之间中枢可能刚起来：写盘前再查一次活锁（TOCTOU）
  const appeared = await liveLock();
  if (appeared && !FORCED) {
    console.log(JSON.stringify({
      ok: false, reason: `迁移中途发现中枢起来了（pid=${appeared.lock.pid}），这次不写，避免覆盖它的写入`, lock: appeared.lock,
    }, null, 2));
    process.exit(3);
  }
  // 追加式写：只把缺的行补到文件尾，不做「读-改-写整份」。
  // 这样即使中枢在别的时刻 append，我们也不会把它的行盖掉（复核 Phase4-2 #2）。
  // 万一崩溃留下半行，loader 会跳过坏行，下次再跑按 id 补上。
  await appendFile(newFile, toAdd.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');
}

const report = {
  ok: true,
  dry: DRY,
  forced: FORCED && !!running,
  dir: DIR,
  legacy: legacy.length,
  existing: existing.length,
  added: toAdd.length,
  backup: backup ? path.basename(backup) : null,
  // ⚠️ 这份是**迁移前**的 memory.jsonl 快照：它不含本次搬进来的行，也不含迁移之后中枢新记的任何东西。
  memorySnapshot: memBackup ? path.basename(memBackup) : null,
  rollback: [
    '回滚前先停中枢。',
    backup ? `1) 把 ${path.basename(backup)} 还原成 facts.jsonl（只动老文件，不影响新数据）` : '1) 本次没有新建 facts 备份',
    memBackup
      ? `2) 若确实要撤销本次迁移，可把 ${path.basename(memBackup)}（迁移前快照）还原成 memory.jsonl —— 但这会丢掉迁移之后中枢新记的记录与墓碑，硬删过的老记忆也会因此复活；能不回滚就别回滚`
      : '2) 迁移前没有 memory.jsonl；**不要直接删它**（墓碑与迁移后新记的东西都在里面）',
  ].join(' '),
};
console.log(JSON.stringify(report, null, 2));
