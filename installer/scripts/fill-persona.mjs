// 灵溪装机 · 填称呼到人设模板（2026-12-02 最小版）
//
// 装机时问对方「她该怎么称呼你」，把名字填进 persona.template.md 的 {{称呼}} 占位符，
// 然后走项目约定的 propose → promote 流程写进 data/personality/current.md 并同步宿主。
// 只有 promote 成功才算完；失败就停在候选，不硬改正本。
//
// 用法：
//   node installer/scripts/fill-persona.mjs --dir D:\lingxi --name 小明
//   node installer/scripts/fill-persona.mjs --dir D:\lingxi --name 小明 --dry-run
//
// 注意：--name 只接受 1–12 字，禁止换行/花括号/路径分隔符，防止模板注入。
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const argv = process.argv.slice(2);
const arg = (k, d = '') => { const i = argv.indexOf(k); return i >= 0 ? (argv[i + 1] ?? '') : d; };
const ROOT = path.resolve(arg('--dir'));
const NAME = String(arg('--name')).trim();
const DRY = argv.includes('--dry-run');

if (!ROOT || !NAME) {
  console.error('用法：node fill-persona.mjs --dir <项目目录> --name <称呼> [--dry-run]');
  process.exit(2);
}
if (NAME.length < 1 || NAME.length > 12 || /[\r\n{}<>/\\]/.test(NAME)) {
  console.error('称呼要 1–12 字，且不能含换行、花括号、尖括号或路径分隔符');
  process.exit(2);
}

const TPL = path.join(ROOT, 'installer/pack/persona/persona.template.md');
if (!fs.existsSync(TPL)) { console.error(`找不到人设模板：${TPL}`); process.exit(2); }
const tpl = fs.readFileSync(TPL, 'utf8');
const slots = (tpl.match(/{{称呼}}/g) || []).length;
if (!slots) { console.error('模板里没有 {{称呼}} 占位符'); process.exit(2); }
const filled = tpl.replace(/{{称呼}}/g, NAME);

if (DRY) {
  console.log(`[dry-run] 会把 ${slots} 处 {{称呼}} 填成「${NAME}」，走 propose → promote。`);
  console.log(filled.split('\n').filter((l) => l.includes(NAME)).join('\n'));
  process.exit(0);
}

// 候选文件放在 candidates 下，走正规 propose：--text 指向文件，--why 说明来源
const cand = path.join(ROOT, 'data/personality/candidates', `_install-${Date.now()}.md`);
fs.mkdirSync(path.dirname(cand), { recursive: true });
fs.writeFileSync(cand, filled, 'utf8');

const personaTool = path.join(ROOT, 'tools/persona.mjs');
const run = (args) => execFileSync(process.execPath, [personaTool, ...args], { cwd: ROOT, encoding: 'utf8' });

try {
  const proposeOut = run(['propose', '--text', path.relative(ROOT, cand), '--why', `装机：称呼填「${NAME}」`]);
  process.stdout.write(proposeOut);
  // propose 会在 candidates 下生成带时间戳的候选，取最新那个非 _install 前缀的
  const dir = path.dirname(cand);
  const id = fs.readdirSync(dir)
    .filter((f) => f.endsWith('.md') && !f.startsWith('_'))
    .sort()
    .pop()
    ?.replace(/\.md$/, '');
  if (!id) throw new Error('propose 没生成候选，停下不硬改正本');
  const promoteOut = run(['promote', id, '--why', `装机：称呼填「${NAME}」`]);
  process.stdout.write(promoteOut);
  console.log(`\nRESULT persona=ok name=${NAME} slots=${slots}`);
} finally {
  // 临时草稿清掉（promote 已把候选改名成 .promoted.md，_install 草稿可以删）
  try { fs.unlinkSync(cand); } catch { /* 已 renamed 或不存在 */ }
}
