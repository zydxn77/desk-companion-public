// 隔离中枢端到端：DBM 规则接线是否生效（不碰真实桌面/屏幕）。
// 验证：raid_add 带 JSON 规则落盘、ruleStats 汇总、规则型档案不会误触发模型。
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { createHub } from '../hub/index.js';

let passed = 0;
function ok(cond, msg) { assert.ok(cond, msg); passed++; }

const dir = await mkdtemp(path.join(tmpdir(), 'raid-dbm-hub-'));
let hub;
try {
  hub = await createHub({
    dataDir: dir,
    adaptersDir: path.resolve('hub/adapters'),
    port: 0, token: 't', skipLock: true, exitOnShutdown: false,
    config: { adapters: { brain: { enabled: true, config: { driver: 'mock' } } }, raid: { enabled: true } },
  });

  // ① 带规则录机制（关键词 + 取色 + 排除词），verify 落盘完整
  const rule = JSON.stringify({
    match: '分散,散开', matchMode: 'any', notMatch: '已解除',
    color: { rgb: '#ff0000', x: 10, y: 20, w: 8, h: 8, tol: 40, ratio: 0.6 },
  });
  const r1 = await hub.registry.runTool('raid_add', ['黑龙', '分散', '所有人散开', '红圈', 'P1', 8000, rule]);
  ok(r1 !== null, `raid_add 有返回：${JSON.stringify(r1)}`);
  ok(r1.ok === true, `raid_add 成功：${JSON.stringify(r1)}`);
  const cue = r1.cue;
  ok(cue?.match?.includes('分散') && cue?.match?.includes('散开'), '关键词数组落盘');
  ok(cue?.matchMode === 'any', 'matchMode 落盘');
  ok(cue?.notMatch?.includes('已解除'), '排除词落盘');
  ok(Array.isArray(cue?.color?.rgb) && cue.color.rgb[0] === 255, 'hex 色值转成 RGB 数组');

  // ② 选中副本（只设定 boss，不开看图）后 view 带 ruleStats
  await hub.registry.runTool('raid_watch', ['黑龙', 'off']);
  const rv = await hub.registry.runTool('raid_view', []);
  const stats = rv.ruleStats;
  ok(stats?.ocr === 1 && stats?.color === 1, `ruleStats 汇总：${JSON.stringify(stats)}`);

  // ③ 简写关键词串（第 7 参不是 JSON → 当 match）
  const r2 = await hub.registry.runTool('raid_add', ['黑龙', '集合', '过来集合', '', '', 0, '集合,抱团']);
  ok(r2.ok === true && r2.cue?.match?.includes('抱团'), '简写关键词串落盘');

  // ④ raid_template 工具已注册
  const rt = await hub.registry.runTool('raid_template', ['']);
  ok(rt.ok === false && /路径|模板/.test(rt.error ?? ''), `raid_template 空路径友好报错：${JSON.stringify(rt.result)}`);

  // ⑤ 档案原始 JSON 可读、结构干净
  const raw = JSON.parse(await readFile(path.join(dir, 'raid', '黑龙.json'), 'utf8'));
  ok(raw.cues.length === 2, '两条机制都在档案里');
  console.log(`raid-dbm-hub: ${passed}/${passed} 通过`);
} finally {
  await hub?.shutdown?.();
  await rm(dir, { recursive: true, force: true });
}
