// T8.0 资源级权限测试：域/目录/应用范围、一次性授权、速率限制、白名单并入同一个 check()
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PermissionPolicy, scopeMatches } from '../hub/core/permission/policy.js';
import { makeDesktop } from '../hub/desktop/control.js';
import { createHub } from '../hub/index.js';

const results = [];
async function check(name, fn) {
  try { await fn(); results.push({ ok: true, name }); }
  catch (err) { results.push({ ok: false, name, error: String(err?.stack ?? err) }); }
}
const ok = (c, w) => { if (!c) throw new Error(w); };
const eq = (a, b, w) => { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${w ?? ''} 期望 ${JSON.stringify(b)}，实际 ${JSON.stringify(a)}`); };

let clock = 1_000_000;
const policy = new PermissionPolicy({ now: () => clock });
const tmp = await mkdtemp(path.join(tmpdir(), 'perm-res-'));

try {
  await check('资源级范围：精确 / 通配（域、目录）/ 不匹配一律拒', async () => {
    eq(scopeMatches('domain:api.deepseek.com', 'domain:api.deepseek.com'), true);
    eq(scopeMatches('domain:*.deepseek.com', 'domain:api.deepseek.com'), true);
    eq(scopeMatches('domain:*.deepseek.com', 'domain:evil.com'), false);
    eq(scopeMatches('dir:I:/work/*', 'dir:I:/work/notes/a.txt'), true);
    eq(scopeMatches('dir:I:/work/*', 'dir:I:/other/a.txt'), false);
    eq(scopeMatches('app:notepad', 'app:notepad.exe'), false, '应用名不做前缀匹配');

    const g = await policy.grant({ capability: 'browser.read_page_content', scope: 'domain:*.example.com', ttlMs: 60_000, by: 'user' });
    eq(policy.check({ capability: 'browser.read_page_content', scope: 'domain:a.example.com' }).allowed, true);
    eq(policy.check({ capability: 'browser.read_page_content', scope: 'domain:example.org' }).allowed, false);
    ok(g.scope, '授权记录带原始范围');
  });

  await check('一次性授权：用一次就没了，第二次拒', async () => {
    const g = await policy.grant({ capability: 'system.read_window', scope: 'window:once', ttlMs: 60_000, by: 'user', once: true });
    eq(policy.check({ capability: 'system.read_window', scope: 'window:once' }).allowed, true);
    eq(policy.check({ capability: 'system.read_window', scope: 'window:once' }).allowed, false, '第二次应拒');
    eq(policy.findValid(g.id), null, '一次性授权用掉后记录应失效');
  });

  await check('速率限制：窗口内超次数拒（RATE_LIMITED），过窗口恢复', async () => {
    await policy.grant({ capability: 'system.read_window', scope: 'window:rate', ttlMs: 600_000, by: 'user', maxUses: 2, windowMs: 10_000 });
    eq(policy.check({ capability: 'system.read_window', scope: 'window:rate' }).allowed, true);
    eq(policy.check({ capability: 'system.read_window', scope: 'window:rate' }).allowed, true);
    const third = policy.check({ capability: 'system.read_window', scope: 'window:rate' });
    eq(third.allowed, false);
    eq(third.code, 'RATE_LIMITED');
    clock += 10_001;
    eq(policy.check({ capability: 'system.read_window', scope: 'window:rate' }).allowed, true, '过窗口应恢复');
  });

  await check('固有白名单（standing）：走同一个 check，不需要用户授权；撤掉就拒', async () => {
    const p = new PermissionPolicy({ now: () => clock });
    p.setStanding([{ capability: 'desktop.open_app', scope: 'app:notepad' }]);
    eq(p.check({ capability: 'desktop.open_app', scope: 'app:notepad' }).allowed, true);
    eq(p.check({ capability: 'desktop.open_app', scope: 'app:calc' }).allowed, false);
    p.setStanding([]);
    eq(p.check({ capability: 'desktop.open_app', scope: 'app:notepad' }).allowed, false);
  });

  await check('桌面白名单并入：放行由策略判，白名单只决定「有哪些资源」', async () => {
    const p = new PermissionPolicy({ now: () => clock });
    // 用**生产的那种形状**：authorize 是入参，不是 config 里的字段。
    // （上一版把它塞进 config，导致 hub/index.js 的真实接线没被覆盖，门在真机上等于没有。）
    const desktop = makeDesktop({
      config: {
        enabled: true,
        apps: { probe: { label: '探针', cmd: process.execPath, args: ['-e', '0'] } },
      },
      log: null,
      authorize: (capability, scope) => p.check({ capability, scope }),
    });
    // 没有 standing / 授权 → 拒（哪怕在白名单里）
    let code = '';
    try { await desktop.openApp('probe'); } catch (err) { code = err.code; }
    eq(code, 'PERMISSION_DENIED', '白名单里的软件也要过权限门');
    // 白名单里的资源挂成 standing → 放行（真的 spawn 一个立即退出的进程）
    p.setStanding([{ capability: 'desktop.open_app', scope: 'app:probe' }]);
    const r = await desktop.openApp('probe');
    eq(r.ok, true);
    // 不在白名单的名字：先被白名单挡（APP_NOT_ALLOWED），根本走不到策略
    code = '';
    try { await desktop.openApp('rm-rf'); } catch (err) { code = err.code; }
    eq(code, 'APP_NOT_ALLOWED');
  });

  await check('真机接线：中枢启动后桌面白名单已挂成 standing scope', async () => {
    const hub = await createHub({
      dataDir: path.join(tmp, 'data'),
      adaptersDir: path.resolve('hub/adapters'),
      port: 0, token: 't', skipLock: true, exitOnShutdown: false,
      config: { adapters: {} },
    });
    try {
      const st = hub.permissions.standing();
      ok(st.length >= 3, `standing 至少要有几个白名单项，实际 ${st.length}`);
      ok(st.some((s) => s.capability === 'desktop.open_app'), '要有桌面软件');
      ok(st.some((s) => s.scope === 'window:*'), '要有窗口');
      eq(hub.permissions.check({ capability: 'desktop.open_app', scope: 'app:definitely-not-listed' }).allowed, false, '未登记的资源仍要拒');
    } finally {
      await hub.shutdown(0, 'test').catch(() => {});
    }
  });
} finally {
  await rm(tmp, { recursive: true, force: true }).catch(() => {});
  const failed = results.filter((r) => !r.ok);
  for (const r of results) console.log(`${r.ok ? '✅' : '❌'} ${r.name}`);
  for (const r of failed) console.log(`\n${r.name}\n${r.error}\n`);
  console.log(`\n${results.length - failed.length}/${results.length} 通过`);
  process.exit(failed.length ? 1 : 0);
}
