import { readAppSource } from './_app-source.mjs';
// 完全权限按钮的确认接线（2026-11-28）：
// 真实故障：点「权限·严」→ 中枢进了 confirming → 壳 applyActionEvent 第一道门
//   `if (!pendingAction || cid 不符) return` 把事件吞掉 → 没条没提示 → 60s 自动取消。
// 根因是 toggleFullAccess 漏登记 pendingAction（其它 danger 动作都走了 sendDangerAction）。
// 本测试用静态源码断言守住这条接线，避免以后重构又漏掉。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

// 路径跟着测试文件走，换 checkout 目录也能跑（2026-11-28 复核修）。
const ui = readAppSource();
const actions = readFileSync(new URL('../hub/actions.js', import.meta.url), 'utf8');

function bodyBetween(src, marker, nextMarker) {
  const a = src.indexOf(marker);
  assert.ok(a >= 0, `找不到 ${marker}`);
  const b = nextMarker ? src.indexOf(nextMarker, a + marker.length) : src.length;
  assert.ok(b > a, `${marker} 后面找不到 ${nextMarker}`);
  return src.slice(a, b);
}

test('完全权限按钮：发出动作前登记 pendingAction + 清 confirmCid', () => {
  const fn = bodyBetween(ui, 'function toggleFullAccess()', '\nfunction ');
  assert.match(fn, /pendingAction\s*=\s*\{\s*cid\s*,\s*label\s*\}/,
    'toggleFullAccess 必须登记 pendingAction，否则 confirming 事件会被 applyActionEvent 吞掉');
  assert.match(fn, /confirmCid\s*=\s*null/, '发新动作要清掉上一发的确认 cid');
  assert.match(fn, /hub\/fullAccess/, '要发 hub/fullAccess 动作');
  assert.match(fn, /\.catch\(\(\)\s*=>\s*\{\s*pendingAction\s*=\s*null/,
    '发送失败要清 pendingAction，别留假待确认');
});

test('确认条渲染门：仍只认登记过的 cid（不能被绕过）', () => {
  const fn = bodyBetween(ui, 'function applyActionEvent(e)', '\nfunction ');
  assert.match(fn, /if \(!pendingAction \|\| e\.correlationId !== pendingAction\.cid\) return;/,
    'applyActionEvent 的来源门不能拆——拆了会让任意窗口确认别人的动作');
  assert.match(fn, /if \(state === 'confirming'\)[\s\S]*showFixbar/,
    'confirming 要有确认条');
});

test('中枢侧：开权限仍要确认一次，且只允许壳发起', () => {
  const fn = bodyBetween(actions, "if (id === 'hub/fullAccess')", '\n    if (');
  assert.match(fn, /danger:\s*!on/, '开要确认、关不用 —— 不能改成免确认');
  assert.match(fn, /meta\?\.origin\s*!==\s*'shell'/, 'QQ/大脑不许开关完全权限');
});

test('完全权限 handler 不手工广播 action 事件（避免私货字段把成功动作标 failed）', () => {
  const fn = bodyBetween(actions, "if (id === 'hub/fullAccess')", '\n    if (');
  // 2026-11-28 真机故障：handler 手工 emit action{ok,on,by}，ok/on/by 都不在
  // bus.PAYLOAD_KEYS.action 白名单 → BusError → 设置写进去了、动作却报失败红字。
  // 规范的 action{done} 由 #transition 统一发，handler 只需 return。
  assert.doesNotMatch(fn, /emitFromHub\([\s\S]*type:\s*'action'/,
    'handler 里不许手工广播 action 事件 —— 状态回写走 metric，done 广播走 #transition');
  assert.match(fn, /return\s*\{\s*ok:\s*true,\s*on:\s*next\s*\}/, '要给 #transition 返回正常结果');
});

// 2026-12-02：信息卡权限按钮 与 「其他」权限行必须同源。
// 真实故障：两处都叫「权限」却各管各的（按钮切 fullAccess、其他行切 filesMode），
// 用户切了一边另一边不动。现在两处读同一指标、走同一 toggle，文件权限另起一行。
test('权限联动：信息卡按钮与「其他」权限行同源', () => {
  const rows = bodyBetween(ui, 'const OTHER_ROWS', '];');
  assert.match(rows, /key:\s*'permission'[^\n]*action:\s*'fullAccess'/,
    '「其他」权限行必须是 fullAccess 动作行，不能再挂 setting: files');
  assert.match(rows, /key:\s*'files'[^\n]*setting:\s*'files'/,
    '文件权限要拆成独立一行，功能不能丢');

  const val = bodyBetween(ui, 'function otherValue', '\nfunction ');
  assert.match(val, /key === 'permission'[\s\S]{0,160}view\.metrics\.get\('fullAccess'\)/,
    '「其他」权限行必须读 fullAccess 指标，和信息卡按钮同源');
  assert.doesNotMatch(val, /key === 'permission'[\s\S]{0,160}otherValue\('desktop'\)/,
    '权限行不能再拼桌面/文件两级值');

  const handler = bodyBetween(ui, "if (entry.row.action === 'fullAccess')", '\n        ');
  assert.match(handler, /toggleFullAccess\(\)/, '「其他」权限行必须调同一个 toggleFullAccess');

  const refresh = bodyBetween(ui, "if (k === 'permission') btn.classList.toggle", '\n');
  assert.match(refresh, /otherValue\('permission'\) === '全'/,
    '权限行 warn 态要跟「全」走，不能再看文件权限档');
});
