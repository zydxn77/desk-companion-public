// 2026-11-27：Windows Computer Use Pro 专用能力（P2）登记与闸门测试
// 不真连 MCP 服务，只验证「能力被正确登记 + danger/DISALLOW_ALLOW 正确 + 未授权被拒」。
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { CAPABILITIES } from '../hub/capabilities.js';
import { CAPABILITIES as OBS_CAPABILITIES } from '../hub/core/permission/capabilities.js';
import { DISALLOW_ALLOW } from '../hub/core/permission/capability-matrix.js';
import { PermissionPolicy, scopeMatches } from '../hub/core/permission/policy.js';
import { CONTRACTS } from '../hub/core/action/contract.js';
import { createObservationGateway } from '../hub/core/observation/gateway.js';

let passed = 0;
function check(name, fn) { try { fn(); console.log('✅', name); passed++; } catch (e) { console.error('❌', name, e.message); process.exitCode = 1; } }

const WIN = ['win_list', 'win_inspect', 'win_act', 'win_type'];
const GRANTS = ['windows.list', 'windows.inspect_ui', 'windows.inspect_text', 'windows.inspect_ocr', 'windows.capture', 'windows.uia_act', 'windows.send_text'];

check('四个专用能力已登记；写的标 danger:true，读的 danger:false', () => {
  const caps = new Map(CAPABILITIES.map((c) => [c.id, c]));
  for (const id of WIN) assert.ok(caps.has(id), `${id} 应登记`);
  assert.equal(caps.get('win_list').danger, false);
  assert.equal(caps.get('win_inspect').danger, false);
  assert.equal(caps.get('win_act').danger, true, 'win_act 必须危险（闸门 A/B 靠它）');
  assert.equal(caps.get('win_type').danger, true, 'win_type 必须危险');
});

check('写能力进 DISALLOW_ALLOW，配置层不能整体免确认', () => {
  assert.ok(DISALLOW_ALLOW.includes('win_act'));
  assert.ok(DISALLOW_ALLOW.includes('win_type'));
  assert.ok(!DISALLOW_ALLOW.includes('win_list'), '只读不该禁');
});

check('七个授权项已登记（数据驱动面板）', () => {
  const ids = new Set(OBS_CAPABILITIES.map((c) => c.id));
  for (const id of GRANTS) assert.ok(ids.has(id), `${id} 授权项应登记`);
});

check('四个能力都有契约，参数形状正确', () => {
  for (const id of WIN) {
    assert.ok(CONTRACTS[id], `${id} 应有契约`);
    assert.equal(CONTRACTS[id].id, id);
  }
  assert.ok(CONTRACTS.win_inspect.params.some((p) => p.name === 'view'));
  assert.ok(CONTRACTS.win_act.params.some((p) => p.name === 'operation'));
  assert.ok(CONTRACTS.win_type.params.some((p) => p.name === 'text'));
});

check('观察授权：未授 windows.uia_act 时 policy.check 拒绝', () => {
  const cap = { id: 'windows.uia_act' };
  const gw = createObservationGateway({
    policy: { check: () => ({ allowed: false, reason: '没有有效授权' }), list: () => [], findValid: () => null },
    store: { add: (x) => ({ ...x }), list: () => [], get: () => null },
    candidates: { add: () => ({}), list: () => [], get: () => null },
    capabilities: { get: () => cap },
  });
  assert.throws(() => gw.observe({ source: 'windows', type: 'uia_act' }), /没有观察授权/);
});

// 2026-11-28 复核修 N1：面板发下来的 scope 必须能被 check 用的形状匹配上，
// 否则「授了也没用」——四个 win_* 在关掉完全权限后全部不可用。
check('授权 scope 对齐：面板授的 scope 能覆盖 win_* 检查用的 window:<标题>', () => {
  const desc = new Map(OBS_CAPABILITIES.map((c) => [c.id, c.scope]));
  assert.equal(desc.get('windows.uia_act'), 'window:*', 'uia_act 的 scope 必须是通配窗口');
  assert.equal(desc.get('windows.list'), 'window:*', 'list 的 scope 必须是通配窗口');
  for (const cap of GRANTS) assert.ok(scopeMatches(desc.get(cap), 'window:记事本'), `${cap} 的 scope 匹配不上 window:记事本`);
  // 反向：具体窗口授权不能扩散到别的窗口
  assert.equal(scopeMatches('window:记事本', 'window:记事本'), true);
  assert.equal(scopeMatches('window:记事本', 'window:记事本2'), false);
  assert.equal(scopeMatches('window:记事本', 'window:秘密文档'), false);
});

check('真授权一次：授 windows.uia_act(window:*) 后，policy.check 对具体窗口放行', async () => {
  const p = new PermissionPolicy({ now: () => Date.now() });
  const scope = new Map(OBS_CAPABILITIES.map((c) => [c.id, c.scope])).get('windows.uia_act');
  await p.grant({ capability: 'windows.uia_act', scope, ttlMs: 30 * 60000, by: 'user' });
  assert.equal(p.check({ capability: 'windows.uia_act', scope: 'window:记事本' }).allowed, true);
  assert.equal(p.check({ capability: 'windows.uia_act', scope: 'window:别的窗口' }).allowed, true);
  // 但没授的能力仍然拒
  assert.equal(p.check({ capability: 'windows.send_text', scope: 'window:记事本' }).allowed, false);
});

// 2026-11-28 复核修 R2：argsObj 是模型给的 JSON，不能让它覆盖已授权的 window。
// 运行时没法在单测里跑 MCP，这条按源码断言守住（回归用）。
check('win_act 不接受模型自带的 window 键（R2 回归）', () => {
  const src = readFileSync(path.resolve('hub/index.js'), 'utf8');
  const seg = src.slice(src.indexOf("case 'win_act'"), src.indexOf("case 'win_type'"));
  // 只看代码，不看注释（注释里留着「原来写成什么样」的说明）
  const code = seg.split('\n').map((l) => l.replace(/\/\/.*$/, '')).join('\n');
  assert.ok(/delete argsObj\.window/.test(code), '要删掉模型给的 window 键');
  assert.ok(/\{ \.\.\.argsObj, window \}/.test(code), '已授权的 window 要放在展开之后');
  assert.ok(!/\{ window, \.\.\.argsObj \}/.test(code), '不许再把 window 放在展开之前');
});

console.log(`\n${passed} 项通过`);
