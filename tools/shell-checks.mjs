// 壳侧自检三连：ack 超时可见 / bye 超时回收 / 正常退出确实收到 ack。
//
// 为什么要单独一个脚本：这三件事只有真起 Electron 才验得到，纯 Node 测试覆盖不了；
// 以前靠手工挂进程 + 截图，现在用两个自检开关把它变成可重复跑的：
//   中枢 DESK_TEST_MUTE_CONTROL=1 → 不回 ack
//   中枢 DESK_TEST_MUTE_BYE=1     → 不回 bye
//   壳   DESK_TEST_ACKPROBE=1     → 主动发一条控制消息并回报结果
//   壳   DESK_TEST_QUIT_AFTER=ms  → 到点退出
//
// 用法：npm run test:shell   （会短暂占用屏幕，跑完桌面灵溪是关着的，需自己再开）
import { spawn } from 'node:child_process';
import { mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const root = process.cwd();
const electron = path.join(root, 'node_modules', 'electron', 'dist', 'electron.exe');
const date = new Date().toISOString().slice(0, 10);
const outDir = path.join(root, 'docs', 'evidence', date);

// Windows 上 Electron 的控制台输出不走管道，只能靠 cmd 重定向到文件再读
async function runCase(name, env, { timeoutMs = 180000 } = {}) {
  const bat = path.join(os.tmpdir(), `desk-shell-check-${name}-${Date.now()}.cmd`);
  const log = `${bat}.log`;
  const lines = ['@echo off', 'set ELECTRON_RUN_AS_NODE='];
  for (const [k, v] of Object.entries(env)) lines.push(`set ${k}=${v}`);
  lines.push(`cd /d ${root}`);
  lines.push(`"${electron}" "${root}" > "${log}" 2>&1`);
  await writeFile(bat, `${lines.join('\r\n')}\r\n`, 'ascii');
  try {
    await new Promise((resolve) => {
      const child = spawn('cmd.exe', ['/c', bat], { windowsHide: true, stdio: 'ignore' });
      const timer = setTimeout(() => { try { child.kill(); } catch { /* 已退 */ } }, timeoutMs);
      child.on('exit', () => { clearTimeout(timer); resolve(); });
    });
  } finally {
    try { await rm(bat, { force: true }); } catch { /* 忽略 */ }
  }
  let out = '';
  try { out = await readFile(log, 'utf8'); } catch { /* 没产出 */ }
  try { await rm(log, { force: true }); } catch { /* 忽略 */ }
  return { out };
}

const checks = [];
function assert(name, cond, detail) {
  checks.push({ name, ok: !!cond, detail });
  console.log(`${cond ? '✅' : '❌'} ${name}${cond ? '' : ` —— ${detail}`}`);
}

await mkdir(outDir, { recursive: true });

// ① ack 超时可见
{
  const { out } = await runCase('ack', {
    DESK_TEST_MUTE_CONTROL: '1',
    DESK_TEST_ACKPROBE: '1',
    DESK_TEST_QUIT_AFTER: '12000',
  });
  await writeFile(path.join(outDir, 'shell-ack-timeout.log'), out, 'utf8');
  assert('ack 超时：壳收到 acked:false', /"acked":false/.test(out), '日志里没有 acked:false');
  assert('ack 超时：界面提示「中枢没响应（5 秒没确认）」', out.includes('中枢没响应'), '日志里没有界面提示');
}

// ①b 正例：中枢正常回 ack 时必须是 acked:true（否则 ① 只验负例，acks 全坏也能绿）
{
  const { out } = await runCase('ack-ok', {
    DESK_TEST_ACKPROBE: '1',
    DESK_TEST_QUIT_AFTER: '12000',
  });
  await writeFile(path.join(outDir, 'shell-ack-normal.log'), out, 'utf8');
  assert('ack 正常：壳收到 acked:true', /"acked":true/.test(out), '日志里没有 acked:true');
  assert('ack 正常：不该报「中枢没响应」', !out.includes('中枢没响应'), '正常回 ack 却报了无响应');
}

// ② bye 超时回收（中枢故意不回）
{
  const started = Date.now();
  const { out } = await runCase('bye-mute', {
    DESK_TEST_MUTE_BYE: '1',
    DESK_TEST_QUIT_AFTER: '6000',
  });
  const secs = (Date.now() - started) / 1000;
  await writeFile(path.join(outDir, 'shell-bye-timeout.log'), out, 'utf8');
  assert('bye 超时：中枢没确认（ack=false）', /\[bye\] 中枢 ack = false/.test(out), '日志里没有 ack=false');
  assert('bye 超时：走了强制回收', out.includes('强制回收中枢'), '日志里没有强制回收');
  assert('bye 超时：总耗时不超过 6+3+3 秒', secs < 12, `实际 ${secs}s`);
}

// ③ 正常退出：中枢确实 ack 了（防止把「没消费 ack」当成「中枢没回」）
{
  const { out } = await runCase('bye-normal', { DESK_TEST_QUIT_AFTER: '6000' });
  await writeFile(path.join(outDir, 'shell-bye-normal.log'), out, 'utf8');
  assert('正常退出：中枢 ack=true', /\[bye\] 中枢 ack = true/.test(out), '日志里没有 ack=true');
  assert('正常退出：不该走强制回收', !out.includes('强制回收中枢'), '正常退出却记了强制回收');
  const m = /\[bye\] 等中枢退出用时 (\d+)\s*ms/.exec(out);
  assert('正常退出：确实是中枢自己退的（<1200ms）', m && Number(m[1]) < 1200, `用时 ${m ? m[1] : '缺失'}ms`);
}

// ⑤ 熔断走真实的 exit 回调：真杀中枢 5 次
{
  const { out } = await runCase('crash-loop', { DESK_TEST_CRASH_LOOP: '1', DESK_TEST_QUIT_AFTER: '40000' });
  await writeFile(path.join(outDir, 'shell-crash-loop.log'), out, 'utf8');
  assert('熔断（真杀）：5 次之后 stopping=true', /\[crashtest\] final stopping = true/.test(out), '连杀 5 次没有熔断');
}

// ⑥ 人工重启：熔断后 stoping 要能复位、并重新连上（走和菜单同一条路）
{
  const { out } = await runCase('restart', { DESK_TEST_RESTART: '1', DESK_TEST_QUIT_AFTER: '15000' });
  await writeFile(path.join(outDir, 'shell-restart.log'), out, 'utf8');
  assert('重启中枢：状态回到 online', /\[restarttest\] state= online/.test(out), '重启后没连回来');
  assert('重启中枢：stopping 复位为 false', /\[restarttest\] state= online stopping= false/.test(out), 'stopping 没复位');
}

const summary = {
  ts: new Date().toISOString(),
  cases: checks,
  ok: checks.every((c) => c.ok),
};
await writeFile(path.join(outDir, 'shell-checks.json'), JSON.stringify(summary, null, 2), 'utf8');

const failed = checks.filter((c) => !c.ok);
console.log(`\n${checks.length - failed.length}/${checks.length} 通过 → ${path.relative(root, outDir)}`);
process.exit(failed.length ? 1 : 0);
