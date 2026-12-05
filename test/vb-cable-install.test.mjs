// VB-CABLE 安装工具与后端切换契约测试（静态 + 纯函数）。
import { readFileSync } from 'node:fs';
import path from 'node:path';

const inst = readFileSync(path.resolve('tools/install_vb_cable.py'), 'utf8');
const sw = readFileSync(path.resolve('tools/set_team_backend.py'), 'utf8');
const tm = readFileSync(path.resolve('shell/ui/team-mode.js'), 'utf8');
const results = [];
async function check(name, fn) {
  try { await fn(); results.push({ ok: true, name }); }
  catch (err) { results.push({ ok: false, name, error: String(err?.stack ?? err) }); }
}
const ok = (c, w) => { if (!c) throw new Error(w); };

await check('安装工具只用官方直链 + 固定大小 + SHA-256 校验', () => {
  ok(/URL\s*=\s*"https:\/\/download\.vb-audio\.com\/Download_CABLE\/VBCABLE_Driver_Pack45\.zip"/.test(inst), '官方直链');
  ok(/EXPECT_SIZE\s*=\s*1318877/.test(inst), '固定大小');
  ok(/EXPECT_SHA256\s*=\s*"b950e39f01af1d04ea623c8f6d8eb9b6ea5c477c637295fabf20631c85116bfb"/.test(inst), '固定 SHA-256');
  ok(/hashlib\.sha256/.test(inst), '用 sha256 校验');
});

await check('安装/卸载走 runas 提权 + 静默参数，check 不改动系统', () => {
  ok(/ShellExecuteW\(\s*None,\s*"runas"/.test(inst), '提权 runas');
  ok(/ARG_INSTALL\s*=\s*"-i -h"/.test(inst), '安装静默参数');
  ok(/ARG_UNINSTALL\s*=\s*"-u -h"/.test(inst), '卸载静默参数');
  ok(/def check_devices\(\)/.test(inst), '有 check 函数');
  const checkBody = inst.match(/def check_devices\(\):[\s\S]*?\ndef /)?.[0] || '';
  ok(!/ShellExecuteW|run_elevated/.test(checkBody), 'check 不应提权安装');
});

await check('解压防 zip slip：限制文件数/大小/路径越界', () => {
  ok(/MAX_FILES\s*=/.test(inst) && /MAX_TOTAL\s*=/.test(inst), '有数量/大小上限');
  ok(/resolve\(\)/.test(inst) && /startswith\(str\(dest\.resolve\(\)\)/.test(inst), '有路径越界检查');
});

await check('安装工具三种模式互斥，check 只读', () => {
  ok(/add_argument\("--check"/.test(inst), '有 --check');
  ok(/add_argument\("--install"/.test(inst), '有 --install');
  ok(/add_argument\("--uninstall"/.test(inst), '有 --uninstall');
  ok(/add_mutually_exclusive_group\(required=True\)/.test(inst), '模式互斥');
});

await check('切换脚本不写文件，只给 localStorage 指引', () => {
  ok(/localStorage\.setItem\('teamBackend', 'cable'\)/.test(sw), 'cable 切换指引');
  ok(/localStorage\.setItem\('teamBackend', 'vm'\)/.test(sw), 'vm 切换指引');
  ok(!/open\([^)]*,\s*['\"]w['\"]/.test(sw), '不应写文件');
});

await check('team-mode.js 的 CABLE 正则只认 CABLE Input/Output，不含 VAIO/AUX', () => {
  ok(/CABLE_IN_RE\s*=\s*\/\^cable\\s\*input\\b/i.test(tm), 'CABLE Input 正则');
  ok(/CABLE_OUT_RE\s*=\s*\/\^cable\\s\*output\\b/i.test(tm), 'CABLE Output 正则');
  ok(!/cable.*voicemeeter/i.test(tm.match(/CABLE_IN_RE[\s\S]*?CABLE_OUT_RE[^;]*/)?.[0] || ''), 'CABLE 正则不含 voicemeeter');
});

const bad = results.filter((r) => !r.ok);
for (const r of results) console.log(`${r.ok ? '✓' : '✗'} ${r.name}${r.ok ? '' : '\n  ' + r.error}`);
console.log(`\nvb-cable-install: ${results.length - bad.length}/${results.length} 通过`);
if (bad.length) process.exitCode = 1;
