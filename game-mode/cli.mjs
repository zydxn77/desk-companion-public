#!/usr/bin/env node
// 命令行入口：node cli.mjs <action> [--boot] [--json]
import { runAction, ACTIONS } from './index.mjs';

const argv = process.argv.slice(2);
const boot = argv.includes('--boot');
const json = argv.includes('--json');
const name = argv.find((a) => !a.startsWith('--')) || 'status';

if (name === 'help' || name === '--help') {
  console.log('灵溪工作台 · 自包含逻辑模块\n');
  console.log('用法：node cli.mjs <动作> [--boot] [--json]\n');
  for (const a of ACTIONS) console.log(`  ${a.id.padEnd(14)} ${a.label}${a.danger ? '（需确认）' : ''}`);
  console.log('\n  --boot    game-off 用：等中枢起来再装回语音（开机恢复钩子自动带）');
  console.log('  --json    输出 JSON');
  process.exit(0);
}

try {
  const r = await runAction(name, { boot });
  if (json) {
    console.log(JSON.stringify(r, null, 2));
  } else {
    console.log(r.message ?? JSON.stringify(r, null, 2));
    if (r.ok === false && r.error) console.error(`（${r.error}）`);
  }
  process.exit(r.ok === false ? 1 : 0);
} catch (e) {
  console.error('出错：', e?.stack ?? e);
  process.exit(2);
}
