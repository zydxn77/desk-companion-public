// 桌面控制 —— 「感官」第 6 样里的控制半边
//
// 这是整个项目里唯一「能动他机器」的东西，所以默认关着（config.desktop.enabled=false），
// 打开之后允许：
//   1. 从**白名单**里开软件（配置里写好的 key → 命令，不接受任意路径/参数）；
//   2. 把一个窗口叫到前面（按标题子串，不含输入）；
//   3. 发一组**白名单按键**（enter/esc/tab/方向/ctrl+s 之类），不接受自由文本；
//   4. X11 起：按**屏幕坐标**点鼠标 / 拖动 / 滚轮（见下方 click/drag/scroll），网页播放键这类
//      没有 UIA 入口的东西靠它点。
// 每一步都走危险动作（要确认）与审计；没有「任意命令」入口（鼠标坐标是唯一的自由点击入口）。

import { spawn } from 'node:child_process';
import { writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const DEFAULT_APPS = {
  notepad: { label: '记事本', cmd: 'notepad.exe', args: [] },
  calc: { label: '计算器', cmd: 'calc.exe', args: [] },
  explorer: { label: '文件管理器', cmd: 'explorer.exe', args: [] },
  mspaint: { label: '画图', cmd: 'mspaint.exe', args: [] },
};

// 允许的按键（SendKeys 语法）。故意不含 alt+f4 / win 键 / 组合爆炸。
const ALLOWED_KEYS = new Set([
  'enter', 'esc', 'tab', 'space', 'up', 'down', 'left', 'right',
  'backspace', 'delete', 'home', 'end', 'pageup', 'pagedown',
  '^s', '^c', '^v', '^z', '^a', '^f', '^w',
]);

function run(cmd, args, { timeoutMs = 15000 } = {}) {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { windowsHide: true });
    let out = '';
    let err = '';
    const timer = setTimeout(() => { try { child.kill(); } catch { /* 已退 */ } }, timeoutMs);
    child.stdout.on('data', (d) => { out += String(d); });
    child.stderr.on('data', (d) => { err += String(d); });
    child.on('error', (e) => { clearTimeout(timer); resolve({ code: -1, out, err: String(e?.message ?? e) }); });
    child.on('close', (code) => { clearTimeout(timer); resolve({ code, out, err }); });
  });
}

