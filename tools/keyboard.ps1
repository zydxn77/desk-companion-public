<#
  keyboard.ps1 —— 灵溪的键盘（SendInput 真按键，不走剪贴板）

  为什么不直接用现成那两样：
    - SendKeys 只认白名单里那几个键，中文打不出去；
    - 剪贴板粘贴（desktop.typeText）在游戏、全屏程序、部分终端里会被吃掉，还会动他的剪贴板。
  SendInput 是内核级注入：逐字符 UNICODE 上屏（中文、emoji 都行），组合键成对按下抬起。

  用法：
    powershell -NoProfile -ExecutionPolicy Bypass -File tools\keyboard.ps1 -Text "你好，阿锦"
    powershell ... -File tools\keyboard.ps1 -Text "第一行`n第二行"      # \n 也认
    powershell ... -File tools\keyboard.ps1 -Chord "ctrl+s"
    powershell ... -File tools\keyboard.ps1 -Chord ctrl+shift+esc,enter
    powershell ... -File tools\keyboard.ps1 -Target "记事本" -Text "hi"  # 先叫到前面再打
    powershell ... -File tools\keyboard.ps1 -Text "abc" -Delay 20 -Repeat 3
    powershell ... -File tools\keyboard.ps1 -Chord alt+tab -DryRun       # 只报计划不发键
    powershell ... -File tools\keyboard.ps1 -List                        # 看有哪些窗口能打

  参数：
    -Text      要打的字（≤ MaxChars；支持 \n \t \\ 转义）
    -TextFile  从 UTF-8 文件读字（长文本用这个，省得命令行转义）
    -Chord     组合键，可重复；逗号分隔也行：-Chord ctrl+s,enter
    -Target    按标题子串找窗口并前置（EnumWindows + AttachThreadInput，能抢焦点）
    -Delay     每字符/每键间隔毫秒，默认 8
    -Repeat    整套重复次数，默认 1
    -Force     目标窗口没前置成功也照打（默认停手，不盲打）
    -Close     打完后给目标窗口发 WM_CLOSE（配合 -Target）
    -List      列出可见顶层窗口（hwnd/pid/标题），只看不动
    -DryRun    只输出计划

  位置参数：`-Text 你好 记事本` 或 `-Chord ctrl+s 记事本` 里那个尾巴落 -Target。
  （先 Target 后 Text；所以不带参数名地只给一个值，会被当成窗口标题。）

  输出：UTF-8 单行 JSON
    {"ok":true,"target":"记事本","typed":2,"chords":["ctrl+s"],"ms":123}
    {"ok":false,"error":"..."}  （退出码 1）

  限制（不假装支持）：
    - 目标是管理员权限窗口时，UIPI 会静默吞掉 SendInput；脚本只能报 ok=false 或 foreground 不符。
    - 锁屏 / UAC 安全桌面打不进去。
    - 不做鼠标，不做拖拽。
#>

param(
  [string]$Text = '',
  [string]$TextFile = '',
  [string[]]$Chord = @(),
  # 位置参数只给两个：先 Target、后 Text。
  # 这样 `-Text 你好 kb-pos` 与 `-Chord ctrl+s kb-pos` 里那个尾巴都落到 -Target，不会被当成文字打出去。
  [Parameter(Position = 0)][string]$Target = '',
  [int]$Delay = 8,
  [int]$Repeat = 1,
  [int]$MaxChars = 2000,
  [switch]$Force,
  [switch]$Close,
  [switch]$List,
  [switch]$DryRun
)

$ErrorActionPreference = 'Stop'
try { [Console]::OutputEncoding = [Text.Encoding]::UTF8 } catch { }

$sw = [Diagnostics.Stopwatch]::StartNew()

function Fail([string]$msg) {
  [pscustomobject]@{ ok = $false; error = $msg } | ConvertTo-Json -Compress
  exit 1
}

