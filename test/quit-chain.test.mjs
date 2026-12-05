// 壳退出链路契约（2026-11-28 缺陷报告：强制退出 / 全窗口 / 热键 / watchdog）。
// 真机隔离探针另跑：独立 userData + HUB_PORT + DESK_QUIT_LOG，不碰用户正在跑的灵溪。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const raw = readFileSync(path.join(ROOT, 'shell/main.js'), 'utf8');
// 注释里大量提到历史 process.exit / app.exit，静态断言只看代码，不去啃注释。
const code = raw.replace(/\/\/[^\n]*/g, '');

test('退出末尾走真强退：SIGKILL + reallyExit，不再用 process.exit / app.exit', () => {
  assert.ok(/function forceQuitNow\(tag\)/.test(code), '缺 forceQuitNow');
  const body = code.slice(code.indexOf('function forceQuitNow('), code.indexOf('function forceQuitNow(') + 400);
  assert.ok(/process\.kill\(process\.pid,\s*'SIGKILL'\)/.test(body), 'SIGKILL 自退缺失');
  assert.ok(/process\.reallyExit\(0\)/.test(body), 'reallyExit 兜底缺失');
  assert.ok(/forceQuitNow\('走到末尾'\)/.test(code), 'before-quit 末尾未调用强退');
  assert.ok(/forceQuitNow\('第二实例'\)/.test(code), '第二实例未走强退');
  assert.ok(!/process\.exit\(/.test(code), '代码里不该再有 process.exit');
  assert.ok(!/\bapp\.exit\(/.test(code), '代码里不该再有 app.exit');
});

test('进程内 6s 硬兜底已删：native 卡死时定时器不跑，结构性无效', () => {
  assert.ok(!/hardExit/.test(code), 'hardExit 定时器残留');
  assert.ok(!/6s 硬兜底触发/.test(raw), '日志标记残留');
  assert.ok(!/\},6000\)/.test(code), '6000ms 兜底定时器残留');
  assert.ok(/\},3000\)/.test(code), '外部 watchdog 应改为 3s');
});

test('崩溃 / 注销也有兜底：异常处理器派 watchdog 后真强退', () => {
  for (const kind of ['uncaughtException', 'unhandledRejection', 'session-end']) {
    assert.ok(code.includes(`'${kind}'`), `缺 ${kind} 处理`);
  }
  for (const name of ['uncaughtException', 'unhandledRejection']) {
    assert.ok(code.includes(`process.on('${name}'`), `缺 process.on(${name})`);
  }
  assert.ok(/function fatalExit\(/.test(code), '缺统一异常退出处理');
  const fatal = code.slice(code.indexOf('function fatalExit('), code.indexOf('function fatalExit(') + 600);
  assert.ok(/armExternalQuitWatchdog\(\)/.test(fatal), '异常路径未派 watchdog');
  assert.ok(/forceQuitNow\(kind\)/.test(fatal), '异常路径未真强退');
  assert.ok(/let watchdogArmed = false/.test(code), 'watchdog 去重标记缺失');
});

test('退出时销毁全部壳窗口并注销全局热键', () => {
  const fn = code.slice(code.indexOf('function destroyAllShellWindows('), code.indexOf('function destroyAllShellWindows(') + 700);
  for (const w of ['win', 'panelWins', 'mediaWin', 'live2dWin', 'quickWin', 'captionsWin',
    'lassoWin', 'selToolWin', 'selTransWin', 'cropWin']) {
    assert.ok(fn.includes(w), `没销毁 ${w}`);
  }
  assert.ok(/globalShortcut\.unregisterAll\(\)/.test(fn), '未注销全局热键');
  assert.ok(/destroyAllShellWindows\(\)/.test(code.slice(code.indexOf("app.on('before-quit'"))), 'before-quit 未调用清理');
});

test('退出后不再弹气泡：气泡窗进销毁名单，异步建窗/亮窗都拦 quitting', () => {
  const at = code.indexOf('function destroyAllShellWindows(');
  const fn = code.slice(at, at + 900);
  assert.ok(/\.\.\.dialogueWins/.test(fn), '气泡窗没进退出销毁名单，点退出后还会亮着');
  assert.ok(/dialogueWins\.clear\(\)/.test(fn), '退出后气泡窗登记表没清空');
  assert.ok(/clearTimeout\(createDialogueWindow\._t\)/.test(fn), '气泡窗位置写盘定时器没取消');
  const vi = code.indexOf('function withDialogueVisible(');
  assert.ok(/if \(quitting\) return;/.test(code.slice(vi, vi + 900)), '退出中没拦住气泡显示');
  const cw = code.indexOf('async function createDialogueWindow(');
  assert.ok(/if \(quitting\) return null;/.test(code.slice(cw, cw + 500)), '退出中没拦住新建气泡窗');
});

test('watchdog：3s + 进程身份校验 + spawn error 监听', () => {
  const wd = code.slice(code.indexOf('function armExternalQuitWatchdog('), code.indexOf('function armExternalQuitWatchdog(') + 2600);
  assert.ok(/tasklist/.test(wd) && /who\.indexOf\(exe\)/.test(wd), '未校验 PID 身份，可能误杀复用 PID');
  assert.ok(/wd\.on\('error'/.test(wd), 'watchdog spawn 没有 error 监听');
  assert.ok(/wd\.pid \?\? 'undefined'/.test(wd), '未记录 wd.pid 缺失');
  assert.ok(!/\/T/.test(wd), 'watchdog 不能带 /T（它是壳的子进程，会自杀）');
});

test('中枢回收：只对自有 child 杀进程树；断线时退出握手不等满 3s', () => {
  assert.ok(/function killOwnedHubTree\(/.test(code), '缺自有中枢进程树回收');
  assert.ok(/['"]\/T['"],\s*['"]\/F['"]/.test(code), 'taskkill 未带 /T /F');
  assert.ok(/killOwnedHubTree\(\)/.test(code.slice(code.indexOf("app.on('before-quit'"))), 'before-quit 未回收中枢树');
  assert.ok(/acksBye\.rejectAll\('连接断开'\)/.test(code), '断线未解除 bye 等待');
});

test('退出日志可用 DESK_QUIT_LOG 隔离（探针不污染用户 quit.log）', () => {
  assert.ok(/process\.env\.DESK_QUIT_LOG/.test(code), '不支持独立日志');
  assert.ok(/const logFile = quitLogFile/.test(code), 'watchdog 未复用隔离日志路径');
});
