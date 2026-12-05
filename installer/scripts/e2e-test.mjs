// installer 最小版的端到端自测（2026-12-02）
// 在临时目录模拟「解压后的项目」，跑完 relocate → secrets → fill-config → fill-persona → verify，
// 断言每步都过、宿主人格不被污染。
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const ROOT = process.cwd();
const T = path.join(process.env.TEMP || '/tmp', 'lingxi-installer-e2e');
fs.rmSync(T, { recursive: true, force: true });
for (const d of ['hub', 'shell/ui', 'config', 'tools', 'data/personality/candidates',
  'data/personality/snapshots', 'data/personality/history', 'private',
  'installer/pack/persona', 'installer/pack/config', 'installer/scripts', 'docs']) {
  fs.mkdirSync(path.join(T, d), { recursive: true });
}
const cp = (a, b) => fs.copyFileSync(path.join(ROOT, a), path.join(T, b));
cp('hub/index.js', 'hub/index.js');
cp('shell/ui/index.html', 'shell/ui/index.html');
cp('config/hub.json', 'config/hub.json');
cp('data/personality/current.md', 'data/personality/current.md');
cp('tools/persona.mjs', 'tools/persona.mjs');
cp('installer/pack/persona/persona.template.md', 'installer/pack/persona/persona.template.md');
cp('installer/pack/config/hub.template.json', 'installer/pack/config/hub.template.json');
for (const f of ['relocate.mjs', 'fill-config.mjs', 'fill-persona.mjs', 'verify.mjs']) {
  cp(`installer/scripts/${f}`, `installer/scripts/${f}`);
}
// 假宿主文件（persona 会同步到这里，绝不能碰真实的 ~/.dsh/AGENTS.md）
const tpl = fs.readFileSync(path.join(T, 'installer/pack/persona/persona.template.md'), 'utf8');
const p = tpl.match(/<!-- persona:begin -->([\s\S]*?)<!-- persona:end -->/)[1];
const f = tpl.match(/<!-- facts:begin -->([\s\S]*?)<!-- facts:end -->/)[1];
const agentHost = path.join(T, 'AGENTS.md');
fs.writeFileSync(agentHost, `# 假宿主\n\n<!-- persona:begin -->\n${p}<!-- persona:end -->\n\n<!-- facts:begin -->\n${f}<!-- facts:end -->\n`);

const node = (script, args, env = {}) => execFileSync(process.execPath,
  [path.join(T, 'installer/scripts', script), ...args],
  { cwd: T, encoding: 'utf8', env: { ...process.env, ...env } });

// 1. 配置填充（必须先用模板覆盖 config/hub.json，路径重写才能收拾模板里的旧路径）
const cfgOut = node('fill-config.mjs', ['--dir', T, '--qq', '123456789', '--group', '']);
if (!/RESULT config=ok/.test(cfgOut)) throw new Error('配置填充失败');
// 2. 人设填充（宿主重定向）
const personaOut = node('fill-persona.mjs', ['--dir', T, '--name', '测试称呼'], { LINGXI_AGENTS_FILE: agentHost });
if (!/RESULT persona=ok/.test(personaOut)) throw new Error('人设填充失败');
if (fs.readFileSync(agentHost, 'utf8').includes('{{称呼}}')) throw new Error('宿主还有占位符');
// 3. 密钥模板：用 node 直接建（secrets.ps1 需要 pwsh，单独测过）
for (const k of ['openai-token.txt', 'dsh-token.txt', 'deepseek-key.txt', 'ark-key.txt',
  'glm-key.txt', 'qq-token.txt', 'astrbot-pass.txt', 'group.txt']) {
  fs.writeFileSync(path.join(T, 'private', k), '# 空模板\r\n');
}
// 4. 路径重写（放最后：配置模板和人设都落盘后再统一扫，避免旧路径被重新带回来）
const relocateOut = node('relocate.mjs', ['--dir', T]);
console.log(relocateOut.trim());
// 5. 验收：此刻应该全绿
const verify = node('verify.mjs', ['--dir', T]);
console.log(verify);
if (!/✅ 全部通过/.test(verify)) throw new Error('验收没过');
// 6. 真实人格没被碰
const real = fs.readFileSync(path.join(ROOT, 'data/personality/current.md'), 'utf8');
if (real.includes('测试称呼') || real.includes('{{称呼}}')) throw new Error('真实人格被污染');

fs.rmSync(T, { recursive: true, force: true });
console.log('✅ 端到端：解压适配全流程通过，真实人格未受影响');
