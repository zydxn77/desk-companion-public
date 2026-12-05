// keyboard.mjs —— keyboard.ps1 的 Node 门
//
// 给中枢/脚本用：不用自己拼 powershell 命令行，直接 await typeText('你好')。
// 每个函数都返回 ps1 那行 JSON（ok/typed/target/error…），不抛异常 —— 调用方按 ok 判断。

import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SCRIPT = path.join(HERE, 'keyboard.ps1');

function invoke(flags, { timeoutMs = 30000 } = {}) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', SCRIPT, ...flags], {
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (e) {
      return resolve({ ok: false, error: String(e?.message ?? e) });
    }
    let out = '';
    let err = '';
    let done = false;
    const finish = (r) => { if (!done) { done = true; resolve(r); } };
    const timer = setTimeout(() => { try { child.kill(); } catch { /* 已退 */ } finish({ ok: false, error: '超时' }); }, timeoutMs);
    child.stdout.on('data', (d) => { out += String(d); });
    child.stderr.on('data', (d) => { err += String(d); });
    child.on('error', (e) => { clearTimeout(timer); finish({ ok: false, error: String(e?.message ?? e) }); });
    child.on('close', (code) => {
      clearTimeout(timer);
      const line = out.trim().split(/\r?\n/).filter(Boolean).pop() ?? '';
      let obj = null;
      try { obj = JSON.parse(line); } catch { /* 下面兜底 */ }
      if (!obj) obj = { ok: false, error: (err || out).trim().slice(-400) || `退出码 ${code}` };
      finish(obj);
    });
  });
}

function common(opts = {}) {
  const flags = [];
  if (opts.target) flags.push('-Target', String(opts.target));
  if (opts.delay != null) flags.push('-Delay', String(opts.delay));
  if (opts.repeat != null) flags.push('-Repeat', String(opts.repeat));
  if (opts.maxChars != null) flags.push('-MaxChars', String(opts.maxChars));
  if (opts.force) flags.push('-Force');
  if (opts.dryRun) flags.push('-DryRun');
  return flags;
}

// 打字：中文/emoji 都行，\n 换行
export function typeText(text, opts = {}) {
  return invoke(['-Text', String(text), ...common(opts)], opts);
}

// 组合键：press('ctrl+s') / press(['ctrl+a', 'delete'])
export function press(chords, opts = {}) {
  const list = Array.isArray(chords) ? chords : [chords];
  return invoke(['-Chord', list.join(','), ...common(opts)], opts);
}

// 只把窗口叫到前面（不按键）
export function focus(title, opts = {}) {
  return invoke(['-Target', String(title), ...common(opts)], opts);
}

// 命令行：node tools/keyboard.mjs text "你好"   /   node tools/keyboard.mjs key ctrl+s   /   node tools/keyboard.mjs focus 记事本
if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  const [kind, ...rest] = process.argv.slice(2);
  const arg = rest.join(' ');
  const run = async () => {
    if (kind === 'text') return typeText(arg);
    if (kind === 'key') return press(arg);
    if (kind === 'focus') return focus(arg);
    return { ok: false, error: '用法：keyboard.mjs text|key|focus <参数>' };
  };
  run().then((r) => {
    console.log(JSON.stringify(r));
    process.exit(r.ok ? 0 : 1);
  });
}
