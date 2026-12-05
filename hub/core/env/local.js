// 本机环境预提交（2026-11-21，思路来自御风的 local_env）
//
// 为什么需要：DSH/中枢跑起来时，环境变量是**启动那一刻的快照**。之后装的工具、
// 后加的 PATH，正在跑的进程永远看不见 —— 于是「明明装了 pnpm，偏说找不到」。
// 这里自己从注册表读 Machine/User 的 Path 并回来，再按白名单挑真要用的工具，
// 压成一小段文本给模型看，省得它一条条命令试探。
//
// 设计：
//   · 探测一次约几百毫秒，结果落 data/env-cache.json；
//   · 指纹 = 合并后的目录哈希 + 命中工具的 路径/大小/修改时间；
//   · 指纹没变就直接用缓存，变了才重探（每 60 秒最多比一次）。

import { execFile } from 'node:child_process';
import { existsSync, statSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';

const TOOLS = [
  'git', 'node', 'npm', 'pnpm', 'yarn', 'python', 'pip', 'uv',
  'rg', 'ffmpeg', 'docker', 'go', 'cargo', 'rustc', 'java', 'cmake', '7z', 'code', 'pwsh', 'bash',
];

const run = (cmd, args, timeout = 8000) => new Promise((resolve) => {
  execFile(cmd, args, { timeout, windowsHide: true }, (err, stdout) => resolve(err ? '' : String(stdout ?? '')));
});

function hashOf(s) {
  return createHash('sha1').update(String(s)).digest('hex').slice(0, 16);
}

// 从注册表取 Machine/User 的 Path（进程 PATH 只是快照，会漏掉新装的东西）
export async function registryPaths() {
  if (process.platform !== 'win32') return [];
  const script = [
    "$m=[Environment]::GetEnvironmentVariable('Path','Machine')",
    "$u=[Environment]::GetEnvironmentVariable('Path','User')",
    "[Console]::Out.Write((($m + ';' + $u)))",
  ].join('; ');
  const out = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], 10_000);
  return String(out).split(';').map((s) => s.trim()).filter(Boolean);
}

export function mergeDirs(...lists) {
  const seen = new Set();
  const out = [];
  for (const list of lists) {
    for (const d of list ?? []) {
      const key = String(d).toLowerCase().replace(/[\\/]+$/, '');
      if (!key || seen.has(key)) continue;
      seen.add(key);
      out.push(String(d));
    }
  }
  return out;
}

// 在目录里找可执行文件（Windows 要试 PATHEXT）
export function findTool(name, dirs, { pathext = ['.exe', '.cmd', '.bat', '.ps1'], exists = existsSync } = {}) {
  for (const dir of dirs) {
    for (const ext of ['', ...pathext]) {
      const file = path.join(dir, `${name}${ext}`);
      try {
        if (exists(file) && statSync(file).isFile()) {
          const st = statSync(file);
          return { name, file, size: st.size, mtimeMs: Math.round(st.mtimeMs) };
        }
      } catch { /* 没权限/没这个文件 */ }
    }
  }
  return null;
}

export function fingerprint(dirs, found) {
  const parts = [dirs.join('|')];
  for (const t of found) parts.push(`${t.name}:${t.file}:${t.size}:${t.mtimeMs}`);
  return hashOf(parts.join('\n'));
}

export function formatEnv(data) {
  const { os, cpu, shell, tools } = data;
  const have = tools.filter((t) => t.version || t.file);
  const miss = tools.filter((t) => !t.file).map((t) => t.name);
  const lines = [];
  lines.push(`本机：${os || 'Windows'}` + (cpu ? ` · ${cpu}` : ''));
  const shellBits = [];
  if (shell?.pwsh) shellBits.push(`pwsh ${shell.pwsh}`);
  if (shell?.ps5) shellBits.push(`PowerShell ${shell.ps5}`);
  if (shell?.bash) shellBits.push('bash 有');
  if (shell?.wsl?.length) shellBits.push(`WSL: ${shell.wsl.join('/')}`);
  if (shellBits.length) lines.push(`shell：${shellBits.join(' · ')}`);
  const lines2 = have.map((t) => (t.version ? `${t.name} ${t.version}` : t.name));
  if (lines2.length) lines.push(`有：${lines2.join(' · ')}`);
  if (miss.length) lines.push(`无：${miss.join(' · ')}`);
  return lines.join('\n');
}

