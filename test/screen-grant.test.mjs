// 看屏授权测试 —— 陪玩截图被权限拒的修复
import test from 'node:test';
import assert from 'node:assert/strict';
import { makeScreenGrant } from '../hub/core/play/screen-grant.js';

// 内存版 PermissionPolicy（只实现 screen-grant 用到的三个方法）
function fakePermissions(opts = {}) {
  const rows = new Map();
  let seq = 0;
  let t = opts.now ?? 1_000_000;
  return {
    check({ capability, scope }) {
      const g = [...rows.values()].find((x) => x.capability === capability && x.scope === scope && x.expiresAt > t);
      return g ? { allowed: true, grant: g } : { allowed: false, reason: '没有有效授权' };
    },
    async grant({ capability, scope, ttlMs, by, purpose }) {
      if (opts.failGrant) throw new Error(opts.failGrant);
      if (by !== 'user') throw new Error('只有用户能授予观察权限');
      const g = { id: `g${++seq}`, capability, scope, ttlMs, by, purpose, expiresAt: t + ttlMs };
      rows.set(g.id, g);
      return { ...g };
    },
    async revoke(id) {
      if (!rows.delete(id)) throw new Error('没有这条授权');
    },
    _rows: rows,
    _advance(ms) { t += ms; },
    _time() { return t; },
    _count() { return rows.size; },
  };
}

test('acquire 申请截图授权；ensure 命中不重复申请', async () => {
  const p = fakePermissions();
  let clock = p._time();
  const g = makeScreenGrant({ permissions: p, now: () => clock });
  const r1 = await g.acquire();
  assert.equal(r1.ok, true);
  assert.equal(r1.mode, 'granted');
  assert.equal(p._count(), 1);
  const granted = [...p._rows.values()][0];
  assert.equal(granted.capability, 'desktop.screenshot');
  assert.equal(granted.scope, 'desktop');
  assert.equal(granted.by, 'user');

  const r2 = await g.ensure();
  assert.equal(r2.mode, 'valid');
  assert.equal(p._count(), 1, '有效授权不重复申请');
});

test('release 撤销授权；holders 计数防关一个撤掉另一个', async () => {
  const p = fakePermissions();
  const g = makeScreenGrant({ permissions: p, now: () => p._time() });
  await g.acquire();
  await g.acquire();          // 模拟两个开关都持有（切换瞬间）
  assert.equal(g.state().holders, 2);
  await g.release();
  assert.equal(p._count(), 1, '还有一个 holder，不撤');
  assert.equal(g.state().mode ?? g.state().active, true);
  await g.release();
  assert.equal(p._count(), 0, '最后一个 holder 释放才撤');
  assert.equal(g.state().active, false);
});

test('快到期自动续期', async () => {
  const p = fakePermissions();
  const g = makeScreenGrant({ permissions: p, now: () => p._time(), renewBeforeMs: 2 * 60_000 });
  await g.acquire();
  p._advance(29 * 60_000);    // 剩 1 分钟 < 2 分钟阈值（模块与权限库共用此时钟）
  const r = await g.ensure();
  assert.equal(r.mode, 'granted');
  assert.equal(p._count(), 1, '续期后仍只有一条有效授权');
  assert.ok(g.state().expiresAt - p._time() > 2 * 60_000, '新的到期时间在远处');
});

test('用户中途手动撤销 → ensure 自动重授', async () => {
  const p = fakePermissions();
  const g = makeScreenGrant({ permissions: p, now: () => p._time() });
  await g.acquire();
  for (const row of [...p._rows.values()]) await p.revoke(row.id);
  assert.equal(p.check({ capability: 'desktop.screenshot', scope: 'desktop' }).allowed, false);
  const r = await g.ensure();
  assert.equal(r.ok, true);
  assert.equal(r.mode, 'granted');
  assert.equal(p._count(), 1, '自动重授成功');
});

test('申请失败不抛异常，返回 ok:false', async () => {
  const p = fakePermissions({ failGrant: '授权服务挂了' });
  const g = makeScreenGrant({ permissions: p, now: () => p._time() });
  const r = await g.acquire();
  assert.equal(r.ok, false);
  assert.match(r.error, /授权服务挂了/);
  assert.equal(g.state().holders, 0, '失败不占 holder');
  assert.equal(g.state().active, false);
});

test('release 时授权已过期/被撤 → 当正常收尾', async () => {
  const p = fakePermissions();
  const g = makeScreenGrant({ permissions: p, now: () => p._time() });
  await g.acquire();
  for (const row of [...p._rows.values()]) await p.revoke(row.id);
  const r = await g.release();
  assert.equal(r.ok, true);
  assert.equal(r.mode, 'already-gone');
});

test('截图授权只覆盖 desktop.screenshot，不给键鼠', async () => {
  const p = fakePermissions();
  const g = makeScreenGrant({ permissions: p, now: () => p._time() });
  await g.acquire();
  const caps = [...p._rows.values()].map((x) => x.capability);
  assert.deepEqual(caps, ['desktop.screenshot']);
  assert.equal(p.check({ capability: 'desktop.click', scope: 'desktop' }).allowed, false);
  assert.equal(p.check({ capability: 'desktop.type_text', scope: 'desktop' }).allowed, false);
});

test('接线断言：两个截图回调前都 ensure；两个开关都 acquire/release', async () => {
  const { readFile } = await import('node:fs/promises');
  const idx = await readFile(new URL('../hub/index.js', import.meta.url), 'utf8');
  const ensures = idx.match(/screenshot: async \(\) => \{ await screenGrant\.ensure\(\); return desktop\.screenshot\(\); \}/g) ?? [];
  assert.equal(ensures.length, 2, '两个陪玩截图回调都包了 ensure');
  assert.ok(idx.includes('const screenGrant = makeScreenGrant({'), '中枢构造了 screenGrant');
  const acquires = idx.match(/await screenGrant\.acquire\(\)/g) ?? [];
  assert.equal(acquires.length, 2, '两个开关开时都 acquire');
  const releases = idx.match(/await screenGrant\.release\(\)/g) ?? [];
  assert.ok(releases.length >= 3, '两个开关关时 + 互斥切换都 release');
});
