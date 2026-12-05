// V2 T3.1–T3.4 契约测试：能力登记 / 授权策略 / 观察存储 / 解释与候选
//
// 只测 core，不起中枢。重点守三条硬规矩：
//   1) 只有用户能授，范围不许是全范围；
//   2) 观察不能活得比授权久；撤销授权要连数据一起清；
//   3) 观察推断**无论置信度多高**都不能自动升级成长期记忆。
import { CAPABILITIES, listCapabilities, getCapability, assertCapability } from '../hub/core/permission/capabilities.js';
import { PermissionPolicy, maxTtlFor } from '../hub/core/permission/policy.js';
import { ObservationStore } from '../hub/core/observation/store.js';
import { interpret, toCandidate, canAutoPromote, CandidateStore } from '../hub/core/observation/interpretation.js';

const results = [];
async function check(name, fn) {
  try { await fn(); results.push({ ok: true, name }); console.log(`✅ ${name}`); }
  catch (err) { results.push({ ok: false, name, error: String(err?.stack ?? err) }); console.log(`❌ ${name}\n   ${err?.message ?? err}`); }
}
const ok = (c, w) => { if (!c) throw new Error(w); };
const eq = (a, b, w) => { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${w ?? ''} 期望 ${JSON.stringify(b)}，实际 ${JSON.stringify(a)}`); };
const throwsCode = (fn, code, w) => {
  try { fn(); } catch (err) { eq(err?.code, code, `${w} 错误码`); return err; }
  throw new Error(`${w ?? ''} 应该抛错但没抛`);
};
const throwsCodeAsync = async (p, code, w) => {
  try { await p; } catch (err) { eq(err?.code, code, `${w} 错误码`); return err; }
  throw new Error(`${w ?? ''} 应该抛错但没抛`);
};

try {
  // —— T3.1 能力登记 ——
  await check('能力登记：有名单、可枚举、没登记的一律拒', async () => {
    const list = listCapabilities();
    ok(list.length >= 3, '至少三条');
    ok(list.some((c) => c.id === 'browser.read_active_tab'));
    ok(getCapability('browser.read_active_tab'), '能查');
    ok(!getCapability('browser.read_password'), '没登记的不存在');
    throwsCode(() => assertCapability('browser.read_password'), 'UNKNOWN_CAPABILITY', '未登记能力');
    ok(CAPABILITIES.every((c) => c.id && c.label && c.scope), '每条都要有 id/label/scope');
  });

  // —— T3.2 授权策略 ——
  let clock = 1000;
  const policy = new PermissionPolicy({ now: () => clock });

  await check('授权：只有用户能授；范围和有效期必须写', async () => {
    await throwsCodeAsync(policy.grant({ capability: 'browser.read_active_tab', scope: 'active_tab' }), 'GRANT_NOT_BY_USER', '没写 by');
    await throwsCodeAsync(policy.grant({ capability: 'browser.read_active_tab', scope: 'active_tab', by: 'model' }), 'GRANT_NOT_BY_USER', '模型自己授');
    await throwsCodeAsync(policy.grant({ capability: 'browser.read_active_tab', scope: '*', by: 'user' }), 'BAD_SCOPE', '全范围');
    await throwsCodeAsync(policy.grant({ capability: 'browser.read_active_tab', scope: '', by: 'user' }), 'BAD_SCOPE', '空范围');
    await throwsCodeAsync(policy.grant({ capability: 'browser.read_active_tab', scope: 'active_tab', ttlMs: 0, by: 'user' }), 'BAD_TTL', 'ttl=0');
    await throwsCodeAsync(policy.grant({ capability: '不存在的能力', scope: 'x', by: 'user' }), 'UNKNOWN_CAPABILITY', '未登记能力');
  });

  await check('授权：能查、范围不对不给、到期不给', async () => {
    clock = 10_000;
    const g = await policy.grant({ capability: 'browser.read_active_tab', scope: 'active_tab', ttlMs: 60_000, by: 'user' });
    ok(g.id && g.expiresAt === clock + 60_000, '有效期按 ttl 算');
    eq(policy.check({ capability: 'browser.read_active_tab', scope: 'active_tab' }).allowed, true);
    eq(policy.check({ capability: 'browser.read_active_tab', scope: 'page_content' }).allowed, false, '范围不符');
    eq(policy.check({ capability: 'system.read_window' }).allowed, false, '能力不符');
    clock += 60_001;
    eq(policy.check({ capability: 'browser.read_active_tab', scope: 'active_tab' }).allowed, false, '到期后不给');
    ok(policy.list({ includeExpired: true }).length === 1, '到期记录还在（审计要能看见）');
    eq(policy.list().length, 0, '有效授权里没有它');
  });

  // —— M2：high 敏（page_content）TTL 硬上限 ——
  // §14.4：high 敏「单次或 ≤30min」。授一天也必须被夹，且夹取在落盘之前。
  await check('M2：high 敏授 24h 被夹到 30 分钟，低敏不受影响', async () => {
    clock = 30_000;
    const day = 24 * 3600 * 1000;
    const halfHour = 30 * 60 * 1000;

    eq(maxTtlFor('browser.read_page_content'), halfHour, 'high 敏的硬上限');
    eq(maxTtlFor('browser.read_active_tab'), day, 'low 敏仍是 24h');

    const high = await policy.grant({
      capability: 'browser.read_page_content', scope: 'page_content', ttlMs: day, by: 'user',
    });
    eq(high.expiresAt - high.grantedAt, halfHour, '授 24h 只拿到 30 分钟');
    eq(high.ttlRequestedMs, day, '原始请求留档（审计能看出被夹过）');
    eq(high.sensitive, 'high', '记下敏感级');
    // 到期边界：30 分钟整还在，多 1 毫秒就不在
    clock = high.expiresAt;
    eq(policy.check({ capability: 'browser.read_page_content', scope: 'page_content' }).allowed, false, '到点即失效');
    clock = high.expiresAt - 1;
    eq(policy.check({ capability: 'browser.read_page_content', scope: 'page_content' }).allowed, true, '差 1 毫秒仍有效');

    // 单次授权：比上限还短，就按他要的短
    clock = 40_000;
    const single = await policy.grant({
      capability: 'browser.read_page_content', scope: 'page_content', ttlMs: 60_000, by: 'user',
    });
    eq(single.expiresAt - single.grantedAt, 60_000, '单次授权按请求的时长');

    // 低敏仍可授一天
    const low = await policy.grant({
      capability: 'browser.read_active_tab', scope: 'active_tab', ttlMs: day, by: 'user',
    });
    eq(low.expiresAt - low.grantedAt, day, 'low 敏没被误夹');
  });

  await check('撤销：撤销后立刻失效；撤销不存在的报 NO_GRANT', async () => {
    clock = 20_000;
    const g = await policy.grant({ capability: 'system.read_window', scope: 'window', by: 'user' });
    eq(policy.check({ capability: 'system.read_window', scope: 'window' }).allowed, true);
    const revoked = await policy.revoke(g.id);
    eq(revoked.id, g.id);
    eq(policy.check({ capability: 'system.read_window', scope: 'window' }).allowed, false);
    await throwsCodeAsync(policy.revoke('不存在'), 'NO_GRANT');
  });

  await check('范围必填：省略 scope 不等于通配（复核 #6）', async () => {
    clock = 25_000;
    await policy.grant({ capability: 'browser.read_active_tab', scope: 'active_tab', by: 'user' });
    eq(policy.check({ capability: 'browser.read_active_tab' }).allowed, false, '省略范围应拒');
    eq(policy.check({ capability: 'browser.read_active_tab', scope: 'page_content' }).allowed, false, '范围不符应拒');
  });

  await check('时间只认内部时钟：调用方传 at 不能把过期授权复活（复核 #4）', async () => {
    clock = 40_000;
    await policy.grant({ capability: 'system.read_window', scope: 'window', ttlMs: 1000, by: 'user' });
    clock = 50_000;   // 早过期了
    eq(policy.check({ capability: 'system.read_window', scope: 'window', at: 0 }).allowed, false, '传 at 不该生效');
  });

  await check('findValid 同样不认调用方的 at（Phase3 复核遗留口子）', async () => {
    clock = 60_000;
    const g = await policy.grant({ capability: 'browser.read_active_tab', scope: 'active_tab', ttlMs: 500, by: 'user' });
    clock = 70_000;   // 过期
    eq(policy.findValid(g.id), null, '过期后 findValid 应为 null');
    eq(policy.findValid(g.id, { at: 0 }), null, '传 at 也不能复活');
  });

  await check('观察 store：list/get 也不认调用方的 at', async () => {
    let now = 1000;
    const store = new ObservationStore({ now: () => now });
    const o = store.add({ source: 'browser', type: 'active_tab', data: {}, permissionRef: 'g1', ttlMs: 500 });
    now = 5000;   // 过期
    eq(store.list({ at: 0 }), [], '传 at 不该读到过期观察');
    eq(store.get(o.id, { at: 0 }), null, '同上');
  });

  await check('落盘：grant 写盘、重建后 load 能读回来', async () => {
    let saved = null;
    const p = new PermissionPolicy({ now: () => 30_000, persist: { load: async () => saved ?? [], save: async (rows) => { saved = rows; } } });
    const g = await p.grant({ capability: 'browser.read_active_tab', scope: 'active_tab', by: 'user' });
    ok(Array.isArray(saved) && saved.length === 1, '应写盘');
    const p2 = new PermissionPolicy({ now: () => 30_000, persist: { load: async () => saved, save: async () => {} } });
    await p2.load();
    eq(p2.check({ capability: 'browser.read_active_tab', scope: 'active_tab' }).allowed, true);
    eq(p2.list()[0].id, g.id);
  });

  // —— T3.3 观察存储 ——
  await check('观察：必须带 permissionRef；有效期不许超过授权', async () => {
    const store = new ObservationStore({ now: () => 1000 });
    throwsCode(() => store.add({ source: 'browser', type: 'active_tab', data: {} }), 'NO_PERMISSION_REF', '没授权引用');
    const o = store.add({ source: 'browser', type: 'active_tab', data: { a: 1 }, permissionRef: 'g1', ttlMs: 600_000, hardExpiresAt: 61_000 });
    eq(o.expiresAt, 61_000, '被授权的有效期压住');
    eq(store.list().length, 1);
  });

  await check('观察：过期就连 list/get 都拿不到；purge 清掉', async () => {
    let now = 1000;
    const store = new ObservationStore({ now: () => now });
    const o = store.add({ source: 'browser', type: 'active_tab', data: {}, permissionRef: 'g1', ttlMs: 5000 });
    now = 7000;
    eq(store.list().length, 0);
    eq(store.get(o.id), null);
    eq(store.purgeExpired(), 1);
    eq(store.size, 0);
  });

  await check('观察：撤销授权时按 permissionRef 一起清', async () => {
    const store = new ObservationStore({ now: () => 1000 });
    store.add({ source: 'browser', type: 'active_tab', data: {}, permissionRef: 'gA', ttlMs: 10_000 });
    store.add({ source: 'browser', type: 'active_tab', data: {}, permissionRef: 'gB', ttlMs: 10_000 });
    eq(store.dropByPermission('gA'), 1);
    eq(store.list().length, 1);
    eq(store.list()[0].permissionRef, 'gB');
  });

  // —— T3.4 解释与候选 ——
  await check('解释：必须指向一条观察，置信度 0–1', async () => {
    throwsCode(() => interpret({ hypothesis: 'x' }), 'NO_OBSERVATION');
    throwsCode(() => interpret({ observation: { id: 'o1' }, hypothesis: '' }), 'EMPTY_HYPOTHESIS');
    throwsCode(() => interpret({ observation: { id: 'o1' }, hypothesis: 'x', confidence: 1.5 }), 'BAD_CONFIDENCE');
    const inf = interpret({ observation: { id: 'o1', source: 'browser', type: 'active_tab', capturedAt: 1 }, hypothesis: '他可能在找资料', confidence: 0.8 });
    eq(inf.evidence[0].ref, 'o1', '证据要能回到原始观察');
    eq(inf.confidence, 0.8);
  });

  await check('底线：观察推断哪怕置信度 0.99 也不能自动进长期记忆', async () => {
    const inf = interpret({ observation: { id: 'o1', source: 'browser', type: 'active_tab', capturedAt: 1 }, hypothesis: '他喜欢这个游戏', confidence: 0.99 });
    const c = toCandidate({ interpretation: inf, text: '他喜欢这个游戏' });
    eq(c.requiresConfirmation, true, '要人确认');
    eq(canAutoPromote(c), false, '不许自动升级');
    // 只有"用户明说"的才允许自动落
    const userSaid = toCandidate({ interpretation: inf, text: '我最近在学驾照', userStated: true });
    eq(canAutoPromote(userSaid), true);
    eq(userSaid.requiresConfirmation, false);
  });

  await check('候选队列：放进去、取出来一次、拒绝就没了', async () => {
    const store = new CandidateStore();
    const inf = interpret({ observation: { id: 'o1', source: 'browser', type: 'active_tab', capturedAt: 1 }, hypothesis: 'x' });
    const c = toCandidate({ interpretation: inf, text: 'x' });
    store.add(c);
    eq(store.size, 1);
    eq(store.get(c.id).id, c.id);
    eq(store.take(c.id).id, c.id, '取出');
    eq(store.size, 0);
    eq(store.take(c.id), null, '只能取一次');
    store.add(c);
    eq(store.reject(c.id), true);
    eq(store.size, 0);
  });
} finally {
  const failed = results.filter((r) => !r.ok);
  for (const r of failed) console.log(`\n${r.name}\n${r.error}\n`);
  console.log(`\n${results.length - failed.length}/${results.length} 通过`);
  process.exit(failed.length ? 1 : 0);
}
