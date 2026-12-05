// 2026-12-04：一条命令重生全部灵溪 Archify 图。
//
// 为什么要这个脚本：
//   Archify 的图是冻结快照——候选里钉死 commit revision 和源码证据，HTML 是那一刻的渲染产物。
//   代码改了图不会自己变。跑 `npm run archify:regen` 把 revision 更新到当前 HEAD 再重渲染。
//
// 注意：Archify 的证据校验只看 committed bytes。改动先 commit 再重生，图和源码才对得上；
//       未提交的工作区改动不会成为图里的证据。
//
// CLI 定位优先级：ARCHIFY_CLI 环境变量 > 工作区 .agents/skills/archify/bin/archify.mjs >
//                 项目 .agents/skills/archify/bin/archify.mjs。没有就报明确错误。
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync, existsSync, statSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const GALLERY = path.join(ROOT, 'docs', 'archify-gallery', 'lingxi');

function findCli() {
  if (process.env.ARCHIFY_CLI && existsSync(process.env.ARCHIFY_CLI)) return process.env.ARCHIFY_CLI;
  const home = process.env.USERPROFILE || process.env.HOME || '';
  const tail = path.join('.agents', 'skills', 'archify', 'bin', 'archify.mjs');
  const candidates = [
    path.join(ROOT, '.agents', 'skills', 'archify', 'bin', 'archify.mjs'),  // 随项目分发
    path.join(home, '.agents', 'skills', 'archify', 'bin', 'archify.mjs'),
  ];
  // 扫 ~/WorkBuddy/<session>/.agents/... —— WorkBuddy 会话目录带时间戳，不能写死
  const wb = path.join(home, 'WorkBuddy');
  if (existsSync(wb)) {
    for (const d of readdirSync(wb)) {
      const c = path.join(wb, d, tail);
      if (existsSync(c)) candidates.push(c);
    }
  }
  for (const c of candidates) if (existsSync(c)) return c;
  throw new Error('找不到 Archify CLI。设 ARCHIFY_CLI=<archify.mjs 绝对路径> 后重跑。');
}

const CLI = findCli();
const REVISION = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: ROOT, encoding: 'utf8' }).trim();

// 9 张新生成的图（architecture.html 是 archify 全流程单独生成的 963K 运行时架构图，
// 不在本脚本范围；它的重生走 archify 官方 start/finalize 流程）。
const TYPES = ['tree', 'lifecycle', 'sequence', 'dataflow', 'workflow', 'erd', 'class', 'waterfall', 'timeline'];

console.log(`Archify CLI : ${CLI}`);
console.log(`钉到 commit : ${REVISION}`);
console.log(`输出目录   : ${GALLERY}\n`);

let failed = 0;
for (const type of TYPES) {
  const candPath = path.join(GALLERY, `${type}.json`);
  const outPath = path.join(GALLERY, `${type}.html`);
  if (!existsSync(candPath)) { console.log(`❌ ${type}: 缺候选 ${candPath}`); failed++; continue; }
  try {
    const json = JSON.parse(readFileSync(candPath, 'utf8'));
    // 把证据钉到当前 HEAD，避免图指向旧 commit
    if (json.meta?.repository) json.meta.repository.revision = REVISION;
    json.meta = json.meta || {};
    json.meta.output = `docs/archify-gallery/lingxi/${type}.html`;
    writeFileSync(candPath, JSON.stringify(json, null, 2) + '\n', 'utf8');

    execFileSync(process.execPath, [CLI, 'render', type, candPath, outPath, '--repo-root', ROOT], {
      cwd: ROOT, encoding: 'utf8', stdio: 'pipe',
    });
    const size = statSync(outPath).size;
    if (size < 100_000) throw new Error(`输出只有 ${size} 字节，疑似渲染失败`);
    console.log(`✅ ${type.padEnd(11)} ${(size / 1024).toFixed(0)}KB`);
  } catch (e) {
    console.log(`❌ ${type.padEnd(11)} ${String(e?.message ?? e).slice(0, 200)}`);
    failed++;
  }
}

console.log(`\n完成：${TYPES.length - failed}/${TYPES.length} 张成功。`);
if (failed) {
  console.log('提示：render 报 schema 错时，多为源码变更导致证据失效，需人工核对候选里的 sources。');
  process.exitCode = 1;
}
