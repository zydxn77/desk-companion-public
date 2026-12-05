// 2026-11-27：Computer Use Pro 隔离安装 + 接入（P0 → P1）
//
// 用法（在 Python 3.14 的 tar.gz 已下载到 data/.tmp-python314.tar.gz 后）：
//   node tools/install-windows-mcp.mjs --python-archive <tar.gz 路径>
//   node tools/install-windows-mcp.mjs --use-uv          （若 uv 已能装到 3.14）
//
// 只做三件事：解压 Python → 建 venv 装依赖 → 跑 verify.ps1 12 项自检。
// **不改 config/hub.json**：自检通过后按打印的配置片段手工/另行合入，避免半成品配置。
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const vendor = path.join(root, 'vendor', 'windows-computer-use-pro');
const venv = path.join(vendor, '.venv');
const pyExe = path.join(venv, 'Scripts', 'python.exe');

const args = process.argv.slice(2);
// 归档路径按调用时的工作目录解析成绝对路径 —— run() 会把 cwd 切到 vendor
const archiveArg = args.includes('--python-archive') ? args[args.indexOf('--python-archive') + 1] : null;
const archive = archiveArg ? path.resolve(process.cwd(), archiveArg) : null;
const useUv = args.includes('--use-uv');

function run(cmd, cmdArgs, opts = {}) {
  console.log(`\n$ ${cmd} ${cmdArgs.join(' ')}`);
  const r = spawnSync(cmd, cmdArgs, { stdio: 'inherit', cwd: opts.cwd ?? vendor, shell: false });
  if (r.status !== 0) throw new Error(`${cmd} 失败（exit ${r.status}）`);
}

if (!existsSync(vendor)) throw new Error(`服务端目录不存在：${vendor}`);

let localPython = null;
if (!existsSync(pyExe)) {
  if (useUv) {
    run('uv', ['venv', '--python', '3.14', '.venv']);
  } else if (archive && existsSync(archive)) {
    // 归档是 python-build-standalone 的 install_only_stripped tar.gz，
    // 解压后根目录下就有 python.exe（Windows x86_64）。
    const unpackDir = path.join(vendor, '.python314');
    mkdirSync(unpackDir, { recursive: true });
    run('tar', ['-xzf', archive, '-C', unpackDir]);
    localPython = path.join(unpackDir, 'python', 'python.exe');
    if (!existsSync(localPython)) {
      // 有些归档把文件直接放在根
      localPython = path.join(unpackDir, 'python.exe');
    }
    if (!existsSync(localPython)) throw new Error(`归档里找不到 python.exe：${unpackDir}`);
    run(localPython, ['-m', 'venv', venv]);
  } else {
    throw new Error('需要 --use-uv、--python-archive <tar.gz> 或 --python <python.exe>');
  }
}

const python = args.includes('--python') ? args[args.indexOf('--python') + 1] : (localPython ?? pyExe);
if (!existsSync(python)) throw new Error(`Python 不存在：${python}`);

console.log(`\nPython: ${python}`);
run(python, ['--version']);
// 依赖永远装进 venv（不是解压出来的临时解释器）
run('uv', ['pip', 'install', '--python', pyExe, '-r', path.join('server', 'requirements.txt')]);

const verify = path.join(vendor, 'verify.ps1');
if (existsSync(verify)) {
  console.log('\n--- verify.ps1 12 项自检 ---');
  run('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', verify]);
}

console.log(`
===== P0 完成，待人工合入 config/hub.json =====
mcp.servers 追加：
{
  "name": "windows-mcp",
  "command": "${pyExe.replace(/\\/g, '/')}",
  "args": [
    "${path.join(vendor, 'server', 'enhanced_server.py').replace(/\\/g, '/')}",
    "serve",
    "--no-control",
    "--exclude-tools",
    "PowerShell,FileSystem,Registry,Clipboard,Process,Scrape,Notification"
  ],
  "env": {
    "ANONYMIZED_TELEMETRY": "false",
    "WINDOWS_MCP_MERGE_WORD_NODES": "1",
    "WINDOWS_MCP_MAX_TREE_ELEMENTS": "600",
    "WINDOWS_MCP_MAX_IMAGE_WIDTH": "2560",
    "WINDOWS_MCP_MAX_IMAGE_HEIGHT": "1440",
    "WINDOWS_MCP_EXCLUDE_PROCESSES": "electron.exe",
    "PYTHONUTF8": "1"
  },
  "requestTimeoutMs": 90000
}
提醒：data/capability-policy.json 已写 mcp_call:ask，合入配置前就会生效。
`);
