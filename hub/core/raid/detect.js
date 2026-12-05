// 前台游戏识别 —— 信息面板「副本陪玩」开关用（2026-11-25）
//
// 做什么：读当前前台窗口的**进程名 + 窗口标题**，用来认出"现在玩的是哪个游戏"，
//         然后匹配已录的副本档案，或直接拿进程名当档案名开看图。
// 不做什么：标题只在内存里匹配档案，不落盘、不进记忆、不进日志 —— 标题里常有文档名/聊天对象，属隐私。
//         只读，不碰键鼠、不碰游戏进程本身。
//
// 和 app-watch 同级敏感度（那支已经在扫有窗口的进程名），所以不另加授权门；
// 但调用方只记 process，不记 title。

import { spawn } from 'node:child_process';

// GetForegroundWindow → GetWindowThreadProcessId → 进程名 + 标题，JSON 出来（标题含 | 也不怕）
const FOREGROUND_PS = `[Console]::OutputEncoding = [Text.Encoding]::UTF8
Add-Type @"
using System;
using System.Runtime.InteropServices;
public class FG {
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint processId);
}
"@
$h = [FG]::GetForegroundWindow()
[uint32]$procId = 0
[FG]::GetWindowThreadProcessId($h, [ref]$procId) | Out-Null
$p = Get-Process -Id $procId -ErrorAction SilentlyContinue
if ($null -eq $p) { Write-Output '{}' } else {
  [pscustomobject]@{ process = $p.ProcessName; title = $p.MainWindowTitle } | ConvertTo-Json -Compress
}`;

function run(cmd, args, { timeoutMs = 8000 } = {}) {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { windowsHide: true });
    let out = '', err = '';
    const timer = setTimeout(() => { try { child.kill(); } catch { /* 已退 */ } }, timeoutMs);
    child.stdout.on('data', (d) => { out += String(d); });
    child.stderr.on('data', (d) => { err += String(d); });
    child.on('error', (e) => { clearTimeout(timer); resolve({ code: -1, out, err: String(e?.message ?? e) }); });
    child.on('close', (code) => { clearTimeout(timer); resolve({ code, out, err }); });
  });
}

/** 匹配用的归一化：只留字母数字和汉字（"Maplestory_Classic" → "maplestoryclassic"） */
export function normalizeGame(s) {
  return String(s ?? '').trim().toLowerCase().replace(/[^a-z0-9\u4e00-\u9fa5]+/g, '');
}

/** 解析 PowerShell 输出；失败返回 null，不抛（读不到前台不该让按钮崩） */
export function parseForeground(out) {
  try {
    const o = JSON.parse(String(out ?? '').trim());
    const process = String(o?.process ?? '').trim();
    const title = String(o?.title ?? '').trim();
    return process || title ? { process, title } : null;
  } catch { return null; }
}

/**
 * 从前台窗口挑出该用哪个档案（纯函数，可单测）。
 * - 已录档案：进程名或标题 normalize 后与档案 id/name 互相包含 → 命中，直接开那个档案；
 * - 没录过：用进程名 normalize 当新档案名（标题当显示名），matched=false，调用方提示先录机制。
 */
export function pickGameBoss(fg, archives = []) {
  const keys = [fg?.process, fg?.title].map(normalizeGame).filter(Boolean);
  if (!keys.length) return null;
  for (const a of (Array.isArray(archives) ? archives : [])) {
    const id = String(a?.id ?? '').trim();
    if (!id) continue;
    const ak = normalizeGame(a.name || id);
    if (!ak) continue;
    if (keys.some((k) => k.includes(ak) || ak.includes(k))) {
      return { boss: id, name: String(a.name || id).slice(0, 60), matched: true };
    }
  }
  const base = normalizeGame(fg?.process || fg?.title);
  if (!base) return null;
  return {
    boss: base.slice(0, 40) || 'boss',
    name: String(fg?.title || fg?.process).slice(0, 60),
    matched: false,
  };
}

/** 读前台游戏。readImpl 可注入便于测试；失败一律返回 null，由调用方友好提示。 */
export async function detectForegroundGame({ runImpl = run } = {}) {
  try {
    const r = await runImpl('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', FOREGROUND_PS]);
    if (r?.code !== 0) return null;
    return parseForeground(r.out);
  } catch { return null; }
}
