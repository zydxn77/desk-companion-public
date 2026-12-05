// X18：划词（自动）—— 常驻 PowerShell，**轮询鼠标按键状态**，松手就读当前选中。
//
// 为什么不用低级钩子：钩子要消息泵 + STA + 线程归属，实测在 Node 拉起的
// PowerShell 里收不到事件（同一台机器上 -File 方式反而正常）；轮询
// GetAsyncKeyState 只有 25Hz、几乎不吃 CPU，行为却稳定。
//
// 读到选区 → stdout 一行 JSON → 主进程 → 渲染端 → 输入框「（选中：…）」。

import { appendFileSync } from 'node:fs';

function defaultLog(msg) {
  try { appendFileSync('data/logs/selection.log', `${new Date().toISOString()} ${msg}\n`); } catch { /* 写不了就算了 */ }
}

const PS_SCRIPT = `
[Console]::OutputEncoding = [Text.Encoding]::UTF8
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
Add-Type -AssemblyName System.Windows.Forms
$out = [Console]::Out
function Get-Selection {
  try {
    $f = [System.Windows.Automation.AutomationElement]::FocusedElement
    $p = $null
    if ($f -and $f.TryGetCurrentPattern([System.Windows.Automation.TextPattern]::Pattern, [ref]$p)) {
      $r = @($p.GetSelection())
      $t = if ($r.Length -ge 1) { $r[0].GetText(4000) } else { '' }
      if (-not [string]::IsNullOrWhiteSpace($t)) {
        $a = @{ text = $t; pid = $f.Current.ProcessId }
        # 工具条要贴在鼠标下方：把光标位置一起带出去
        $pt = [System.Windows.Forms.Cursor]::Position
        $a.x = $pt.X; $a.y = $pt.Y
        $rects = @($r[0].GetBoundingRectangles())
        if ($rects.Length -ge 4) { $a.bx = $rects[0]; $a.by = $rects[1]; $a.bw = $rects[2]; $a.bh = $rects[3] }
        return $a
      }
    }
  } catch { }
  return $null
}
$out.WriteLine('{"type":"ready"}'); $out.Flush()
$last = ''
while ($true) {
  $sel = Get-Selection
  if ($null -eq $sel) { $last = '' }
  elseif ($sel.text -ne $last) {
    $last = $sel.text
    $sel.type = 'selection'
    $out.WriteLine(($sel | ConvertTo-Json -Compress)); $out.Flush()
  }
  Start-Sleep -Milliseconds 400
}
`;

export function makeSelectionReader({ spawn, onSelection = () => {}, onDismiss = () => {}, onEvent = () => {}, log = defaultLog } = {}) {
  if (typeof spawn !== 'function') throw new Error('makeSelectionReader 需要 spawn');
  log('reader started');
  const child = spawn('powershell.exe', [
    '-NoProfile', '-NonInteractive', '-STA',
    '-EncodedCommand', Buffer.from(PS_SCRIPT, 'utf16le').toString('base64'),
  ], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });

  let buf = '';
  let ready = false;
  let closed = false;

  if (child.stderr) {
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (c) => log(`stderr: ${String(c).slice(0, 300)}`));
  }

  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    if (closed) return;
    buf += chunk;
    const lines = buf.split('\n');
    buf = lines.pop() ?? '';
    for (const line of lines) {
      if (!line.trim()) continue;
      let obj;
      try { obj = JSON.parse(line); } catch { continue; }
      if (obj?.type === 'ready') { ready = true; log('ready'); continue; }
      if (obj?.type === 'up') { onEvent({ type: 'up' }); continue; }
      if (obj?.type === 'dismiss') { onDismiss(); continue; }
      if (obj?.type === 'selection') {
        if (obj.text) { log(`selection: ${String(obj.text).slice(0, 40)}`); onSelection(obj); }
        continue;
      }
    }
  });
  const gone = () => { closed = true; log('reader gone'); };
  child.on('exit', gone);
  child.on('error', (e) => { log(`reader error: ${String(e?.message ?? e)}`); gone(); });

  return {
    isAlive: () => !closed,
    ready: () => ready,
    read: () => Promise.resolve(null),
    close() {
      try { child.stdin.write('quit\n'); child.stdin.end(); } catch { /* 已退 */ }
      setTimeout(() => { if (!closed) { try { child.kill(); } catch { /* 已退 */ } } }, 500);
    },
  };
}
