// 本地游戏辅助脚本开关（2026-12-03 16:00）
//
// 把用户自己的两个 .pyw 脚本挂进灵溪「其他」面板：
//   - 摇曳游戏窗口：I:\摇曳游戏窗口.pyw（同目录 .exe 版也认）
//   - 按键连发-摇曳：用户指定的桌面那份（OneDrive\桌面）
//
// 这两个脚本启动时都会 UAC 自我提权，原进程退出、提权后的新进程 PID 都不一样，
// 所以「是否在运行」一律按命令行匹配脚本路径，不信任 spawn 返回的 PID。
// 停止必须提权执行 taskkill（不带 /F → 发 WM_CLOSE，脚本才能干净退出：
// 按键连发会写回内嵌设置、摇曳会还原改过的窗口），会弹一次 UAC。
//
// 本文件只放可单测的纯逻辑 + 命令构造，真正的 spawn / 扫描在 shell/main.js。

import path from 'node:path';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

// 2026-12-03 17:12：为分发做路径路由。
// 两个 .pyw 已收进灵溪自己的 tools/game-scripts/，和本体一起走 installer/relocate.mjs
// 重写安装目录；不再引用 I:\ 或 OneDrive 桌面这种只存在于本机的路径。
const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(__dirname, '..');
export const GAME_SCRIPT_DIR = path.join(REPO_ROOT, 'tools', 'game-scripts');

// 唯一入口表：UI 的 id、显示名、启动路径、进程命令行特征都在这里，别在别处再写一份。
export const GAME_SCRIPTS = [
  {
    id: 'yaoye',
    label: '摇曳游戏窗口',
    file: path.join(GAME_SCRIPT_DIR, '摇曳游戏窗口.pyw'),
    tokens: ['摇曳游戏窗口.pyw', '摇曳游戏窗口.exe'],
  },
  {
    id: 'keyflood',
    label: '按键连发',
    file: path.join(GAME_SCRIPT_DIR, '按键连发-摇曳.pyw'),
    tokens: ['按键连发-摇曳.pyw'],
  },
];

// 自动探测 pythonw.exe：不写死本机 Python 路径，别人机器上装了 Python 3 就能用。
// 顺序：%LOCALAPPDATA%\Programs\Python\Python3xx → PATH → 老机器兜底。
export function resolvePythonw() {
  const candidates = [];
  const local = process.env.LOCALAPPDATA;
  if (local) {
    for (const v of ['313', '312', '311', '310', '39', '38']) {
      candidates.push(path.join(local, 'Programs', 'Python', `Python${v}`, 'pythonw.exe'));
    }
  }
  for (const dir of String(process.env.PATH || '').split(path.delimiter)) {
    if (dir) candidates.push(path.join(dir, 'pythonw.exe'));
  }
  candidates.push('C:\\Users\\<用户名>\\AppData\\Local\\Programs\\Python\\Python313\\pythonw.exe');
  for (const p of candidates) {
    try { if (existsSync(p)) return p; } catch { /* 路径无效，跳过 */ }
  }
  return null;
}

// 显式用 pythonw.exe，不依赖 .pyw 文件关联；.pyw 本身也不弹控制台。
export const PYTHONW = resolvePythonw() || 'pythonw.exe';

// 扫描命令不写中文：中文路径在 JS 侧匹配，避免命令行编码在 PowerShell 里被改坏。
export const SCAN_COMMAND = 'Get-CimInstance Win32_Process | Select-Object ProcessId,CommandLine | ConvertTo-Json -Compress';

// Win32_Process 的 JSON（单条时 ConvertTo-Json 给对象而非数组）→ [{pid, cmd}]
export function parseProcessRows(raw) {
  let data;
  try { data = JSON.parse(String(raw || '').trim() || '[]'); } catch { return []; }
  if (!Array.isArray(data)) data = [data];
  const out = [];
  for (const row of data) {
    const pid = Number(row?.ProcessId);
    if (!Number.isFinite(pid) || pid <= 0) continue;
    out.push({ pid, cmd: String(row?.CommandLine ?? '') });
  }
  return out;
}

// 命令行含任一 token 才算这个脚本的实例；注意区分「摇曳游戏窗口.pyw」与别的同名前缀。
export function matchScript(cmd, script) {
  const s = String(cmd ?? '');
  return (script?.tokens ?? []).some((t) => s.includes(t));
}

export function pidsFor(rows, script) {
  return (rows ?? []).filter((r) => matchScript(r.cmd, script)).map((r) => r.pid);
}

export function buildStatus(rows) {
  const out = {};
  for (const s of GAME_SCRIPTS) {
    const pids = pidsFor(rows, s);
    out[s.id] = { running: pids.length > 0, pids };
  }
  return out;
}

// 「其他」行右侧显示值 + metric value，同一份文案。
export function statusValue(st) { return st?.running ? '运行中' : '未运行'; }

// 启动参数：cwd 放脚本所在目录（摇曳的 json 配置就按 __file__ 旁边找）。
export function launchSpec(script) {
  if (PYTHONW === 'pythonw.exe') {
    throw new Error('没找到 Python 3 的 pythonw.exe，请先装 Python 3 并勾选 Add Python to PATH');
  }
  return {
    cmd: PYTHONW,
    args: [script.file],
    opts: { cwd: GAME_SCRIPT_DIR, windowsHide: true, detached: true },
  };
}

// 停止：提权跑 taskkill，不带 /F（发 WM_CLOSE 走脚本自己的 close/on_closing）。
// pid 来自我们自己的扫描结果（数字），不拼 UI 传来的任意字符串。
export function buildStopCommand(pid) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0) throw new Error('PID 不对');
  return `Start-Process -FilePath 'taskkill.exe' -ArgumentList '/PID', '${n}' -Verb RunAs -Wait -WindowStyle Hidden`;
}

export function metricId(id) { return `gameScript.${id}`; }
