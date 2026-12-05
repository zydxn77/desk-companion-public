import { readAppSource } from './_app-source.mjs';
// 2026-12-03：QQ 群白名单写入能力（跟她说 + 信息面板确认条两条路）
import { readFileSync } from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import test from 'node:test';
import { CONTRACTS, contractFor } from '../hub/core/action/contract.js';
import { LOCKED_TO_ASK } from '../hub/core/permission/capability-matrix.js';
import { CAPABILITIES } from '../hub/capabilities.js';

const read = (p) => readFileSync(path.resolve(p), 'utf8');
const hub = read('hub/index.js');
const actions = read('hub/actions.js');
const app = readAppSource();
const openai = read('hub/openai.js');
const qq = read('hub/adapters/qq/index.js');

test('能力声明：危险 + 锁定必须确认，不能被策略或完全权限降成免确认', () => {
  const cap = CAPABILITIES.find((c) => c.id === 'qq_allow_group');
  assert.ok(cap, '没声明 qq_allow_group 能力');
  assert.equal(cap.danger, true, '写配置必须是危险工具');
  assert.match(cap.desc, /只加不删/);
  assert.ok(LOCKED_TO_ASK.includes('qq_allow_group'), '工具没锁 ask');
  assert.ok(LOCKED_TO_ASK.includes('hub/qqAllowGroup'), '壳动作没锁 ask');
});

test('契约：群号必填、限数字、说明里写明确认与不许猜群', () => {
  assert.ok(CONTRACTS.qq_allow_group, '缺契约，原生 function calling 会拿不到参数');
  const c = contractFor('qq_allow_group');
  assert.equal(c.input.required.includes('groupId'), true);
  assert.equal(c.input.properties.groupId.pattern, '^\\d{5,12}$');
  assert.match(c.note, /确认/);
  assert.match(c.note, /不能拿私聊号当群号/);
});

test('中枢：两处配置一起写、备份、运行时热生效、发指标', () => {
  const seg = hub.slice(hub.indexOf('async function allowQqGroup('), hub.indexOf('// 发 QQ 语音：'));
  assert.ok(seg.length > 500, '没找到 allowQqGroup');
  assert.match(seg, /config\.adapters\.qq\.config\.allowGroups/);
  assert.match(seg, /config\.qq\.groupPolicy/);
  assert.match(seg, /gp\.mode = 'allow'/);
  assert.match(seg, /mode === 'deny'/);
  assert.match(seg, /copyFile\(cfgPath/);
  assert.match(seg, /store\.writeJson\(cfgPath, config\)/);
  assert.match(seg, /instance\?\.allowGroup\?\.\(id\)/);
  assert.match(seg, /openai\?\.allowGroup\?\.\(id\)/);
  assert.match(seg, /brainCfg\.qqGroups/);
  assert.match(seg, /id: 'qq\.groups'/);
  assert.match(hub, /case 'qq_allow_group':\s*return await allowQqGroup\(args\?\.\[0\]\)/);
  assert.match(hub, /addVoice(, deleteVoice)?, allowQqGroup, speaker/);
  assert.match(hub, /id: 'qq\.groups'/);
});

test('运行时实例：QQ 直连与 AstrBot 都有热更新入口', () => {
  assert.match(qq, /allowGroup\(rawId\)/);
  assert.match(qq, /\\d\{5,12\}/);
  assert.match(qq, /this\._cfg\.allowGroups\.push\(id\)/);
  assert.match(openai, /allowGroup: \(id\) => groupPolicy\.add\(id\)/);
});

test('动作注册：hub/qqAllowGroup 危险，交给同一个 allowQqGroup', () => {
  const seg = actions.slice(actions.indexOf("if (id === 'hub/qqAllowGroup')"), actions.indexOf("if (id === 'hub/switchTtsProvider')"));
  assert.ok(seg.length > 50, 'hub/qqAllowGroup 没注册');
  assert.match(seg, /danger: true/);
  assert.match(seg, /this\.#allowQqGroup\(payload\?\.groupId\)/);
  assert.match(actions, /allowQqGroup, speaker/);
});

test('直连适配器：allowGroup 加完，_allowedGroup 立刻认这个群（同一份 _cfg）', async () => {
  const { default: qqAdapter } = await import('../hub/adapters/qq/index.js');
  qqAdapter._cfg = { allowUsers: [], allowGroups: ['123456789'] };
  assert.equal(qqAdapter._allowedGroup('888888888'), false);
  assert.equal(qqAdapter.allowGroup('888888888'), true);
  assert.equal(qqAdapter._allowedGroup('888888888'), true, '新群必须立刻被直连放行判断认到');
  assert.equal(qqAdapter._allowedGroup('123456789'), true, '老群不受影响');
  assert.equal(qqAdapter._allowedGroup('777777'), false, '没加过的群仍挡');
  assert.equal(qqAdapter.allowGroup('888888888'), false, '重复加返回 false');
});

test('壳侧：「其他 → 群白名单」填写群号后走确认条，不在前端直接写配置', () => {
  assert.match(app, /\{ key: 'qqGroup', label: '群白名单', setting: 'qqGroup' \}/);
  assert.match(app, /if \(setting === 'qqGroup'\)/);
  const seg = app.slice(app.indexOf("if (setting === 'qqGroup')"), app.indexOf("if (setting === 'media')"));
  assert.match(seg, /\^\\d\{5,12\}\$/, '群号没校验');
  assert.match(seg, /sendDangerAction\('hub\/qqAllowGroup', \{ groupId: id \}/);
  assert.match(seg, /不要|不是私聊号/);
  assert.match(app, /'qq\.groups'/);
});