export function makeDesktop({ config = {}, log, authorize = null, runImpl = run } = {}) {
  const cfg = { enabled: false, apps: DEFAULT_APPS, maxKeys: 12, ...config };
  const apps = { ...DEFAULT_APPS, ...(cfg.apps ?? {}) };
  // T8.0：资源级授权门。注入了 authorize 就必须过 PermissionPolicy —— 白名单不再是权限系统之外的第二道闸。
  // ⚠️ `authorize` 是**入参**，不是 config 的字段：hub/index.js 就是按 `{ config, log, authorize }` 传的。
  // 之前只读 cfg.authorize，于是生产环境里这道门恒被跳过（测试又把 authorize 塞进了 config，假绿了一整轮）。
  const guard = typeof authorize === 'function' ? authorize : (typeof cfg.authorize === 'function' ? cfg.authorize : null);
  // authorize(capability, scope) 不通过时抛 PERMISSION_DENIED（或返回 {allowed:false}）。
  function assertAuthorized(capability, scope) {
    if (typeof guard !== 'function') return;
    const r = guard(capability, scope);
    if (r === false || (r && r.allowed === false)) {
      const e = new Error(`没有这个授权：${capability} / ${scope}${r?.reason ? `（${r.reason}）` : ''}`);
      e.code = 'PERMISSION_DENIED';
      throw e;
    }
  }

  function assertEnabled() {
    if (!cfg.enabled) {
      const e = new Error('桌面控制没打开（config.desktop.enabled=false）');
      e.code = 'DESKTOP_DISABLED';
      throw e;
    }
  }

  // —— X11：GUI 操作（dsh-orb 那套「手」的复刻）——
  // 边界：坐标必须是有界整数（允许负值，多屏）；文字 ≤ 300 字；不做提权窗口。
  function coord(v, name) {
    const n = Math.round(Number(v));
    if (!Number.isFinite(n) || n < -20000 || n > 20000) {
      throw Object.assign(new Error(`${name} 不是有效坐标：${v}`), { code: 'BAD_COORD' });
    }
    return n;
  }

  async function ps(script, timeoutMs = 20000) {
    const r = await runImpl('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { timeoutMs });
    if (r.code !== 0) {
      throw Object.assign(new Error(`桌面操作失败：${String(r.err || r.out).trim().slice(-200)}`), { code: 'DESKTOP_OP_FAILED' });
    }
    return r;
  }

  // 用 user32 的 SendInput/SetCursorPos（比 SendKeys 稳，能点任意坐标）
  const WIN_INPUT = `
Add-Type -AssemblyName System.Windows.Forms
Add-Type @"
using System;
using System.Runtime.InteropServices;
public class W {
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] public static extern void mouse_event(uint f, uint dx, uint dy, int d, UIntPtr e);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
  public struct RECT { public int Left, Top, Right, Bottom; }
}
"@`;

  async function click(x, y, { button = 'left', count = 1, modifiers = [] } = {}) {
    assertEnabled();
    const px = coord(x, 'x'), py = coord(y, 'y');
    const btn = String(button) === 'right' ? 'right' : 'left';
    const n = Math.max(1, Math.min(2, Number(count) || 1));
    const mods = (Array.isArray(modifiers) ? modifiers : []).map(String).filter((m) => ['shift', 'ctrl', 'alt'].includes(m));
    if (mods.length) {
      // 按住修饰键再点，要 keybd_event 成对按下/抬起；先不做，明确拒绝而不是假装支持
      throw Object.assign(new Error('组合键点击还没做（先只支持普通左/右键）'), { code: 'MODIFIERS_UNSUPPORTED' });
    }
    assertAuthorized('desktop.click', 'desktop');
    const down = btn === 'right' ? '0x0008' : '0x0002';
    const up = btn === 'right' ? '0x0010' : '0x0004';
    const psScript = `${WIN_INPUT}
[W]::SetCursorPos(${px}, ${py}) | Out-Null
for ($i = 0; $i -lt ${n}; $i++) {
  [W]::mouse_event(${down}, 0, 0, 0, [UIntPtr]::Zero)
  Start-Sleep -Milliseconds 40
  [W]::mouse_event(${up}, 0, 0, 0, [UIntPtr]::Zero)
  Start-Sleep -Milliseconds 60
}
Write-Output ('OK ' + ${px} + ',' + ${py})`;
    await ps(psScript);
    log?.info?.('desktop', `点击 ${px},${py}（${btn}×${n}${mods.length ? `，${mods.join('+')}` : ''}）`);
    return { ok: true, x: px, y: py, button: btn, count: n, modifiers: mods };
  }

  // 私密剪贴板事务（2026-11-27 学自 windows-computer-use-pro v3.1）：
  //   在同一个 PowerShell 进程里完成「保存全部格式 → 设私密内容 → 粘贴 → 回读验 token → 恢复」。
  //   以前用 Set-Clipboard 会清空用户剪贴板并丢掉图片/文件等格式，且粘贴后不校验，是真实缺陷。
  //   现在用 message-only owner HWND + 自定义 token 格式：验不过就报 PASTE_UNVERIFIED，不谎报成功。
  function privateTypeScript(tmp) {
    return `[Console]::OutputEncoding = [Text.Encoding]::UTF8
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms
Add-Type @"
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
public static class LXClip {
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern IntPtr CreateWindowEx(uint ex, string cls, string name, uint style, int x, int y, int w, int h, IntPtr parent, IntPtr menu, IntPtr inst, IntPtr param);
  [DllImport("user32.dll")] public static extern bool DestroyWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern bool OpenClipboard(IntPtr h);
  [DllImport("user32.dll")] public static extern bool CloseClipboard();
  [DllImport("user32.dll")] public static extern bool EmptyClipboard();
  [DllImport("user32.dll")] public static extern IntPtr GetClipboardData(uint fmt);
  [DllImport("user32.dll")] public static extern IntPtr SetClipboardData(uint fmt, IntPtr h);
  [DllImport("user32.dll")] public static extern uint EnumClipboardFormats(uint fmt);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern uint RegisterClipboardFormat(string name);
  [DllImport("kernel32.dll")] public static extern IntPtr GlobalAlloc(uint flags, UIntPtr size);
  [DllImport("kernel32.dll")] public static extern IntPtr GlobalLock(IntPtr h);
  [DllImport("kernel32.dll")] public static extern bool GlobalUnlock(IntPtr h);
  [DllImport("kernel32.dll")] public static extern IntPtr GlobalFree(IntPtr h);
  [DllImport("kernel32.dll")] public static extern UIntPtr GlobalSize(IntPtr h);
  public const uint GMEM_MOVEABLE = 0x0002;
  public const uint CF_UNICODETEXT = 13;
  static readonly Dictionary<uint, byte[]> Saved = new Dictionary<uint, byte[]>();
  static readonly string Token = "LINGXI-" + Guid.NewGuid().ToString("N");
  static uint TokenFormat;
  static IntPtr Owner = IntPtr.Zero;
  public static void Init() {
    Owner = CreateWindowEx(0, "STATIC", "LingxiPrivateClip", 0, 0, 0, 0, 0, new IntPtr(-3), IntPtr.Zero, IntPtr.Zero, IntPtr.Zero);
    if (Owner == IntPtr.Zero) throw new Exception("OWNER_WINDOW_FAILED");
    TokenFormat = RegisterClipboardFormat("LingxiPrivateClipToken");
    if (TokenFormat == 0) throw new Exception("TOKEN_FORMAT_FAILED");
  }
  static IntPtr AllocString(string s) {
    char[] buf = new char[s.Length + 1];
    s.CopyTo(0, buf, 0, s.Length);
    buf[s.Length] = (char)0;
    IntPtr h = GlobalAlloc(GMEM_MOVEABLE, (UIntPtr)(buf.Length * 2));
    if (h == IntPtr.Zero) return IntPtr.Zero;
    IntPtr p = GlobalLock(h);
    if (p == IntPtr.Zero) { GlobalFree(h); return IntPtr.Zero; }
    Marshal.Copy(buf, 0, p, buf.Length);
    GlobalUnlock(h);
    return h;
  }
  static IntPtr AllocDword(uint v) {
    IntPtr h = GlobalAlloc(GMEM_MOVEABLE, (UIntPtr)4);
    if (h == IntPtr.Zero) return IntPtr.Zero;
    IntPtr p = GlobalLock(h);
    if (p == IntPtr.Zero) { GlobalFree(h); return IntPtr.Zero; }
    Marshal.WriteInt32(p, unchecked((int)v));
    GlobalUnlock(h);
    return h;
  }
  // 2026-11-28 复核修 N5：只保存 HGLOBAL 类格式。CF_BITMAP / CF_PALETTE / CF_ENHMETAFILE /
  // CF_METAFILEPICT 以及 owner-display / DSP / GDI 私用区拿到的是**句柄**不是内存块，
  // GlobalSize/GlobalLock 对它们没有意义；照抄字节再用 SetClipboardData 塞回去就是坏句柄，
  // 用户剪贴板里的图片会被恢复成一个坏条目。
  static bool IsCopyableFormat(uint f) {
    if (f == 2 || f == 3 || f == 9 || f == 14) return false;   // BITMAP / METAFILEPICT / PALETTE / ENHMETAFILE
    if (f >= 0x0080 && f <= 0x008F) return false;              // OWNERDISPLAY 与 DSP 系列
    if (f >= 0x0300 && f <= 0x03FF) return false;              // GDI 对象私用区
    return true;
  }
  static string ReadString(IntPtr h) {
    UIntPtr n = GlobalSize(h);
    ulong len = n.ToUInt64();
    if (len == 0 || len > 1048576UL) return null;
    IntPtr p = GlobalLock(h);
    if (p == IntPtr.Zero) return null;
    byte[] b = new byte[(int)len];
    Marshal.Copy(p, b, 0, (int)len);
    GlobalUnlock(h);
    return System.Text.Encoding.Unicode.GetString(b).TrimEnd('\\0');
  }
  public static void SaveAll() {
    Saved.Clear();
    if (!OpenClipboard(Owner)) throw new Exception("OPEN_CLIPBOARD_FAILED");
    try {
      uint f = 0;
      while ((f = EnumClipboardFormats(f)) != 0) {
        if (!IsCopyableFormat(f)) continue;
        IntPtr h = GetClipboardData(f);
        if (h == IntPtr.Zero) continue;
        try {
          UIntPtr n = GlobalSize(h);
          ulong len = n.ToUInt64();
          if (len == 0 || len > 134217728UL) continue;
          IntPtr p = GlobalLock(h);
          if (p == IntPtr.Zero) continue;
          byte[] b = new byte[(int)len];
          Marshal.Copy(p, b, 0, (int)len);
          GlobalUnlock(h);
          Saved[f] = b;
        } catch { }
      }
    } finally { CloseClipboard(); }
  }
  public static void SetPrivate(string text) {
    if (!OpenClipboard(Owner)) throw new Exception("OPEN_CLIPBOARD_FAILED");
    try {
      EmptyClipboard();
      IntPtr ht = AllocString(Token);
      IntPtr hd = AllocString(text);
      if (ht == IntPtr.Zero || hd == IntPtr.Zero) throw new Exception("CLIPBOARD_ALLOC_FAILED");
      SetClipboardData(TokenFormat, ht);
      SetClipboardData(CF_UNICODETEXT, hd);
      // 2026-11-28 复核修 N6：让 Win10/11 的剪贴板历史与云同步跳过这一段（DWORD 0 = 不收）。
      // 不加这两条的话，打字期间那段文字会进 Win+V 历史 —— 「私密」只保证用完恢复，不等于不落历史。
      uint histFmt = RegisterClipboardFormat("CanIncludeInClipboardHistory");
      uint cloudFmt = RegisterClipboardFormat("CanUploadToCloudClipboard");
      if (histFmt != 0) { IntPtr hh = AllocDword(0); if (hh != IntPtr.Zero) SetClipboardData(histFmt, hh); }
      if (cloudFmt != 0) { IntPtr hc = AllocDword(0); if (hc != IntPtr.Zero) SetClipboardData(cloudFmt, hc); }
    } finally { CloseClipboard(); }
  }
  public static bool VerifyToken() {
    if (!OpenClipboard(Owner)) return false;
    try {
      IntPtr h = GetClipboardData(TokenFormat);
      return h != IntPtr.Zero && ReadString(h) == Token;
    } catch { return false; } finally { CloseClipboard(); }
  }
  public static void Restore() {
    if (!OpenClipboard(Owner)) throw new Exception("OPEN_CLIPBOARD_FAILED");
    try {
      EmptyClipboard();
      foreach (KeyValuePair<uint, byte[]> kv in Saved) {
        IntPtr h = GlobalAlloc(GMEM_MOVEABLE, (UIntPtr)kv.Value.Length);
        if (h == IntPtr.Zero) continue;
        IntPtr p = GlobalLock(h);
        if (p == IntPtr.Zero) { GlobalFree(h); continue; }
        Marshal.Copy(kv.Value, 0, p, kv.Value.Length);
        GlobalUnlock(h);
        SetClipboardData(kv.Key, h);
      }
    } finally { CloseClipboard(); }
  }
  public static void Done() { if (Owner != IntPtr.Zero) { DestroyWindow(Owner); Owner = IntPtr.Zero; } }
}
"@
$t = Get-Content -Raw -LiteralPath '${String(tmp).replace(/'/g, "''")}'
$err = $null
[LXClip]::Init()
try {
  [LXClip]::SaveAll()
  try {
    [LXClip]::SetPrivate($t)
    if (-not [LXClip]::VerifyToken()) { throw 'PASTE_UNVERIFIED' }
    [System.Windows.Forms.SendKeys]::SendWait('^v')
    Start-Sleep -Milliseconds 150
    if (-not [LXClip]::VerifyToken()) { throw 'PASTE_UNVERIFIED' }
    Write-Output 'OK'
  } finally { [LXClip]::Restore() }
} catch { $err = $_.Exception.Message; Write-Output $err }
finally { [LXClip]::Done() }
if ($err) { exit 5 }`;
  }

  async function typeText(text) {
    assertEnabled();
    const t = String(text ?? '');
    if (!t.trim()) throw Object.assign(new Error('没有要输入的字'), { code: 'EMPTY_TEXT' });
    if (t.length > 300) throw Object.assign(new Error('一次最多输入 300 字'), { code: 'TEXT_TOO_LONG' });
    assertAuthorized('desktop.type_text', 'desktop');
    // 文本走临时文件读，不拼进 PowerShell 源码——否则多行 '(@ 可以闭合 here-string 执行任意命令（复核抓到）。
    const tmp = path.join(os.tmpdir(), `lingxi-type-${Date.now()}.txt`);
    await writeFile(tmp, t, 'utf8');
    let r;
    try {
      r = await runImpl('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', privateTypeScript(tmp)], { timeoutMs: 20000 });
    } finally { await rm(tmp, { force: true }).catch(() => {}); }
    const out = String(r?.out ?? '').trim();
    if (Number(r?.code) !== 0 || out !== 'OK') {
      const code = /PASTE_UNVERIFIED/.test(out) ? 'PASTE_UNVERIFIED'
        : /OWNER_WINDOW_FAILED|TOKEN_FORMAT_FAILED|OPEN_CLIPBOARD_FAILED|CLIPBOARD_ALLOC_FAILED/.test(out) ? 'PRIVATE_CLIPBOARD_FAILED'
        : 'TYPE_TEXT_FAILED';
      throw Object.assign(new Error(`输入失败（剪贴板已恢复）：${out.slice(-160)}`), { code });
    }
    log?.info?.('desktop', `输入 ${t.length} 字（私密剪贴板，已恢复）`);
    return { ok: true, chars: t.length, clipboard: 'restored' };
  }

  async function scroll(x, y, { direction = 'down', amount = 3 } = {}) {
    assertEnabled();
    const px = coord(x, 'x'), py = coord(y, 'y');
    const dir = String(direction) === 'up' ? 1 : -1;
    const n = Math.max(1, Math.min(10, Number(amount) || 3));
    assertAuthorized('desktop.scroll', 'desktop');
    const psScript = `${WIN_INPUT}
[W]::SetCursorPos(${px}, ${py}) | Out-Null
for ($i = 0; $i -lt ${n}; $i++) {
  [W]::mouse_event(0x0800, 0, 0, ${dir * 120}, [UIntPtr]::Zero)
  Start-Sleep -Milliseconds 60
}
Write-Output 'OK'`;
    await ps(psScript);
    return { ok: true, x: px, y: py, direction: dir > 0 ? 'up' : 'down', amount: n };
  }

  async function drag(x1, y1, x2, y2, { steps = 12 } = {}) {
    assertEnabled();
    const sx = coord(x1, 'x1'), sy = coord(y1, 'y1'), ex = coord(x2, 'x2'), ey = coord(y2, 'y2');
    assertAuthorized('desktop.drag', 'desktop');
    const psScript = `${WIN_INPUT}
[W]::SetCursorPos(${sx}, ${sy}) | Out-Null
Start-Sleep -Milliseconds 50
[W]::mouse_event(0x0002, 0, 0, 0, [UIntPtr]::Zero)
$steps = ${Math.max(3, Math.min(40, Number(steps) || 12))}
for ($i = 1; $i -le $steps; $i++) {
  $nx = [int](${sx} + (${ex} - ${sx}) * $i / $steps)
  $ny = [int](${sy} + (${ey} - ${sy}) * $i / $steps)
  [W]::SetCursorPos($nx, $ny) | Out-Null
  Start-Sleep -Milliseconds 15
}
[W]::mouse_event(0x0004, 0, 0, 0, [UIntPtr]::Zero)
Write-Output 'OK'`;
    await ps(psScript);
    return { ok: true, from: [sx, sy], to: [ex, ey] };
  }

  async function listWindows() {
    assertEnabled();
    assertAuthorized('system.read_window', 'window');
    const psScript = `[Console]::OutputEncoding = [Text.Encoding]::UTF8
Get-Process | Where-Object { $_.MainWindowTitle -ne '' } | Select-Object Id,ProcessName,MainWindowTitle | ConvertTo-Json -Compress`;
    const r = await runImpl('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', psScript]);
    if (r.code !== 0) throw Object.assign(new Error(`列窗口失败：${String(r.err).slice(-120)}`), { code: 'LIST_WINDOWS_FAILED' });
    let rows = [];
    try { rows = JSON.parse(String(r.out || '[]')); } catch { rows = []; }
    if (!Array.isArray(rows)) rows = [rows];
    return rows.filter(Boolean).map((w) => ({ pid: w.Id, process: w.ProcessName, title: w.MainWindowTitle }));
  }

  async function screenshot() {
    assertEnabled();
    assertAuthorized('desktop.screenshot', 'desktop');
    const out = path.join(os.tmpdir(), `lingxi-screen-${Date.now()}.png`);
    // X15-fix：截**整个虚拟屏幕**并返回原点。以前截前台窗口却把 0–1000 当屏幕绝对像素算，
    // 窗口不在 (0,0) 时每次都点偏（复核抓到）。
    const psScript = `[Console]::OutputEncoding = [Text.Encoding]::UTF8
Add-Type -AssemblyName System.Windows.Forms,System.Drawing
$vs = [System.Windows.Forms.SystemInformation]::VirtualScreen
$bmp = New-Object System.Drawing.Bitmap $vs.Width, $vs.Height
$g = [System.Drawing.Graphics]::FromImage($bmp)
$g.CopyFromScreen($vs.Left, $vs.Top, 0, 0, $bmp.Size)
$bmp.Save('${String(out).replace(/'/g, "''")}', [System.Drawing.Imaging.ImageFormat]::Png)
$g.Dispose(); $bmp.Dispose()
Write-Output ('OK ' + $vs.Left + ',' + $vs.Top + ',' + $vs.Width + 'x' + $vs.Height)`;
    const r = await runImpl('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', psScript], { timeoutMs: 20000 });
    const outText = String(r.out ?? '').trim();
    if (r.code !== 0 || !outText.startsWith('OK ')) {
      throw Object.assign(new Error(`截屏失败：${String(r.out || r.err).trim().slice(0, 120)}`), { code: 'SCREENSHOT_FAILED' });
    }
    // OK left,top,WxH
    const m = /^OK (-?\d+),(-?\d+),(\d+)x(\d+)$/.exec(outText);
    const left = m ? Number(m[1]) : 0;
    const top = m ? Number(m[2]) : 0;
    const size = m ? `${m[3]}x${m[4]}` : outText.slice(3);
    log?.info?.('desktop', `截了整屏：${size} @ ${left},${top}`);
    return { ok: true, path: out, size, left, top };
  }

  function listApps() {
    return Object.entries(apps).map(([key, a]) => ({ key, label: String(a.label ?? key) }));
  }

  // 运行时学一个新软件（应用观察器用）。只加白名单，不绕过权限门：
  // 调用方还得把新的 standing scope 刷进 PermissionPolicy，否则 openApp 里的 assertAuthorized 会挡下。
  function addApp(key, def) {
    const k = String(key ?? '').trim();
    if (!k || apps[k]) return false;
    const cmd = String(def?.cmd ?? '').trim();
    if (!cmd) return false;
    apps[k] = { label: String(def?.label ?? k), cmd, args: Array.isArray(def?.args) ? def.args.map(String) : [] };
    return true;
  }

  async function openApp(key) {
    assertEnabled();
    const k = String(key ?? '');
    const app = apps[k];
    if (!app) {
      const e = new Error(`不在白名单里的软件：${k}（可用的：${Object.keys(apps).join('/')}）`);
      e.code = 'APP_NOT_ALLOWED';
      throw e;
    }
    // 资源 = 这个软件。白名单负责「有哪些资源」，策略负责「这次让不让」
    assertAuthorized('desktop.open_app', `app:${k}`);
    const child = spawn(String(app.cmd), Array.isArray(app.args) ? app.args.map(String) : [], {
      detached: true, stdio: 'ignore', windowsHide: false,
    });
    child.unref();
    log?.info?.('desktop', `打开白名单软件：${k}`);
    return { ok: true, key: k, label: String(app.label ?? k), pid: child.pid ?? null };
  }

  function toSendKeys(keys) {
    const list = Array.isArray(keys) ? keys : String(keys ?? '').split(/[+,\s]+/).filter(Boolean);
    if (!list.length) throw Object.assign(new Error('没给按键'), { code: 'NO_KEYS' });
    if (list.length > Number(cfg.maxKeys)) throw Object.assign(new Error(`一次最多 ${cfg.maxKeys} 个键`), { code: 'TOO_MANY_KEYS' });
    const tokens = [];
    for (const raw of list) {
      const k = String(raw).trim().toLowerCase();
      // ctrl+ 前缀写成 ^，与白名单对齐
      const mapped = k.startsWith('ctrl+') ? `^${k.slice(5)}` : k;
      if (!ALLOWED_KEYS.has(mapped)) {
        throw Object.assign(new Error(`不允许的按键：${raw}`), { code: 'KEY_NOT_ALLOWED' });
      }
      // SendKeys 的 ^s 需要花括号转义才不会把 s 当文本
      tokens.push(mapped.startsWith('^') ? mapped : `{${mapped.toUpperCase()}}`);
    }
    return tokens.join('');
  }

  async function focusWindow(title) {
    assertEnabled();
    const t = String(title ?? '').trim().slice(0, 80);
    if (!t) throw Object.assign(new Error('要给窗口标题'), { code: 'NO_TITLE' });
    assertAuthorized('desktop.focus_window', `window:${t}`);
    const ps = `$w = Get-Process | Where-Object { $_.MainWindowTitle -like '*${t.replace(/'/g, "''")}*' } | Select-Object -First 1
if (-not $w) { Write-Output 'NOT_FOUND'; exit 3 }
Add-Type -AssemblyName Microsoft.VisualBasic
[Microsoft.VisualBasic.Interaction]::AppActivate($w.Id) | Out-Null
Write-Output ('OK:' + $w.ProcessName)`;
    const r = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps]);
    if (r.code !== 0 || !String(r.out).trim().startsWith('OK:')) {
      const e = new Error(`没找到/叫不醒窗口「${t}」：${String(r.out || r.err).trim().slice(0, 120)}`);
      e.code = 'WINDOW_NOT_FOUND';
      throw e;
    }
    log?.info?.('desktop', `窗口叫到前面：${t}`);
    return { ok: true, title: t };
  }

  async function sendKeys(keys) {
    assertEnabled();
    const seq = toSendKeys(keys);   // 先过按键白名单（资源枚举）
    assertAuthorized('desktop.send_keys', `keys:${String(keys ?? '').slice(0, 80)}`);
    const ps = `Add-Type -AssemblyName System.Windows.Forms; [System.Windows.Forms.SendKeys]::SendWait('${seq.replace(/'/g, "''")}'); Write-Output 'OK'`;
    const r = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps]);
    if (r.code !== 0) throw Object.assign(new Error(`按键失败：${r.err.slice(-160)}`), { code: 'KEYS_FAILED' });
    log?.info?.('desktop', `发了按键：${seq}`);
    return { ok: true, keys: seq };
  }

  return {
    listApps, addApp, openApp, focusWindow, sendKeys,
    click, typeText, scroll, drag, listWindows, screenshot,
    enabled: () => !!cfg.enabled,
  };
}
