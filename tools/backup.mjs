#!/usr/bin/env node
// 数据备份 / 恢复 / 演练 —— V2 B2 的命令行入口
//
//   node tools/backup.mjs run [--label 名字]      立刻做一份快照
//   node tools/backup.mjs list                    列出现有快照（按时间）
//   node tools/backup.mjs verify [快照名]          校验一份快照的 sha256/字节数
//   node tools/backup.mjs restore <快照名> --to <空目录>
//   node tools/backup.mjs drill                   恢复演练：备份 → 校验 → 恢复到临时目录 → 真装载器读一遍
//
// 恢复纪律（B1 加强验收）：**整套同一恢复点**。这里只提供「整份快照恢复到空目录」一条路；
// 单文件恢复、跨恢复点拼装一律不做 —— 要人工拼，请自己拿 manifest 里的 sha256 去核。
// 数据目录默认是 data/，可用 HUB_DATA_DIR 指到别处（演练与自检会用它）。
import { mkdtemp, readFile, rm, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Store } from '../hub/store/index.js';
import { makeBackup } from '../hub/store/backup.js';
import { Memory } from '../hub/core/memory/index.js';
import { GoalRepository } from '../hub/core/goal/repository.js';

const root = process.cwd();
const dataDir = process.env.HUB_DATA_DIR ? path.resolve(process.env.HUB_DATA_DIR) : path.join(root, 'data');
const date = new Date().toISOString().slice(0, 10);
const args = process.argv.slice(2);
const cmd = args[0] ?? 'list';
const flag = (name, dflt = '') => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? (args[i + 1] ?? '') : dflt;
};

const store = new Store();
const backup = makeBackup({ dataDir, store, retention: 7, screenshotDays: 7 });

async function drill() {
  const started = Date.now();
  const snap = await backup.run({ label: 'drill' });
  const v = await backup.verify(snap.name);
  if (!v.ok) throw new Error(`快照自检不过：${v.bad.map((b) => b.rel).join('、')}`);

  const tmp = await mkdtemp(path.join(tmpdir(), 'desk-restore-'));
  let loaded = { memory: 0, goals: 0, expectedActive: null };
  try {
    await backup.restore(snap.name, tmp);
    // 真装载器读一遍：能读出条数才算「恢复后可用」，只看文件存在不够
    const memDir = path.join(tmp, 'brain');
    const mem = new Memory(memDir);
    const memCount = await mem.load().catch(() => 0);
    const repo = new GoalRepository(tmp);
    const goalCount = await repo.load().catch(() => 0);
    // 期望的 active 条数从恢复出来的 memory.jsonl 自己数（墓碑与撤回过的不算）
    let expectedActive = null;
    try {
      const rows = (await readFile(path.join(memDir, 'memory.jsonl'), 'utf8')).split('\n').filter(Boolean).map((l) => JSON.parse(l));
      expectedActive = rows.filter((r) => r.status === 'active').length;
    } catch { expectedActive = null; }
    loaded = { memory: memCount, goals: goalCount, expectedActive };
  } finally {
    await rm(tmp, { recursive: true, force: true }).catch(() => {});
  }

  // 行数对账：manifest 记的行数 vs 真装载器读出来的条数
  const mfLines = Object.fromEntries(Object.entries(snap.manifest.files)
    .filter(([rel]) => /\.jsonl$/.test(rel))
    .map(([rel, info]) => [rel, info.lines]));
  const evidence = {
    ts: new Date().toISOString(),
    dataDir,
    snapshot: snap.name,
    files: Object.keys(snap.manifest.files).length,
    integrity: v.ok,
    manifestLines: mfLines,
    loaded,
    ms: Date.now() - started,
    // 硬条件：完整性 + 装载条数与文件里的 active 条数一致（原来是 `loaded.memory >= 0` 恒真，演练必过）
    ok: v.ok && (loaded.expectedActive == null || loaded.memory === loaded.expectedActive),
  };
  const outDir = path.join(root, 'docs', 'evidence', date);
  await mkdir(outDir, { recursive: true });
  const outFile = path.join(outDir, 'backup-restore.json');
  await writeFile(outFile, JSON.stringify(evidence, null, 2), 'utf8');
  console.log(JSON.stringify(evidence, null, 2));
  console.log(`\n恢复演练：${evidence.ok ? '✅ 通过' : '❌ 未通过'} → ${path.relative(root, outFile)}`);
  return evidence.ok;
}
async function main() {
  if (cmd === 'run') {
    // 中枢在跑时，跨进程的 quiesce 不生效：这一份可能是「边写边复制」的快照。
    // 中枢自己每天的定时备份是进程内冻结的，那才是严格一致的；CLI 这条留给停机维护用。
    // 默认**拒跑**（不只是警告）：快照看起来成功、实际不是同一时点，恢复时才出问题最难查。
    try {
      const lock = JSON.parse(await readFile(path.join(dataDir, 'hub.lock'), 'utf8'));
      let alive = false;
      try { process.kill(lock.pid, 0); alive = true; } catch { alive = false; }
      if (alive && !args.includes('--force')) {
        console.error(`[backup] 中枢在跑（pid ${lock.pid}），跨进程冻结不生效，拒绝做快照。`);
        console.error('         要一致性快照请先停中枢；确实要一份「差不多」的，加 --force。');
        return false;
      }
      if (alive) console.warn(`[backup] --force：这份快照不是严格时点一致（中枢 pid ${lock.pid} 在跑）`);
    } catch { /* 没锁文件 = 没在跑 */ }
    const r = await backup.run({ label: flag('label', 'manual') });
    console.log(`快照 ${r.name}：${Object.keys(r.manifest.files).length} 个文件 → ${r.dir}`);
    return true;
  }
  if (cmd === 'list') {
    const all = await backup.list();
    if (!all.length) { console.log('还没有快照。'); return true; }
    for (const m of all) console.log(`${m.name}  ${Object.keys(m.files).length} 个文件  ${new Date(m.createdAt).toLocaleString('zh-CN')}`);
    return true;
  }
  if (cmd === 'verify') {
    const name = args[1] ?? (await backup.list()).at(-1)?.name;
    if (!name) throw new Error('没有可校验的快照');
    const v = await backup.verify(name);
    console.log(v.ok ? `✅ ${name} 校验通过（${Object.keys(v.manifest.files).length} 个文件）` : `❌ ${name} 校验失败：${JSON.stringify(v.bad)}`);
    return v.ok;
  }
  if (cmd === 'restore') {
    const name = args[1];
    const to = flag('to');
    if (!name || !to) throw new Error('用法：restore <快照名> --to <空目录>');
    const r = await backup.restore(name, path.resolve(to));
    console.log(`✅ 已恢复到 ${r.to}（${r.files} 个文件）。注意：这是空目录恢复，换到 data/ 要你自己停中枢后整目录替换。`);
    return true;
  }
  if (cmd === 'drill') return drill();
  console.error(`不认识的命令：${cmd}`);
  return false;
}

main().then((ok) => process.exit(ok ? 0 : 1)).catch((err) => {
  console.error('失败：', err?.message ?? err);
  process.exit(1);
});
