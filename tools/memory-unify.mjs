// 记忆归一 CLI（2026-11-29）
//
//   node tools/memory-unify.mjs status          只看现状，不写盘
//   node tools/memory-unify.mjs import          把 DSH 手写长期记忆导入 memory.jsonl（幂等，先备份）
//   node tools/memory-unify.mjs export          把灵溪自己的记忆导出成 md 标记区（先备份 md）
//   node tools/memory-unify.mjs inbox           手动跑一次外部 Agent 投递箱（中枢平时每 15 秒自动跑）
//   node tools/memory-unify.mjs check <file.md> 外部 Agent 自检：只解析，不写盘
//
// 真相源是 JSONL；md 是导出物 + DSH 的手写输入区。两个方向都不整份覆盖对方：
//   import 只追加新 id 的行；export 只替换末尾的 <!-- lingxi:begin --> 块。
// 默认路径可用环境变量覆盖：LINGXI_MEMORY_DIR / LINGXI_HOST_MEMORY_FILE。

import { readFile, writeFile, copyFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { store } from '../hub/store/index.js';
import {
  planImport, renderExportBlock, mergeExportBlock, parseHostEntries, toMemoryRow,
  MARK_BEGIN, MARK_END, SOURCE_HOST,
} from '../hub/core/memory/unify.js';
import { describeInbox, importInbox } from '../hub/core/memory/inbox.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MEMORY_DIR = process.env.LINGXI_MEMORY_DIR || path.join(ROOT, 'data', 'brain');
const HOST_FILE = process.env.LINGXI_HOST_MEMORY_FILE
  || path.join(process.env.USERPROFILE || '', '.dsh', 'memory', '长期记忆.md');
const MEMORY_FILE = path.join(MEMORY_DIR, 'memory.jsonl');
const ts = () => new Date().toISOString().replace(/[:.]/g, '-');

async function readIfExists(file) {
  try { return await readFile(file, 'utf8'); } catch (err) {
    if (err?.code === 'ENOENT') return null;
    throw err;
  }
}

async function backup(file) {
  const bak = `${file}.bak-unify-${ts()}`;
  await copyFile(file, bak);
  return bak;
}

async function loadIds() {
  const rows = await store.readJsonl(MEMORY_FILE);
  return new Set(rows.map((r) => String(r.id)));
}

async function status() {
  const md = await readIfExists(HOST_FILE);
  const ids = await loadIds();
  const entries = parseHostEntries(md ?? '');
  const pending = entries.filter((e) => !ids.has(e.id));
  const rows = await store.readJsonl(MEMORY_FILE);
  const hostRows = rows.filter((r) => r.source === SOURCE_HOST);
  const ownRows = rows.filter((r) => r.source !== SOURCE_HOST && r.status === 'active');
  console.log(`真相源  ${MEMORY_FILE}`);
  console.log(`  总条目 ${rows.length}；host 来源 ${hostRows.length}；灵溪自己的（active） ${ownRows.length}`);
  console.log(`DSH 文件 ${HOST_FILE}`);
  console.log(`  ${md ? `存在（${md.length} 字）` : '不存在'}；可解析条目 ${entries.length}；未导入 ${pending.length}`);
  console.log(`  灵溪标记区 ${md?.includes(MARK_BEGIN) ? '有' : '无'}`);
  if (pending.length) console.log(`  → node tools/memory-unify.mjs import 可补 ${pending.length} 条`);
  const inbox = await describeInbox({ memoryDir: MEMORY_DIR });
  console.log(`投递箱 ${inbox.inboxDir}`);
  console.log(`  ${inbox.files} 个待处理 md；可解析 ${inbox.total} 条；新增 ${inbox.pending} 条`);
  console.log(`  已归档 ${inbox.processedDir}`);
}

/** 外部 agent 自检：只解析不写盘。 */
async function checkFile(file) {
  if (!file) { console.error('用法：node tools/memory-unify.mjs check <md 文件>'); process.exitCode = 1; return; }
  let md;
  try { md = await readFile(file, 'utf8'); } catch (err) {
    console.error(`读不到 ${file}：${String(err?.message ?? err)}`);
    process.exitCode = 1;
    return;
  }
  const entries = parseHostEntries(md);
  const fact = entries.filter((e) => toMemoryRow(e, { now: 0 }).type === 'fact').length;
  console.log(`文件 ${file}`);
  console.log(`  可导入条目 ${entries.length}（fact ${fact} / event ${entries.length - fact}）`);
  console.log(`  章节 ${[...new Set(entries.map((e) => e.section))].join(' / ') || '（无）'}`);
  const ids = new Set(entries.map((e) => e.id));
  console.log(`  唯一 id ${ids.size}${ids.size === entries.length ? '（幂等 OK）' : '（有重复条目）'}`);
  for (const e of entries.slice(0, 5)) console.log(`  · [${e.date ?? e.section}] ${e.text.slice(0, 60)}`);
  if (!entries.length) process.exitCode = 1;
}

async function importInboxNow() {
  const r = await importInbox({ memoryDir: MEMORY_DIR, log: {
    info: (...a) => console.log(...a), warn: (...a) => console.warn(...a),
  } });
  console.log(`投递箱：处理 ${r.files} 个文件，新增 ${r.imported} 条，跳过 ${r.skipped} 条，归档 ${r.archived.length} 个`);
  if (r.backup) console.log(`备份 ${r.backup}`);
  for (const e of r.errors) console.error(`失败 ${e.file}：${e.error}`);
  if (r.errors.length) process.exitCode = 1;
}

async function importHost() {
  const md = await readIfExists(HOST_FILE);
  if (md == null) { console.log('DSH 长期记忆不存在，跳过'); return; }
  const ids = await loadIds();
  const plan = planImport(md, ids, { now: Date.now() });
  if (!plan.rows.length) {
    console.log(`无新增（已解析 ${plan.total} 条，已存在 ${plan.skipped} 条）`);
    return;
  }
  await mkdir(MEMORY_DIR, { recursive: true });
  const bak = await backup(MEMORY_FILE);
  console.log(`备份 ${bak}`);
  for (const row of plan.rows) await store.appendJsonl(MEMORY_FILE, row);
  console.log(`导入 ${plan.rows.length} 条（已存在 ${plan.skipped} 条跳过）`);
}

async function exportOwn() {
  let md = await readIfExists(HOST_FILE);
  if (md == null) { console.log('DSH 长期记忆不存在，跳过导出'); return; }
  const rows = await store.readJsonl(MEMORY_FILE);
  const block = renderExportBlock(rows);
  const merged = mergeExportBlock(md, block);
  if (merged.text === md) { console.log('导出内容无变化，跳过写盘'); return; }
  const bak = await backup(HOST_FILE);
  console.log(`备份 ${bak}`);
  await writeFile(HOST_FILE, merged.text, 'utf8');
  console.log(`已${merged.appended ? '追加' : '替换'}灵溪标记区（${MARK_BEGIN} … ${MARK_END}）`);
}

const cmd = process.argv[2] || 'status';
if (cmd === 'status') await status();
else if (cmd === 'import') await importHost();
else if (cmd === 'export') await exportOwn();
else if (cmd === 'inbox') await importInboxNow();
else if (cmd === 'check') await checkFile(process.argv[3]);
else { console.error(`未知命令：${cmd}（可用 status / import / export / inbox / check <file>）`); process.exitCode = 1; }