if (-not ('LXKB' -as [type])) {
  $src = @'
using System;
using System.Text;
using System.Runtime.InteropServices;

public static class LXKB
{
    const uint KEYEVENTF_KEYUP = 0x0002;
    const uint KEYEVENTF_UNICODE = 0x0004;
    const uint INPUT_KEYBOARD = 1;

    [StructLayout(LayoutKind.Sequential)]
    public struct MOUSEINPUT { public int dx; public int dy; public uint mouseData; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }

    [StructLayout(LayoutKind.Sequential)]
    public struct KEYBDINPUT { public ushort wVk; public ushort wScan; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }

    [StructLayout(LayoutKind.Sequential)]
    public struct HARDWAREINPUT { public uint uMsg; public ushort wParamL; public ushort wParamH; }

    [StructLayout(LayoutKind.Explicit)]
    public struct INPUTUNION
    {
        [FieldOffset(0)] public MOUSEINPUT mi;
        [FieldOffset(0)] public KEYBDINPUT ki;
        [FieldOffset(0)] public HARDWAREINPUT hi;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct INPUT { public uint type; public INPUTUNION u; }

    [DllImport("user32.dll", SetLastError = true)]
    static extern uint SendInput(uint nInputs, INPUT[] pInputs, int cbSize);

    [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr hWnd);
    [DllImport("user32.dll")] static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
    [DllImport("user32.dll")] static extern bool IsIconic(IntPtr hWnd);
    [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr hWnd);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowText(IntPtr hWnd, StringBuilder s, int max);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowTextLength(IntPtr hWnd);
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
    [DllImport("kernel32.dll")] static extern uint GetCurrentThreadId();
    [DllImport("user32.dll")] static extern bool AttachThreadInput(uint idAttach, uint idAttachTo, bool fAttach);
    [DllImport("user32.dll")] static extern IntPtr SendMessage(IntPtr hWnd, uint msg, IntPtr w, IntPtr l);
    [DllImport("user32.dll")] static extern bool BringWindowToTop(IntPtr hWnd);
    [DllImport("user32.dll")] static extern void SwitchToThisWindow(IntPtr hWnd, bool altTab);

    delegate bool EnumProc(IntPtr hWnd, IntPtr lParam);
    [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc cb, IntPtr lParam);

    // 窗口标题（空串表示没拿到）
    public static string Title(IntPtr hWnd)
    {
        if (hWnd == IntPtr.Zero) return "";
        int n = GetWindowTextLength(hWnd);
        if (n <= 0) return "";
        StringBuilder sb = new StringBuilder(n + 2);
        GetWindowText(hWnd, sb, sb.Capacity);
        return sb.ToString();
    }

    public static IntPtr Foreground() { return GetForegroundWindow(); }

    public static string ForegroundTitle() { return Title(GetForegroundWindow()); }

    // 按标题子串找可见顶层窗口；找不到返回 Zero
    public static IntPtr Find(string substr)
    {
        IntPtr found = IntPtr.Zero;
        EnumProc cb = delegate(IntPtr h, IntPtr l)
        {
            if (!IsWindowVisible(h)) return true;
            string t = Title(h);
            if (t.Length == 0) return true;
            if (t.IndexOf(substr, StringComparison.OrdinalIgnoreCase) >= 0) { found = h; return false; }
            return true;
        };
        EnumWindows(cb, IntPtr.Zero);
        GC.KeepAlive(cb);
        return found;
    }

    // 强行前置：三重保险 —— 先伪装成「最后输入进程」(Alt 抬起)、AttachThreadInput、SwitchToThisWindow。
    // 返回 true 只认 GetForegroundWindow 真等于它；不拿 API 返回值充数。
    public static bool Activate(IntPtr hWnd)
    {
        if (hWnd == IntPtr.Zero) return false;
        if (IsIconic(hWnd)) ShowWindow(hWnd, 9);   // SW_RESTORE
        else ShowWindow(hWnd, 5);                  // SW_SHOW
        if (GetForegroundWindow() == hWnd) return true;

        uint dummy;
        uint myTid = GetCurrentThreadId();
        for (int attempt = 0; attempt < 3; attempt++)
        {
            // 前台锁只在「调用者是最后输入的那个进程」时放行；先发一对无害的 Alt 即可
            Key(0x12, true);
            Key(0x12, false);

            IntPtr fg = GetForegroundWindow();
            uint fgTid = GetWindowThreadProcessId(fg, out dummy);
            uint tgTid = GetWindowThreadProcessId(hWnd, out dummy);
            bool a1 = (fgTid != 0 && fgTid != myTid) ? AttachThreadInput(myTid, fgTid, true) : false;
            bool a2 = (tgTid != 0 && tgTid != myTid) ? AttachThreadInput(myTid, tgTid, true) : false;
            try
            {
                BringWindowToTop(hWnd);
                SwitchToThisWindow(hWnd, true);
                SetForegroundWindow(hWnd);
            }
            finally
            {
                if (a2) AttachThreadInput(myTid, tgTid, false);
                if (a1) AttachThreadInput(myTid, fgTid, false);
            }
            System.Threading.Thread.Sleep(120);
            if (GetForegroundWindow() == hWnd) return true;
        }
        return GetForegroundWindow() == hWnd;
    }

    public static void Close(IntPtr hWnd)
    {
        if (hWnd != IntPtr.Zero) SendMessage(hWnd, 0x0010, IntPtr.Zero, IntPtr.Zero);   // WM_CLOSE
    }

    // 列出所有可见顶层窗口：hwnd|pid|标题（给 -List 用，省得再 hand-roll 一段 EnumWindows）
    public static string[] Dump()
    {
        System.Collections.Generic.List<string> rows = new System.Collections.Generic.List<string>();
        EnumProc cb = delegate(IntPtr h, IntPtr l)
        {
            if (!IsWindowVisible(h)) return true;
            string t = Title(h);
            if (t.Length == 0) return true;
            uint pid;
            GetWindowThreadProcessId(h, out pid);
            rows.Add(h.ToInt64().ToString() + "|" + pid.ToString() + "|" + t);
            return true;
        };
        EnumWindows(cb, IntPtr.Zero);
        GC.KeepAlive(cb);
        return rows.ToArray();
    }

    static int Send(INPUT[] a)
    {
        uint r = SendInput((uint)a.Length, a, Marshal.SizeOf(typeof(INPUT)));
        if (r != a.Length) return -1;
        return a.Length;
    }

    // 单个 UTF-16 码元按 UNICODE 上屏（代理对逐个发，Win32 会自己拼）
    public static bool TypeChar(char c)
    {
        INPUT[] a = new INPUT[2];
        a[0].type = INPUT_KEYBOARD;
        a[0].u.ki.wVk = 0;
        a[0].u.ki.wScan = (ushort)c;
        a[0].u.ki.dwFlags = KEYEVENTF_UNICODE;
        a[1] = a[0];
        a[1].u.ki.dwFlags = KEYEVENTF_UNICODE | KEYEVENTF_KEYUP;
        return Send(a) == 2;
    }

    public static bool Key(ushort vk, bool down)
    {
        INPUT[] a = new INPUT[1];
        a[0].type = INPUT_KEYBOARD;
        a[0].u.ki.wVk = vk;
        a[0].u.ki.wScan = 0;
        a[0].u.ki.dwFlags = down ? 0u : KEYEVENTF_KEYUP;
        return Send(a) == 1;
    }
}
'@
  Add-Type -TypeDefinition $src -Language CSharp | Out-Null
}

# ---------- -List：先看有哪些窗口 ----------
if ($List) {
  $rows = @()
  foreach ($line in [LXKB]::Dump()) {
    $p = $line -split '\|', 3
    $rows += [pscustomobject]@{ hwnd = $p[0]; pid = [int]$p[1]; title = $p[2] }
  }
  [pscustomobject]@{ ok = $true; count = $rows.Count; windows = $rows } | ConvertTo-Json -Compress -Depth 4
  exit 0
}

# ---------- 按键表 ----------
$VK = @{
  'ctrl' = 0x11; 'control' = 0x11; 'shift' = 0x10; 'alt' = 0x12; 'win' = 0x5B; 'lwin' = 0x5B; 'rwin' = 0x5C
  'enter' = 0x0D; 'return' = 0x0D; 'tab' = 0x09; 'esc' = 0x1B; 'escape' = 0x1B; 'space' = 0x20
  'backspace' = 0x08; 'bs' = 0x08; 'delete' = 0x2E; 'del' = 0x2E; 'insert' = 0x2D; 'ins' = 0x2D
  'home' = 0x24; 'end' = 0x23; 'pageup' = 0x21; 'pgup' = 0x21; 'pagedown' = 0x22; 'pgdn' = 0x22
  'up' = 0x26; 'down' = 0x28; 'left' = 0x25; 'right' = 0x27
  'capslock' = 0x14; 'caps' = 0x14; 'numlock' = 0x90; 'scrolllock' = 0x91; 'pause' = 0x13
  'printscreen' = 0x2C; 'prtsc' = 0x2C; 'apps' = 0x5D; 'menu' = 0x5D
  'minus' = 0xBD; '-' = 0xBD; 'equal' = 0xBB; '=' = 0xBB; 'comma' = 0xBC; ',' = 0xBC
  'period' = 0xBE; '.' = 0xBE; 'slash' = 0xBF; '/' = 0xBF; 'semicolon' = 0xBA; ';' = 0xBA
  'quote' = 0xDE; "'" = 0xDE; 'lbracket' = 0xDB; '[' = 0xDB; 'rbracket' = 0xDD; ']' = 0xDD
  'backslash' = 0xDC; '\' = 0xDC; 'grave' = 0xC0; '`' = 0xC0
  'volumemute' = 0xAD; 'volumedown' = 0xAE; 'volumeup' = 0xAF
  'mediaplaypause' = 0xB3; 'medianext' = 0xB0; 'mediaprev' = 0xB1; 'mediastop' = 0xB2
}
for ($i = 0; $i -lt 26; $i++) {
  $ch = [string][char](0x61 + $i)
  $VK[$ch] = 0x41 + $i
}
for ($i = 0; $i -le 9; $i++) { $VK[[string]$i] = 0x30 + $i }
for ($i = 1; $i -le 24; $i++) { $VK["f$i"] = 0x6F + $i }
for ($i = 0; $i -le 9; $i++) { $VK["num$i"] = 0x60 + $i }

function Resolve-Vk([string]$name) {
  $k = $name.Trim().ToLowerInvariant()
  if ($k.Length -eq 1) { $k = $k }        # 单字符仍走表
  if ($VK.ContainsKey($k)) { return [int]$VK[$k] }
  return -1
}

# ---------- 取文本 ----------
$body = $Text
if ($TextFile) {
  if (-not (Test-Path -LiteralPath $TextFile)) { Fail "TextFile 不存在：$TextFile" }
  $body = Get-Content -LiteralPath $TextFile -Raw -Encoding UTF8
  if ($null -eq $body) { $body = '' }
}
# 转义：\n \t \\ （PowerShell 自己会把 `n 变成真换行，这里兼顾命令行直接写 \n 的写法）
$body = $body -replace '\\r\\n', "`n" -replace '\\n', "`n" -replace '\\t', "`t" -replace '\\\\', '\'

if ($body.Length -gt $MaxChars) { Fail "太长（$($body.Length) 字，上限 $MaxChars）" }
if ($Delay -lt 0) { $Delay = 0 }
if ($Delay -gt 1000) { $Delay = 1000 }
if ($Repeat -lt 1) { $Repeat = 1 }
if ($Repeat -gt 50) { Fail 'Repeat 上限 50' }

# ---------- 组合键先解析，错就别动键盘 ----------
$chords = @()
foreach ($raw in $Chord) {
  foreach ($one in ([string]$raw -split '[,，]')) {
    $spec = $one.Trim()
    if ($spec.Length -eq 0) { continue }
    $names = @($spec -split '\+' | ForEach-Object { $_.Trim() } | Where-Object { $_.Length -gt 0 })
    if ($names.Count -eq 0) { continue }
    $vks = @()
    foreach ($n in $names) {
      # 变量名不能叫 $vk：PowerShell 不区分大小写，会把 $VK 按键表覆盖成整数
      $vkCode = Resolve-Vk $n
      if ($vkCode -lt 0) { Fail "不认识的键：$n（$spec）" }
      $vks += $vkCode
    }
    $chords += , @{ spec = $spec; vks = $vks }
  }
}

# ---------- 目标窗口 ----------
$targetHwnd = [IntPtr]::Zero
$targetTitle = ''
if ($Target) {
  for ($try = 0; $try -lt 20; $try++) {
    $targetHwnd = [LXKB]::Find($Target)
    if ($targetHwnd -ne [IntPtr]::Zero) { break }
    Start-Sleep -Milliseconds 150
  }
  if ($targetHwnd -eq [IntPtr]::Zero) { Fail "没找到标题含「$Target」的窗口" }
  $targetTitle = [LXKB]::Title($targetHwnd)
  if (-not $DryRun) {
    $okFocus = [LXKB]::Activate($targetHwnd)
    # 默认宁可不打：拿不到焦点就停手，免得字飘进别的窗口
    if (-not $okFocus -and -not $Force) {
      Fail "窗口没能前置，未发字（当前前台：$([LXKB]::ForegroundTitle())；要强打请加 -Force）"
    }
  }
}

$plan = [pscustomobject]@{
  ok          = $true
  dryRun      = [bool]$DryRun
  target      = $targetTitle
  text        = if ($body.Length -gt 60) { $body.Substring(0, 60) + '…' } else { $body }
  textLength  = $body.Length
  chords      = @($chords | ForEach-Object { $_.spec })
  repeat      = $Repeat
  delayMs     = $Delay
  foreground  = [LXKB]::ForegroundTitle()
}

if ($DryRun) {
  $plan | ConvertTo-Json -Compress
  exit 0
}

# ---------- 打字 ----------
$typed = 0
for ($r = 0; $r -lt $Repeat; $r++) {
  foreach ($c in $body.ToCharArray()) {
    $ch = [string]$c
    if ($ch -eq "`r") { continue }
    if ($ch -eq "`n") {
      if (-not [LXKB]::Key(0x0D, $true)) { Fail '回车按下失败' }
      Start-Sleep -Milliseconds 20
      if (-not [LXKB]::Key(0x0D, $false)) { Fail '回车抬起失败' }
      $typed++
      if ($Delay) { Start-Sleep -Milliseconds $Delay }
      continue
    }
    if ($ch -eq "`t") {
      if (-not [LXKB]::Key(0x09, $true) -or -not [LXKB]::Key(0x09, $false)) { Fail 'Tab 发送失败' }
      $typed++
      continue
    }
    if (-not [LXKB]::TypeChar($c)) {
      Fail "第 $($typed + 1) 个字符发不出去（目标可能是管理员窗口，UIPI 会静默吞掉）"
    }
    $typed++
    if ($Delay) { Start-Sleep -Milliseconds $Delay }
  }
  foreach ($c in $chords) {
    for ($i = 0; $i -lt $c.vks.Count; $i++) {
      if (-not [LXKB]::Key([uint16]$c.vks[$i], $true)) { Fail "按键按下失败：$($c.spec)" }
      Start-Sleep -Milliseconds 12
    }
    Start-Sleep -Milliseconds 60
    for ($i = $c.vks.Count - 1; $i -ge 0; $i--) {
      if (-not [LXKB]::Key([uint16]$c.vks[$i], $false)) { Fail "按键抬起失败：$($c.spec)" }
      Start-Sleep -Milliseconds 12
    }
    if ($Delay) { Start-Sleep -Milliseconds $Delay }
  }
}

$sw.Stop()
$plan | Add-Member -NotePropertyName typed -NotePropertyValue $typed
if ($Close) {
  if ($targetHwnd -eq [IntPtr]::Zero) { Fail '要 -Close 得同时给 -Target' }
  [LXKB]::Close($targetHwnd)
  $plan | Add-Member -NotePropertyName closed -NotePropertyValue $true
}
$plan | Add-Member -NotePropertyName ms -NotePropertyValue $sw.ElapsedMilliseconds
$plan | ConvertTo-Json -Compress
exit 0
