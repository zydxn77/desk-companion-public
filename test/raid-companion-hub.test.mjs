// 副本陪玩开关的真机接线：隔离中枢里动作已注册、控制器已导出、指标会广播。
// 用 mock 大脑 + 独立 dataDir，不碰真库、不碰真前台（开路径由 raid-companion.test.mjs 打桩覆盖）。
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { createHub } from '../hub/index.js';

const results = [];
async function check(name, fn) {
  try { await fn(); results.push({ ok: true, name }); }
  catch (err) { results.push({ ok: false, name, error: String(err?.stack ?? err) }); }
}
const ok = (c, w) => { if (!c) throw new Error(w); };

const dir = await mkdtemp(path.join(tmpdir(), 'raid-companion-hub-'));
let hub;
try {
  await check('中枢启动：raidCompanion 控制器导出，动作已挂载', async () => {
    hub = await createHub({
      dataDir: dir, adaptersDir: path.resolve('hub/adapters'), port: 0, token: 't',
      skipLock: true, exitOnShutdown: false,
      config: { adapters: { brain: { enabled: true, config: { driver: 'mock' } } } },
    });
    ok(hub.raidCompanion && typeof hub.raidCompanion.toggle === 'function', '控制器应在导出对象里');
    ok(hub.actions, 'ActionManager 应导出');
  });

  await check('raid.companion 指标：启动时广播一次（默认关）', async () => {
    // 快照的 metrics 里应有 raid.companion
    const list = hub.state.snapshot().state?.hub?.metric ?? [];
    const hit = list.find((m) => m?.value?.id === 'raid.companion');
    ok(hit, '快照应含 raid.companion 指标');
    assert.equal(String(hit.value.value), '关');
  });

  await check('hub/raidCompanion 动作：非危险，能关（幂等，默认就关着）', async () => {
    const r = await hub.actions.request({
      id: 'hub/raidCompanion', payload: { mode: 'off' }, correlationId: 'companion-off-1',
    });
    assert.equal(r.state, 'done', JSON.stringify(r));
    assert.equal(r.result?.watching, false);
  });

  await check('关掉后 raid.companion 指标仍是「关」，不误报', async () => {
    const list = hub.state.snapshot().state?.hub?.metric ?? [];
    const hit = list.find((m) => m?.value?.id === 'raid.companion');
    ok(hit, '指标应存在');
    assert.equal(String(hit.value.value), '关');
  });
} finally {
  try { await hub?.shutdown?.(); } catch { /* 忽略 */ }
  await rm(dir, { recursive: true, force: true });
}
const failed = results.filter((r) => !r.ok);
for (const r of results) console.log(`${r.ok ? '✅' : '❌'} ${r.name}`);
for (const r of failed) console.log(`\n${r.name}\n${r.error}\n`);
console.log(`\nraid-companion-hub: ${results.length - failed.length}/${results.length} 通过`);
process.exit(failed.length ? 1 : 0);
