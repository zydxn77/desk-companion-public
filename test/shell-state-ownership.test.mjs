// 状态保存与多壳覆盖（2026-11-26）：
// 残留壳（没拿到单实例锁但卡在退出流程里）不能覆盖持锁壳写下的 shell-state/pos/panel-pos。
// 覆盖：ownsState 守卫、退出前同步落盘、3s 外部 watchdog + SIGKILL 自退防残留、resume 只重定位不冲形态。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const main = readFileSync(new URL('../shell/main.js', import.meta.url), 'utf8');
// 只匹配真实代码，别让说明性注释里的字面量干扰断言（2026-11-27）。
const stripComments = (s) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');

test('单实例锁决定状态文件写权：ownsState = singleLock', () => {
  assert.match(main, /const singleLock = app\.requestSingleInstanceLock\(\);/);
  assert.match(main, /const ownsState = singleLock;/, '没把写权限绑到单实例锁');
});

test('三个状态写入口都有 ownsState 守卫', () => {
  for (const fn of ['saveShellStateNow', 'saveDotPos', 'savePanelPos']) {
    const at = main.indexOf(`function ${fn}(`);
    assert.ok(at >= 0, `缺 ${fn}`);
    const seg = main.slice(at, at + 260);
    assert.match(seg, /if \(!ownsState\) return;/, `${fn} 没挡残留壳写入`);
  }
});

test('退出前同步保存形态/位置/面板', () => {
  const at = main.indexOf("app.on('before-quit'");
  const seg = main.slice(at, at + 400);
  for (const call of ['saveAllPanelPosNow()', 'saveShellStateNow()', 'saveDotPos()']) {
    assert.ok(seg.includes(call), `退出前没保存 ${call}`);
  }
});

test('退出有外部 watchdog + SIGKILL 自退，防壳卡成无窗口残留', () => {
  // 2026-11-28：进程内 6s 定时器在 native 卡死时不跑（0 次触发），已删；
  // 真强退 = 3s 外部 watchdog + 末尾 process.kill(pid,'SIGKILL')。
  const at = main.indexOf("app.on('before-quit'");
  const seg = stripComments(main.slice(at, main.indexOf('if (process.env.DESK_TEST_QUIT_AFTER)')));
  assert.match(seg, /forceQuitNow\('走到末尾'\)/, '退出末尾没走 SIGKILL 自退');
  assert.doesNotMatch(seg, /hardExit|setTimeout\(\(\) =>[\s\S]{0,120}app\.exit\(0\)/, '旧的 6s 进程内兜底不该还在');
  assert.match(main, /\},3000\)/, '外部 watchdog 应改为 3s');
  assert.match(main, /process\.kill\(process\.pid,\s*'SIGKILL'\)/, 'SIGKILL 自退缺失');
});

test('resume 只重新定位，不重置形态、不落盘覆盖（2026-11-27 修重启丢状态）', () => {
  const at = main.indexOf("powerMonitor.on('resume'");
  const seg = stripComments(main.slice(at, at + 900));
  assert.doesNotMatch(seg, /layoutMode\s*=\s*'collapsed'/, 'resume 不该把形态重置成 collapsed');
  assert.doesNotMatch(seg, /saveShellStateNow\(\)/, 'resume 不该覆盖用户保存的形态');
  assert.match(seg, /webContents\.send\('layout', layoutMode\)/, 'resume 应通知 UI 保持当前形态');
  assert.match(seg, /saveDotPos\(\)/, 'resume 仍要重新保存位置');
});

test('第二个实例只把已有壳叫到前面：放行命中 + 显示已有卡片窗', () => {
  const at = main.indexOf("app.on('second-instance'");
  const seg = stripComments(main.slice(at, at + 1100));
  assert.match(seg, /win\.setIgnoreMouseEvents\(false\)/, '主窗平时穿透，只 focus 会像没反应');
  assert.match(seg, /force-interactive/, '没通知渲染层放行命中');
  assert.match(seg, /card\.show\(\); card\.moveTop\(\); card\.focus\(\)/, '已有卡片窗没叫到前面');
  assert.match(seg, /showPanel\('card'\)/, '卡片窗没开时要打开，但不再起第二个壳');
});

