// 灵溪装机 · 静态验收（2026-12-02 最小版）
//
// 只查文档层，不连服务（运行时验收留给后面的 verify.ps1）：
//   1. 源码/配置里没有残留的 I:\desk-companion 绝对路径
//   2. private/ 八个密钥模板都在
//   3. config/hub.json 里没有 {{占位符}} 没填
//   4. data/personality/current.md 里没有 {{称呼}} 没填
//   5. 不能有真实密钥值混进包里（扫描常见 key 前缀）
//
// 用法：node installer/scripts/verify.mjs --dir D:\lingxi
import fs from 'node:fs';
import path from 'node:path';

const argv = process.argv.slice(2);
const arg = (k, d = '') => { const i = argv.indexOf(k); return i >= 0 ? (argv[i + 1] ?? '') : d; };
const ROOT = path.resolve(arg('--dir'));
if (!ROOT || !fs.existsSync(ROOT)) { console.error('用法：node verify.mjs --dir <项目目录>'); process.exit(2); }

const fails = [];
const ok = (c, m) => console.log(`${c ? '✅' : '❌'} ${m}`) || (c ? 0 : fails.push(m));

// 1. 残留绝对路径（跟 relocate.mjs 同一套扫描范围）
const EXT = new Set(['.js', '.mjs', '.cjs', '.json', '.py', '.cmd', '.bat', '.ps1', '.vbs', '.txt', '.md', '.html', '.css']);
const SKIP = new Set(['node_modules', 'vendor', '.git', 'data', 'logs', 'downloads', 'backups', 'startup-backup', '__pycache__', '.venv', 'venv', 'site-packages', 'Scripts', 'installer']);
const leaked = [];
const walk = (d) => {
  for (const e of fs.readdirSync(d, { withFileTypes: true })) {
    const full = path.join(d, e.name);
    if (e.isDirectory()) { if (!SKIP.has(e.name)) walk(full); }
    else if (e.isFile() && EXT.has(path.extname(e.name).toLowerCase())) {
      try {
        const t = fs.readFileSync(full, 'utf8');
        if (/I:[\\/]desk-companion/i.test(t)) leaked.push(path.relative(ROOT, full));
      } catch { /* 二进制/py 编码问题跳过 */ }
    }
  }
};
walk(ROOT);
ok(leaked.length === 0, `路径重写：${leaked.length ? `残留 ${leaked.slice(0, 8).join(', ')}` : '无 I:\\desk-companion 残留'}`);

// 2. 密钥模板
const KEY_FILES = ['openai-token.txt', 'dsh-token.txt', 'deepseek-key.txt', 'ark-key.txt', 'glm-key.txt', 'qq-token.txt', 'astrbot-pass.txt', 'group.txt'];
const missing = KEY_FILES.filter((f) => !fs.existsSync(path.join(ROOT, 'private', f)));
ok(missing.length === 0, `密钥模板：${missing.length ? `缺 ${missing.join(', ')}` : `${KEY_FILES.length} 个都在`}`);

// 3. hub.json 占位符
const hubPath = path.join(ROOT, 'config/hub.json');
let hub = '';
try { hub = fs.readFileSync(hubPath, 'utf8'); } catch { /* 下面 ok 会报 */ }
ok(!!hub && !/{{QQ号}}|{{群号}}/.test(hub), '配置占位符：QQ号/群号都已填');
let hubJson = null;
try { hubJson = JSON.parse(hub); } catch (e) { /* 下面报 */ }
ok(!!hubJson, 'config/hub.json 是合法 JSON');

// 4. 人设占位符
const personaPath = path.join(ROOT, 'data/personality/current.md');
let persona = '';
try { persona = fs.readFileSync(personaPath, 'utf8'); } catch { /* 下面报 */ }
ok(!!persona && !/{{称呼}}/.test(persona), '人设占位符：称呼已填');

// 5. 密钥泄漏扫描（只看模板文件是不是带真值；key 本身从不打印）
const suspicious = [];
for (const f of KEY_FILES) {
  const p = path.join(ROOT, 'private', f);
  if (!fs.existsSync(p)) continue;
  const t = fs.readFileSync(p, 'utf8');
  if (/sk-[A-Za-z0-9]{16,}|Bearer\s+[A-Za-z0-9._-]{20,}/.test(t) && f !== 'group.txt') suspicious.push(f);
}
ok(suspicious.length === 0, `密钥泄漏：${suspicious.length ? `疑似真值 ${suspicious.join(', ')}（请到 private/ 里核对）` : '模板里没有 key 真值'}`);

console.log(`\n${fails.length ? `❌ ${fails.length} 项没过` : '✅ 全部通过'}`);
process.exitCode = fails.length ? 1 : 0;