async function probeOs() {
  if (process.platform !== 'win32') return { os: `${process.platform} ${process.getuid?.() ?? ''}`.trim(), cpu: '' };
  const script = [
    '$v=[Environment]::OSVersion.Version',
    "$c=(Get-CimInstance Win32_Processor | Select-Object -First 1 -ExpandProperty Name)",
    "$pw=($PSVersionTable.PSVersion.ToString()); $ed=$PSVersionTable.PSEdition",
    "[Console]::Out.Write(([string]$v.Build) + '|' + [string]$v.Major + '|' + $c + '|' + $pw + '|' + $ed)",
  ].join('; ');
  const out = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], 10_000);
  const [build, major, cpu, pwshVer, psEdition] = String(out).split('|').map((s) => s.trim());
  const b = Number(build) || 0;
  const os = b >= 22000 || Number(major) >= 11 ? `Windows 11 (build ${build})` : `Windows 10 (build ${build})`;
  return { os, cpu: cpu || '', pwsh: psEdition === 'Core' ? pwshVer : '', ps5: psEdition === 'Desktop' ? pwshVer : '' };
}

// 版本号只取第一个像样子的数字串，命令行输出各家格式太杂
async function toolVersion(tool) {
  if (!tool?.file) return '';
  for (const args of [['-v'], ['--version']]) {
    const out = await run(tool.file, args, 2500);
    const m = /(\d+\.\d+(?:\.\d+)?)/.exec(String(out));
    if (m) return m[1];
  }
  return '';
}

async function probeTools(dirs, { exists, versions = true } = {}) {
  const out = [];
  for (const name of TOOLS) {
    out.push(findTool(name, dirs, { exists }) ?? { name, file: '' });
  }
  if (versions) {
    const found = out.filter((t) => t.file);
    await Promise.all(found.map(async (t) => { t.version = await toolVersion(t); }));
  }
  return out;
}

export function createLocalEnv({ cachePath, now = () => Date.now(), minIntervalMs = 60_000, exists } = {}) {
  let memo = null;   // { at, fp, data }

  function readCache() {
    if (!cachePath) return null;
    try { return JSON.parse(readFileSync(cachePath, 'utf8')); } catch { return null; }
  }

  async function build() {
    const regDirs = await registryPaths();
    const dirs = mergeDirs(process.env.PATH?.split(';') ?? [], regDirs);
    const sys = await probeOs();
    const tools = await probeTools(dirs, { exists });
    const fp = fingerprint(dirs, tools.filter((t) => t.file));
    const data = {
      fp,
      at: now(),
      os: sys.os,
      cpu: sys.cpu,
      shell: { pwsh: sys.pwsh, ps5: sys.ps5, bash: dirs.some((d) => exists?.(path.join(d, 'bash.exe')) ?? false), wsl: [] },
      tools: tools.map((t) => ({ name: t.name, file: t.file, version: t.version ?? '' })),
    };
    if (cachePath) {
      try { mkdirSync(path.dirname(cachePath), { recursive: true }); writeFileSync(cachePath, JSON.stringify(data), 'utf8'); } catch { /* 存不下不影响 */ }
    }
    return data;
  }

  async function get({ full = false } = {}) {
    const cached = memo ?? readCache();
    if (cached && now() - cached.at < minIntervalMs) {
      memo = cached;
      return full ? formatEnv(cached) + '\n（缓存）' : formatEnv(cached);
    }
    const data = await build();
    memo = data;
    return formatEnv(data);
  }

  return { get, build, format: formatEnv };
}

export default createLocalEnv;
