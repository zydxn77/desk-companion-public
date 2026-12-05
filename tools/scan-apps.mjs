// 扫描本机已安装软件，整理成 desktop.openApp 白名单候选。
//
//   node tools/scan-apps.mjs            # 只预览，不写任何东西
//   node tools/scan-apps.mjs --apply    # 把候选合并进 config/hub.json 的 desktop.apps（先备份）
//   node tools/scan-apps.mjs --json     # 机器可读清单
//
// 为什么需要清洗：注册表 DisplayIcon 很脏 —— 有的指 .ico（不是程序）、有的指卸载器、
// 有的空着、有的路径坏。直接拿它当 cmd 会把「打开某软件」变成「卸载某软件」。
// 所以本工具只收「存在且可执行的 .exe」，并显式排除卸载器/安装器/系统危险命令。
//
// 安全边界照旧：这个工具只是**省去手敲配置**，不绕过任何授权。
// 写进去的软件仍是 standing scope（默认可开）——所以默认 dry-run，必须显式 --apply。
import { execFile } from 'node:child_process';
import { readFile, writeFile, copyFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CONFIG = path.join(ROOT, 'config', 'hub.json');
const argv = new Set(process.argv.slice(2));
const APPLY = argv.has('--apply');
const JSON_OUT = argv.has('--json');

const PS = [
  "[Console]::OutputEncoding=[Text.Encoding]::UTF8",
  "$paths=@(",
  " 'HKLM:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*',",
  " 'HKLM:\\SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*',",
  " 'HKCU:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*'",
  ")",
  "Get-ItemProperty $paths -ErrorAction SilentlyContinue |",
  " Where-Object { $_.DisplayName -and -not $_.SystemComponent } |",
  " ForEach-Object { [PSCustomObject]@{",
  "   name=[string]$_.DisplayName; icon=[string]$_.DisplayIcon;",
  "   loc=[string]$_.InstallLocation; uninst=[string]$_.UninstallString",
  " } } | ConvertTo-Json -Compress -Depth 3",
].join('\n');

function runPS(script) {
  return new Promise((resolve, reject) => {
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script],
      { encoding: 'utf8', timeout: 30000, windowsHide: true, maxBuffer: 8 * 1024 * 1024 },
      (err, stdout) => err ? reject(err) : resolve(String(stdout ?? '')));
  });
}

// 这些即使扫到了也不加：卸东西、装东西、能任意执行命令/改系统。
const DANGEROUS = new Set([
  'cmd', 'powershell', 'pwsh', 'regedit', 'reg', 'regsvr32', 'rundll32', 'mshta',
  'cscript', 'wscript', 'taskkill', 'taskmgr', 'format', 'diskpart', 'bcdedit',
  'netsh', 'net', 'sc', 'schtasks', 'takeown', 'icacls', 'cipher', 'subst',
  'mklink', 'fsutil', 'vssadmin', 'bcdboot', 'bootrec', 'sfc', 'dism',
  'setup', 'install', 'uninstall', 'unins000', 'ace-setup64', 'anticheatexpert',
  'agsservice', 'officeclicktorun', 'onedrivesetup', 'winsdksetup', 'windows10upgraderapp',
]);

// 安装包 / 运行时 / 后台服务不是「给人打开的软件」：点了只会弹安装向导或压根没窗口。
const NOISE = /redistributable|runtime|installer|setup|package cache|windows.*assistant|安装助手/i;

function toExe(icon) {
  let p = String(icon ?? '').trim();
  if (!p) return '';
  p = p.split(',')[0].trim().replace(/^"|"$/g, '');
  // 注册表里有些安装器会把路径写成 E:\\Weixin\\Weixin.exe（双反斜杠）。
  // Windows 多数情况容忍，但 spawn 时不保证；统一折叠成单反斜杠（UNC 开头例外）。
  if (!p.startsWith('\\\\')) p = p.replace(/\\+/g, '\\');
  return /\.exe$/i.test(p) ? p : '';
}

function slug(name, exe) {
  let base = path.basename(exe, path.extname(exe));
  let key = base.toLowerCase().replace(/[^a-z0-9\u4e00-\u9fff]+/g, '-').replace(/^-|-$/g, '');
  if (!key) key = String(name ?? '').toLowerCase().replace(/[^a-z0-9\u4e00-\u9fff]+/g, '-').replace(/^-|-$/g, '');
  return key || 'app';
}

const { existsSync, statSync } = await import('node:fs');

async function main() {
  const out = await runPS(PS);
  let raw = [];
  try { const j = JSON.parse(out.trim()); raw = Array.isArray(j) ? j : (j ? [j] : []); }
  catch { throw new Error('解析注册表输出失败（前 120 字）：' + out.slice(0, 120)); }

  const candidates = [];
  const seen = new Set();
  const skipped = { uninstaller: 0, iconOnly: 0, noPath: 0, badPath: 0, dangerous: 0, noise: 0, duplicate: 0 };

  for (const a of raw) {
    const name = String(a.name ?? '').trim();
    if (!name) continue;
    const exe = toExe(a.icon);
    if (!exe) {
      if (!a.icon) skipped.noPath++;
      else skipped.iconOnly++;
      continue;
    }
    if (/uninst/i.test(exe)) { skipped.uninstaller++; continue; }
    if (NOISE.test(name) || NOISE.test(exe)) { skipped.noise++; continue; }
    const key = slug(name, exe);
    if (DANGEROUS.has(key)) { skipped.dangerous++; continue; }
    let isFile = false;
    try { isFile = existsSync(exe) && statSync(exe).isFile(); } catch { /* 无视 */ }
    if (!isFile) { skipped.badPath++; continue; }
    if (seen.has(key)) { skipped.duplicate++; continue; }
    seen.add(key);
    candidates.push({ key, label: name, cmd: exe, args: [] });
  }
  candidates.sort((a, b) => a.key.localeCompare(b.key));

  if (JSON_OUT) {
    console.log(JSON.stringify({ candidates, skipped, total: raw.length }, null, 2));
    return;
  }
  console.log(`扫到 ${raw.length} 个，可用 ${candidates.length} 个；跳过：` +
    Object.entries(skipped).map(([k, v]) => `${k}=${v}`).join('  '));
  console.log('');
  for (const c of candidates) console.log(`  ${c.key.padEnd(24)} ${c.label.padEnd(32)} ${c.cmd}`);
  console.log('');

  if (!APPLY) { console.log('（只预览。要写入请加 --apply）'); return; }

  const cfg = JSON.parse(await readFile(CONFIG, 'utf8'));
  cfg.desktop ??= {};
  cfg.desktop.apps ??= {};
  let added = 0, kept = 0;
  for (const c of candidates) {
    if (cfg.desktop.apps[c.key]) { kept++; continue; }
    cfg.desktop.apps[c.key] = { label: c.label, cmd: c.cmd, args: [] };
    added++;
  }
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const backup = `${CONFIG}.bak-${stamp}`;
  await copyFile(CONFIG, backup);
  await writeFile(CONFIG, JSON.stringify(cfg, null, 2) + '\n', 'utf8');
  console.log(`已写入 ${added} 个，保留已有 ${kept} 个；备份：${path.relative(ROOT, backup)}`);
  console.log('（改的是配置，需重启中枢才生效）');
}

main().catch((e) => { console.error('扫描失败：', String(e?.message ?? e)); process.exit(1); });
