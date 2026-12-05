// 冒烟测试：只读探测 + 游戏态读取 + 钩子 + 动作分发。
// 不真卸语音、不重启中枢、不碰任何进程。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { collectStatus, ACTIONS, gameState } from '../index.mjs';
import { installHook, removeHook, hookExists, hookPath } from '../lib/hook.mjs';
import { HUB_GAME_FILE, readJson } from '../lib/paths.mjs';

let pass = 0;
const t = (name, fn) => {
  try { fn(); console.log('PASS', name); pass++; }
  catch (e) { console.log('FAIL', name, '::', e.message); process.exitCode = 1; }
};
const ta = async (name, fn) => {
  try { await fn(); console.log('PASS', name); pass++; }
  catch (e) { console.log('FAIL', name, '::', e.stack); process.exitCode = 1; }
};

await ta('collectStatus 能返回结构化的 items/ports/game', async () => {
  const s = await collectStatus();
  assert.equal(typeof s.ok, 'boolean');
  assert.ok(Array.isArray(s.items));
  const ids = s.items.map((i) => i.id);
  for (const need of ['hub', 'voice', 'qq', 'brain', 'autostart', 'memory']) {
    assert.ok(ids.includes(need), `缺 item ${need}`);
  }
  assert.equal(s.ports.voice, 9882);
  assert.ok('on' in s.game);
});

await ta('当前真实端口状态一致（中枢/QQ/语音在跑则为 ok）', async () => {
  const s = await collectStatus();
  const hub = s.items.find((i) => i.id === 'hub');
  const voice = s.items.find((i) => i.id === 'voice');
  assert.equal(hub.port, 8790);
  assert.equal(voice.port, 9882);
  assert.ok(['ok', 'bad'].includes(hub.state));
});

t('游戏态以中枢写的文件为准，本模块只读', () => {
  const api = gameState();
  const disk = readJson(HUB_GAME_FILE, {}) || {};
  assert.equal(!!api.on, !!disk.on, 'gameState() 应直接反映中枢状态文件');
  assert.ok(!('voiceUnloaded' in api), '本地不再维护 voiceUnloaded 缓存');
});

t('开机恢复钩子可装可删，内容指向 cli.mjs game-off --boot', () => {
  const existed = hookExists();
  const r = installHook();
  assert.equal(r.ok, true);
  assert.equal(hookExists(), true);
  const body = fs.readFileSync(hookPath(), 'utf8');
  assert.ok(body.includes('game-off'));
  assert.ok(body.includes('--boot'));
  const d = removeHook();
  assert.equal(d.ok, true);
  assert.equal(hookExists(), false);
  if (existed) installHook(); // 复原
});

t('ACTIONS 覆盖七个动作且含危险标记', () => {
  assert.equal(ACTIONS.length, 7);
  const gameOn = ACTIONS.find((a) => a.id === 'game-on');
  assert.equal(gameOn.danger, true);
  const gameOff = ACTIONS.find((a) => a.id === 'game-off');
  assert.equal(gameOff.danger, false);
  assert.ok(!ACTIONS.some((a) => a.id === 'restart-hub'), '新方案不再重启中枢');
});

console.log(`\nsmoke: ${pass} 通过`);
