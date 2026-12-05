// 灵溪装机 · 路径重写（2026-12-02 最小版）
//
// 把解压后项目里写死的 I:\desk-companion 改成对方实际装的目录。
// 不改源码逻辑，只做一次性文本替换；装机脚本跑一次即可，重复跑幂等。
//
// 用法：
//   node installer/scripts/relocate.mjs --dir D:\lingxi            # 真改
//   node installer/scripts/relocate.mjs --dir D:\lingxi --dry-run  # 只报会改哪些，不写
//   node installer/scripts/relocate.mjs --dir D:\lingxi --from I:\desk-companion
//
// 默认 from = I:\desk-companion（这台机器的原路径）。斜杠两种写法都认：
//   I:\desk-companion  /  I:/desk-companion  /  I:\\desk-companion
// 目标目录用对方给的样子原样写进去（JSON 里保持正斜杠，bat/cmd 里反斜杠）。
//
// 为什么不逐文件列白名单：这台机器上有 30+ 处硬编码，散在 js/mjs/py/cmd/bat/json/vbs。
// 统一按「扩展名 + 排除目录」扫，以后新增文件也不会漏。
import fs from 'node:fs';
import path from 'node:path';

const argv = process.argv.slice(2);
const arg = (k, d = '') => {
  const i = argv.indexOf(k);
  return i >= 0 ? (argv[i + 1] ?? '') : d;
};
const has = (k) => argv.includes(k);

const ROOT = arg('--dir');
if (!ROOT) {
  console.error('用法：node relocate.mjs --dir <目标目录> [--from <原路径>] [--dry-run]');
  process.exit(2);
}
const DRY = has('--dry-run');
const FROM = arg('--from', 'I:\\desk-companion');
const TO = path.resolve(ROOT);

if (!fs.existsSync(TO)) {
  console.error(`目标目录不存在：${TO}`);
  process.exit(2);
}
if (path.resolve(FROM) === TO) {
  console.error('目标和原路径一样，不用重写');
  process.exit(0);
}

// 只扫文本类；二进制（png/wav/zip/exe）一律跳过
const EXT = new Set(['.js', '.mjs', '.cjs', '.json', '.py', '.cmd', '.bat', '.ps1', '.vbs', '.txt', '.md', '.html', '.css', '.yaml', '.yml', '.ini', '.cfg']);
const SKIP_DIR = new Set([
  'node_modules', 'vendor', '.git', 'data', 'logs', 'downloads', 'backups',
  'startup-backup', '__pycache__', '.venv', 'venv', 'site-packages',
  'Scripts', 'tools-dir-backup', 'installer',
]);
// 这些文件名即使扩展名对也不动（测试里故意写死原路径做断言，改了测试就没意义）
const SKIP_FILE = /^test[\\/].*\.test\.mjs$|^genie-startup\.test\.mjs$/;

// from 的三种字面写法 → to 的两种写法。JSON / JS 里用正斜杠更安全（不用双重转义），
// cmd/bat/py 里用反斜杠（跟原本一致，观察对方的直觉也不违和）。
const fromSlash = FROM.replace(/\\/g, '/');
const fromBack = FROM.replace(/\//g, '\\');
const toSlash = TO.replace(/\\/g, '/');
const toBack = TO.replace(/\//g, '\\');

const variants = [
  // 双反斜杠（JS 字符串字面量里常见："I:\\desk-companion"）
  [fromBack.replace(/\\/g, '\\\\'), toBack.replace(/\\/g, '\\\\')],
  [fromSlash.replace(/\//g, '\\/'), toSlash.replace(/\//g, '\\/')],
  [fromBack, toBack],
  [fromSlash, toSlash],
];

function rewrite(text, file) {
  let out = text;
  let n = 0;
  const jsonish = /\.(json|js|mjs|cjs)$/i.test(file);
  for (const [a, b] of variants) {
    const rep = jsonish && b === toBack ? toSlash : b;
    const parts = out.split(a);
    if (parts.length > 1) { n += parts.length - 1; out = parts.join(rep); }
  }
  return { text: out, count: n };
}

const changed = [];
let scanned = 0;

function walk(dir) {
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); }
  catch (e) { console.warn(`  ⚠ 跳不过去的目录 ${dir}: ${e.message}`); return; }
  for (const e of entries) {
    const full = path.join(dir, e.name);
    const rel = path.relative(TO, full).replace(/\\/g, '/');
    if (e.isDirectory()) {
      if (SKIP_DIR.has(e.name)) continue;
      walk(full);
    } else if (e.isFile()) {
      if (!EXT.has(path.extname(e.name).toLowerCase())) continue;
      if (SKIP_FILE.test(rel)) continue;
      scanned++;
      let src;
      try { src = fs.readFileSync(full, 'utf8'); }
      catch { continue; }
      const { text, count } = rewrite(src, rel);
      if (count && text !== src) {
        changed.push({ rel, count });
        if (!DRY) fs.writeFileSync(full, text, 'utf8');
      }
    }
  }
}
walk(TO);

console.log(`扫描 ${scanned} 个文本文件，${changed.length} 个含旧路径：`);
for (const { rel, count } of changed) console.log(`  ${DRY ? '会改' : '已改'} ${rel} (${count} 处)`);
if (!changed.length) console.log('  （没有需要改的）');
console.log(DRY ? '\n[dry-run] 未写任何文件' : `\n完成：${changed.length} 个文件已重写到 ${toBack}`);
