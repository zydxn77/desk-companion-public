// V2 #5（界面入口）契约测试：账本只读视图 + 四块写的动作链路
//
// 壳上的四个入口（目标 / 记忆纠错·撤回 / 观察授权·撤销 / 浏览器只读开关）都靠这条链：
//   ledger:read（只读，不进五类封套） → 动作（有审计、有确认） → 再读一遍
// 这里测的就是这条链，不测像素。真机走查看 docs/evidence/2026-11-15/ledger-walkthrough.md。
import WebSocket from 'ws';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createHub } from '../hub/index.js';

const results = [];
async function check(name, fn) {
  try { await fn(); results.push({ ok: true, name }); }
  catch (err) { results.push({ ok: false, name, error: String(err?.stack ?? err) }); }
}
const ok = (c, w) => { if (!c) throw new Error(w); };
const eq = (a, b, w) => { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${w ?? ''} 期望 ${JSON.stringify(b)}，实际 ${JSON.stringify(a)}`); };

const tmpRoot = await mkdtemp(path.join(tmpdir(), 'ledger-'));
let hub = null;
let ws = null;

// 走壳的路：动作 → 可能在 confirming 停下 → 确认 → 等终态
async function shellAction(id, payload) {
  const cid = `c-${id}-${Math.random().toString(16).slice(2)}`;
  const r = await hub.actions.request({ id, payload, correlationId: cid, origin: 'shell' });
  if (r.state === 'confirming') {
    const waiting = hub.actions.waitTerminal(cid, 5000);
    const c = hub.actions.confirm(cid, 'shell');
    if (!c.ok) throw new Error(`确认失败：${c.reason}`);
    return await waiting;
  }
  return r;
}

async function ledger() {
  return hub.gateway.governanceView();
}

try {
  hub = await createHub({
    dataDir: path.join(tmpRoot, 'data'),
    adaptersDir: path.resolve('hub/adapters'),
    port: 0, token: 't', skipLock: true, exitOnShutdown: false,
    config: {
      adapters: {
        // mock 驱动不联网也能起，记忆库跟着 memDir 建起来 —— 记忆纠错要用到它
        brain: { enabled: true, config: { driver: 'mock', storageDir: path.join(tmpRoot, 'brain') } },
        // 浏览器保持默认不开适配器；浏览器子系统是中枢内建的，这一刀测的是「连/断 + 失败可见」
        browser: { enabled: false, config: { port: 9222 } },
      },
    },
  });
  await new Promise((r) => setTimeout(r, 400));

  await check('账本只读视图：一次给全四块（目标/授权/推断/浏览器）', async () => {
    const v = await ledger();
    ok(v, '要读到视图');
    ok(Array.isArray(v.goals), 'goals 要是数组');
    ok(Array.isArray(v.grants), 'grants 要是数组');
    ok(Array.isArray(v.candidates), 'candidates 要是数组');
    // T8.0：桌面三件事也进了权限名单（资源级）；2026-11-27 又加了 7 项 Windows 授权
    // 不再写死数量，只守住下限与关键项，以后加授权项不用反复改这里
    ok(v.capabilities.length >= 11, `能力至少 11 条，实际 ${v.capabilities.length}`);
    ok(v.capabilities.some((c) => c.id === 'desktop.open_app'), '桌面软件要在名单里');
    ok(v.capabilities.some((c) => c.id === 'windows.uia_act'), 'Windows 后台操作要在名单里');
    ok(v.capabilities.every((c) => c.id && c.scope && c.sensitive), '每条要有 id/scope/sensitive');
    ok(!v.browser.connected, '浏览器默认没连');
    eq(v.grantLimits.highMaxTtlMs, 30 * 60 * 1000, 'high 敏上限要下发（M2）');
  });

  await check('WS：ledger:read 有 ledger 回包（带 rid，view 原样）', async () => {
    ws = new WebSocket(`ws://127.0.0.1:${hub.port}`, { headers: { 'x-hub-token': 't' } });
    await new Promise((res, rej) => { ws.once('open', res); ws.once('error', rej); });
    ws.send(JSON.stringify({ t: 'hello', want: 'snapshot' }));
    const reply = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('3 秒没等到 ledger')), 3000);
      ws.on('message', (raw) => {
        const m = JSON.parse(raw.toString());
        if (m.t === 'ledger') { clearTimeout(timer); resolve(m); }
      });
      ws.send(JSON.stringify({ t: 'ledger:read', rid: 'r-ledger' }));
    });
    ok(reply.rid === 'r-ledger', 'rid 应原样带回');
    ok(reply.view && Array.isArray(reply.view.goals), 'view 里要有 goals');
  });

  await check('观察授权：先要确认，确认后进账；high 敏授一天被夹到 30 分钟', async () => {
    const wait = await hub.actions.request({
      id: 'hub/permissionGrant',
      payload: { capability: 'browser.read_page_content', scope: 'page_content', ttlMinutes: 1440 },
      correlationId: 'c-grant-high',
      origin: 'shell',
    });
    eq(wait.state, 'confirming', '授权是危险动作，应先要确认');
    const cid = 'c-grant-high';
    const done = hub.actions.waitTerminal(cid, 5000);
    ok(hub.actions.confirm(cid, 'shell').ok, '确认应成功');
    const t = await done;
    eq(t.state, 'done', '确认后应执行完');
    eq(t.result.expiresAt - t.result.grantedAt, 30 * 60 * 1000, 'high 敏授 1440 分钟只会拿到 30 分钟');

    const v = await ledger();
    eq(v.grants.length, 1, '账上应有一条授权');
    eq(v.grants[0].capability, 'browser.read_page_content');
    ok(v.grants[0].sensitive === 'high', '要带敏感级，壳才说得清为什么只有 30 分钟');
  });

  await check('观察授权：撤销后账上没了', async () => {
    const v = await ledger();
    const t = await shellAction('hub/permissionRevoke', { id: v.grants[0].id });
    eq(t.state, 'done', '撤销应成功');
    const after = await ledger();
    eq(after.grants.length, 0, '撤销后不应还有有效授权');
  });

  await check('目标：提 → 确认 → 开始 → 记进度 → 完成', async () => {
    const created = await shellAction('hub/goalCreate', { title: '把 V2 的刀切完', source: 'user' });
    eq(created.state, 'done', '目标应建好');
    const id = created.result.id;
    eq(created.result.status, 'PROPOSED', '新建的一律 PROPOSED —— 连他亲手提的也要点一下确认（状态机这么定的）');

    const v1 = await ledger();
    ok(v1.goals.some((g) => g.id === id), '账上应出现这个目标');

    await shellAction('hub/goalUpdate', { id, op: 'confirm' });
    await shellAction('hub/goalUpdate', { id, op: 'activate' });
    const prog = await shellAction('hub/goalUpdate', { id, op: 'progress', progress: 0.4 });
    eq(prog.state, 'done', '记进度应成功');
    const v2 = await ledger();
    const g = v2.goals.find((x) => x.id === id);
    eq(g.status, 'ACTIVE', '目标应在进行中');
    eq(g.progress, 0.4, '进度应是 0.4');

    await shellAction('hub/goalUpdate', { id, op: 'complete' });
    const v3 = await ledger();
    eq(v3.goals.find((x) => x.id === id).status, 'COMPLETED', '应能完成');
  });

  await check('记忆：改（旧正文进历史，by=user）与撤（软撤，列表里不再出现）', async () => {
    const brain = hub.registry.get('brain').instance;
    const added = await brain.onAction({ id: 'memory.add', payload: { text: '他喜欢喝美式' } });
    const id = added.fact.id;

    const edited = await shellAction('memory.correct', { id, text: '他喜欢喝冰美式' });
    eq(edited.state, 'done', '改记忆应成功');
    const rows = brain.memoryList();
    const row = rows.find((r) => r.id === id);
    eq(row.text, '他喜欢喝冰美式', '正文应改掉');
    ok(row.revisions.some((r) => r.action === 'edited' && r.prevText === '他喜欢喝美式'), '旧正文要进修订史');
    ok(row.revisions.some((r) => r.action === 'edited' && r.by === 'user'), '壳发起的改应记成 user');

    const retracted = await shellAction('memory.retract', { id });
    eq(retracted.state, 'done', '撤回应成功');
    ok(!brain.memoryList().some((r) => r.id === id), '撤回后不该再出现在有效记忆里');
  });

  await check('浏览器只读：连不上要说清（failed + lastError），不许静默', async () => {
    const r = await shellAction('browser.start', {});
    eq(r.state, 'failed', '本机没开调试端口时应失败');
    const v = await ledger();
    ok(!v.browser.connected, '仍然是没连');
    ok(v.browser.lastError, '要留下失败原因，壳才能显示「上次失败」');
  });
} finally {
  try { ws?.close(); } catch { /* 已关 */ }
  try { await hub?.shutdown(0, 'test'); } catch { /* 已退 */ }
  await rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
  const failed = results.filter((r) => !r.ok);
  for (const r of results) console.log(`${r.ok ? '✅' : '❌'} ${r.name}`);
  for (const r of failed) console.log(`\n${r.name}\n${r.error}\n`);
  console.log(`\n${results.length - failed.length}/${results.length} 通过`);
  process.exit(failed.length ? 1 : 0);
}
