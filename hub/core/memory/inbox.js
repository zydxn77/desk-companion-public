// 记忆归一 · 外部 Agent 投递箱（2026-12-03）
//
// 用途：别的 agent 按 docs/灵溪记忆归一-外部Agent生成规范.md 生成一个 md，
// 丢进 data/brain/inbox/，中枢定时扫一次，按稳定 id 幂等并入 memory.jsonl。
//
// 边界：
//   · JSONL 仍是唯一真相源；inbox 里的 md 只是输入，导入成功后移到 processed/，
//     失败/写坏的留在原地等下次重试，绝不删。
//   · 写盘前先备份 memory.jsonl；同一个文件里重复条目按 id 去重，跨文件也去重。
//   · 只认 .md 普通文件；.tmp/.part/隐藏文件不动（避免读半个文件）。
//   · 全链路只读 + 追加，不重写别人的 md，不碰 DSH 手写长期记忆。

import { readFile, readdir, rename, copyFile, mkdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { store } from '../../store/index.js';
import { planImport } from './unify.js';

export const INBOX_DIR = 'inbox';
export const PROCESSED_DIR = 'processed';
const TS = () => new Date().toISOString().replace(/[:.]/g, '-');

function pathsFor(memoryDir) {
  const base = String(memoryDir ?? '');
  return {
    memoryFile: path.join(base, 'memory.jsonl'),
    inboxDir: path.join(base, INBOX_DIR),
    processedDir: path.join(base, INBOX_DIR, PROCESSED_DIR),
  };
}

async function listMd(dir) {
  try {
    const items = await readdir(dir, { withFileTypes: true });
    const out = [];
    for (const it of items) {
      const name = it.name;
      if (!it.isFile() || !name.toLowerCase().endsWith('.md')) continue;
      if (name.startsWith('.') || /\.tmp$|\.part$/i.test(name)) continue;
      out.push(name);
    }
    return out.sort();
  } catch (err) {
    if (err?.code === 'ENOENT') return [];
    throw err;
  }
}

async function readTextIfExists(file) {
  try { return await readFile(file, 'utf8'); } catch (err) {
    if (err?.code === 'ENOENT') return null;
    throw err;
  }
}

async function exists(file) {
  try { await stat(file); return true; } catch { return false; }
}

/**
 * 扫投递箱并把新条目并入 memory.jsonl。
 * @returns {{files:number, total:number, imported:number, skipped:number, archived:string[], errors:{file:string,error:string}[], backup:string|null}}
 */
export async function importInbox({ memoryDir, now = Date.now(), log = null } = {}) {
  const { memoryFile, inboxDir, processedDir } = pathsFor(memoryDir);
  const result = {
    files: 0, total: 0, imported: 0, skipped: 0,
    archived: [], errors: [], backup: null,
  };
  const names = await listMd(inboxDir);
  if (!names.length) return result;

  await mkdir(processedDir, { recursive: true });
  const have = new Set((await store.readJsonl(memoryFile)).map((r) => String(r.id)));
  let backedUp = false;

  for (const name of names) {
    const file = path.join(inboxDir, name);
    try {
      const md = await readTextIfExists(file);
      if (md == null) continue;
      result.files += 1;
      // evidence 里带文件名，事后能追到是哪个 agent 投的；id 不含文件名，跨 agent 同内容仍去重。
      const plan = planImport(md, have, { now, refPrefix: name });
      result.total += plan.total;
      result.skipped += plan.skipped;
      if (plan.rows.length) {
        if (!backedUp && await exists(memoryFile)) {
          result.backup = `${memoryFile}.bak-inbox-${TS()}`;
          await copyFile(memoryFile, result.backup);
          backedUp = true;
        }
        for (const row of plan.rows) {
          await store.appendJsonl(memoryFile, row);
          have.add(String(row.id));   // 同批次后面的文件不能重复写同一条
        }
        result.imported += plan.rows.length;
      }
      const dest = path.join(processedDir, `${TS()}-${name}`);
      await rename(file, dest);
      result.archived.push(dest);
      log?.info?.('memory', `投递箱已导入 ${name}：新增 ${plan.rows.length} 条，跳过 ${plan.skipped} 条`);
    } catch (err) {
      const error = String(err?.message ?? err);
      result.errors.push({ file: name, error });
      log?.warn?.('memory', `投递箱导入失败 ${name}：${error}`);
    }
  }
  return result;
}

/** 供 status 用：只看有多少待导入，不写盘。 */
export async function describeInbox({ memoryDir } = {}) {
  const { memoryFile, inboxDir, processedDir } = pathsFor(memoryDir);
  const names = await listMd(inboxDir);
  const have = new Set((await store.readJsonl(memoryFile)).map((r) => String(r.id)));
  let pending = 0;
  let total = 0;
  for (const name of names) {
    const md = await readTextIfExists(path.join(inboxDir, name));
    if (md == null) continue;
    const plan = planImport(md, have, { now: 0 });
    total += plan.total;
    pending += plan.rows.length;
    for (const row of plan.rows) have.add(String(row.id));
  }
  return { files: names.length, total, pending, inboxDir, processedDir };
}
