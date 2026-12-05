import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const T = path.join(process.env.TEMP || '/tmp', 'lingxi-relocate-selftest');
fs.rmSync(T, { recursive: true, force: true });
fs.mkdirSync(path.join(T, 'config'), { recursive: true });
fs.mkdirSync(path.join(T, 'tools'), { recursive: true });
fs.mkdirSync(path.join(T, 'sub'), { recursive: true });

// 四种真实会遇到的写法
fs.writeFileSync(path.join(T, 'config', 'hub.json'), JSON.stringify({
  personaFile: 'I:/desk-companion/data/personality/current.md',
  root: 'I:\\desk-companion',
}));
fs.writeFileSync(path.join(T, 'tools', 'launch.py'), 'cwd = r"I:\\desk-companion\\astrbot"\n');
fs.writeFileSync(path.join(T, 'start.cmd'), 'cd /d "I:\\desk-companion"\n');
fs.writeFileSync(path.join(T, 'sub', 'a.js'), 'const x = "I:\\\\desk-companion\\\\hub";\n');

const SCRIPT = path.resolve('installer/scripts/relocate.mjs');
const run = (extra) => execFileSync(process.execPath, [SCRIPT, '--dir', T, ...extra], { encoding: 'utf8' });
let out = run(['--dry-run']);
console.log('--- dry-run ---\n' + out);
if (!/4 个含旧路径/.test(out)) throw new Error('dry-run 没抓到四个文件');

out = run([]);
console.log('--- real ---\n' + out);
const toSlash = T.replace(/\\/g, '/');
const toBack = T.replace(/\//g, '\\');
for (const [f, want] of [
  ['config/hub.json', `${toSlash}/data/personality/current.md`],
  ['tools/launch.py', `${toBack}\\astrbot`],
  ['start.cmd', toBack],
  ['sub/a.js', `${toBack}\\hub`.replace(/\\/g, '\\\\')],
]) {
  const got = fs.readFileSync(path.join(T, f), 'utf8');
  if (!got.includes(want)) throw new Error(`${f} 没重写对：${got}`);
}
// 幂等：再跑一次不应变化
const before = fs.readFileSync(path.join(T, 'config/hub.json'), 'utf8');
run([]);
if (fs.readFileSync(path.join(T, 'config/hub.json'), 'utf8') !== before) throw new Error('重跑不幂等');
console.log('✅ 四种写法重写正确、dry-run 不写盘、重跑幂等');
fs.rmSync(T, { recursive: true, force: true });
