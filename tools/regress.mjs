#!/usr/bin/env node
// 全量回归跑一遍：contract + injections + test/*.test.mjs
//
// 为什么有这个：§23 给的是 PowerShell 一行流，遇错即停只告诉你「哪一条挂了」还要自己回看；
// 这里按文件跑、每个文件收尾一行，最后给汇总表 —— 一刀一回归要跑十几次，省那个来回。
//
// 用法：
//   node tools/regress.mjs              # 全部
//   node tools/regress.mjs permission   # 文件名含 permission 的（可给多个子串）
import { spawnSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const filters = process.argv.slice(2).filter((a) => !a.startsWith('-'));

const targets = [
  'test/contract.mjs',
  'tools/injections.mjs',
  ...readdirSync(path.join(root, 'test'))
    .filter((f) => f.endsWith('.test.mjs'))
    .sort()
    .map((f) => path.join('test', f)),
].filter((rel) => !filters.length || filters.some((f) => rel.toLowerCase().includes(f.toLowerCase())));

const rows = [];
let failed = 0;
const t0 = Date.now();

for (const rel of targets) {
  const started = Date.now();
  const r = spawnSync(process.execPath, [rel], {
    cwd: root,
    encoding: 'utf8',
    timeout: 300_000,
    maxBuffer: 32 * 1024 * 1024,
    env: { ...process.env, NODE_NO_WARNINGS: '1' },
  });
  const ms = Date.now() - started;
  const out = `${r.stdout ?? ''}${r.stderr ?? ''}`;
  const pass = r.status === 0;
  if (!pass) failed += 1;
  // 收尾行：优先取最后一行「N/N 通过」之类
  const tail = out.trim().split(/\r?\n/).filter(Boolean).pop() ?? '';
  rows.push({ rel, pass, ms, tail });
  console.log(`${pass ? '✅' : '❌'} ${rel}  (${(ms / 1000).toFixed(1)}s)  ${tail.slice(0, 80)}`);
  if (!pass) {
    const lines = out.trim().split(/\r?\n/);
    console.log('   ---- 失败输出（末 40 行）----');
    for (const l of lines.slice(-40)) console.log(`   ${l}`);
  }
}

const secs = ((Date.now() - t0) / 1000).toFixed(1);
console.log('');
console.log('──────── 汇总 ────────');
console.log(`共 ${rows.length} 项：通过 ${rows.length - failed}，失败 ${failed}，用时 ${secs}s`);
if (failed) {
  console.log('失败清单：');
  for (const r of rows.filter((x) => !x.pass)) console.log(`  - ${r.rel}`);
}
process.exit(failed ? 1 : 0);
