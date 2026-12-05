// F3「按住直接停播」—— 常驻 PowerShell，轮询 F3 键状态，边沿触发输出 down/up。
//
// 语义（2026-11-26 最终定）：
//   按住 F3 = 直接停当前语音、清空队列；她不弹打字栏、不录音。
//   松开 F3 = 不做任何事。想回看之前说过什么，用面板上下翻历史。
//   up 事件仍输出（保持边沿完整、便于调试），但 main.js 已不消费。
//
// 为什么不用 globalShortcut 的 keyup：Electron 的 globalShortcut 只有 keydown 回调，
// 没有抬起事件（main.js 里的 F3 注册就是如此）。低级键盘钩子要消息泵 + STA + 线程归属，
// 实测在 Node 拉起的 PowerShell 里收不到事件（见 selection-reader.js:3-4 的踩坑记录）。
// GetAsyncKeyState 轮询 25Hz、几乎不吃 CPU，行为稳定——所以按住/松手都走这条。
//
// 输出：stdout 一行 JSON：{"type":"ready"} / {"type":"down"} / {"type":"up"}。
// main.js 收到 down → sendBoth('hub:voice-start')；up 忽略。

import { appendFileSync } from 'node:fs';

function defaultLog(msg) {
  try { appendFileSync('data/logs/f3-reader.log', `${new Date().toISOString()} ${msg}\n`); } catch { /* 写不了就算了 */ }
}

const PS_SCRIPT = `
[Console]::OutputEncoding = [Text.Encoding]::UTF8
$ErrorActionPreference = 'Stop'
Add-Type @"
using System;
using System.Runtime.InteropServices;
public class F3Key {
  [DllImport("user32.dll")] public static extern short GetAsyncKeyState(int vKey);
}
"@
$out = [Console]::Out
$VK_F3 = 0x70
$out.WriteLine('{"type":"ready"}'); $out.Flush()
$held = $false
while ($true) {
  $state = [F3Key]::GetAsyncKeyState($VK_F3)
  # 最高位 = 当前是否按下（0x8000）
  $down = (($state -band 0x8000) -ne 0)
  if ($down -ne $held) {
    $held = $down
    $type = if ($down) { 'down' } else { 'up' }
    $out.WriteLine('{"type":"' + $type + '","key":"F3"}'); $out.Flush()
  }
  Start-Sleep -Milliseconds 40
}
`;

export function makeF3Reader({ spawn, onDown = () => {}, onUp = () => {}, log = defaultLog } = {}) {
  if (typeof spawn !== 'function') throw new Error('makeF3Reader 需要 spawn');
  log('f3 reader started');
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
      if (obj?.type === 'down') { onDown(); continue; }
      if (obj?.type === 'up') { onUp(); continue; }
    }
  });
  const gone = () => { closed = true; log('f3 reader gone'); };
  child.on('exit', gone);
  child.on('error', (e) => { log(`f3 reader error: ${String(e?.message ?? e)}`); gone(); });

  return {
    isAlive: () => !closed,
    ready: () => ready,
    close() {
      try { child.stdin.write('quit\n'); child.stdin.end(); } catch { /* 已退 */ }
      setTimeout(() => { if (!closed) { try { child.kill(); } catch { /* 已退 */ } } }, 500);
    },
  };
}