test('恢复圆标位置：按上次形态留边距，折叠态不再被大盘半径顶到屏中间', () => {
  const at = main.indexOf('async function restoreDotPos()');
  const seg = stripComments(main.slice(at, at + 1400));
  assert.match(seg, /st\?\.layoutMode \?\? 'collapsed'/, '没读上次形态');
  assert.match(seg, /savedMode === 'ring' \? Math\.round\(LAYOUTS\.ring\.w \/ 2\) \+ 8 : 40/,
    '折叠态仍按径向盘半径夹位置，重启会丢圆标位置');
});

test('吸附态持久化：dockSide 随形态一起落盘，启动精确回贴边并恢复胶囊（2026-12-01）', () => {
  const save = main.slice(main.indexOf('function saveShellStateNow()'), main.indexOf('function restoreLayout()'));
  assert.match(save, /dockSide: dockState\?\.side \?\? null/, '状态文件没记吸附边');

  for (const fn of ['function dockTo(side)', 'function undock()']) {
    const at = main.indexOf(fn);
    assert.ok(at >= 0, `缺 ${fn}`);
    assert.match(stripComments(main.slice(at, at + 500)), /saveShellStateNow\(\)/, `${fn} 没有即时落盘`);
  }

  const restore = stripComments(main.slice(main.indexOf('async function restoreDotPos()'), main.indexOf('function placeBottomRight')));
  assert.match(restore, /DOCK_SIDES\.includes\(st\?\.dockSide\)/, '启动时没读上次吸附边');
  assert.match(restore, /dockCenter\(savedSide, wa, \{ x: c\.x, y: c\.y \}, 'half', lastDotScale\)/,
    '吸附态没回到精确贴边位置，仍被 40px 余量顶进去');
  assert.match(restore, /dockState = \{ side: savedSide, phase: 'half' \}/, '没恢复胶囊状态');
  assert.match(restore, /webContents\.once\('did-finish-load'/, '页面没加载完就发 dock:state，渲染层收不到');
});

test('阈值与拖拽判定随圆标缩放，不把轻推当脱离（2026-12-01）', () => {
  assert.match(main, /dockSnapThreshold\(lastDotScale\)/, '松手判定没用缩放后的阈值');
  assert.match(main, /liveSnapThreshold\(lastDotScale\)/, '拖动预览没用缩放后的阈值');
  const drag = stripComments(main.slice(main.indexOf("ipcMain.on('drag-move'"), main.indexOf("ipcMain.on('drag-end'")));
  assert.match(drag, /dragOriginSide = dockState\?\.side \?\? null/, '没记起始吸附边');
  assert.match(drag, /nearestEdge\(step\.center, wa, dockSnapThreshold\(lastDotScale\)\)/, '轻推后仍在原边时没保持吸附');
  const end = stripComments(main.slice(main.indexOf("ipcMain.on('drag-end'"), main.indexOf("ipcMain.on('dock:expand'")));
  assert.match(end, /currentSide: dragMoved \? null : dragOriginSide/, '真拖远了仍被 currentSide 兜底吸回去');
});

test('面板位置恢复：钳制区间在面板大于工作区时不能上下界颠倒（2026-12-01）', () => {
  const show = stripComments(main.slice(main.indexOf('function showPanel'), main.indexOf('function panelKindOf')));
  assert.match(show, /const hiX = Math\.max\(loX, wa\.x \+ wa\.width - size\.w - 8\)/, 'x 没有安全上界');
  assert.match(show, /const hiY = Math\.max\(loY, wa\.y \+ wa\.height - size\.h - 8\)/, 'y 没有安全上界');
});
