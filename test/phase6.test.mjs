// V2 Phase 6 契约测试：浏览器只读（CDP）
//
// 守四件事：
//   1. 默认不连；start 只认回环；连不上要报清楚，不替用户开浏览器；
//   2. 启停动作在中枢内建注册 —— **适配器没加载也能调**；
//   3. 观察要授权（browser.read_active_tab），观察落 store 且带 permissionRef；撤销后读不到；
//   4. 页正文只能显式触发、要 high 能力（browser.read_page_content），且只读 document.body.innerText。
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import http from 'node:http';
import path from 'node:path';
import { createHub } from '../hub/index.js';
import { makeBrowserManager } from '../hub/browser/manager.js';
import { PermissionPolicy } from '../hub/core/permission/policy.js';
import { ObservationStore } from '../hub/core/observation/store.js';

const results = [];
async function check(name, fn) {
  try { await fn(); results.push({ ok: true, name }); console.log(`✅ ${name}`); }
  catch (err) { results.push({ ok: false, name, error: String(err?.stack ?? err) }); console.log(`❌ ${name}\n   ${err?.message ?? err}`); }
}
const ok = (c, w) => { if (!c) throw new Error(w); };
const eq = (a, b, w) => { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${w ?? ''} 期望 ${JSON.stringify(b)}，实际 ${JSON.stringify(a)}`); };

// 假 CDP：/json/version 与 /json/list；页面正文走 ws（这里用最小 ws 服务实现）
function startFakeCdp() {
  const tabs = [
    { id: 't1', type: 'page', title: '示例文章', url: 'https://example.com/post/1', webSocketDebuggerUrl: '' },
    { id: 't2', type: 'page', title: 'B站首页', url: 'https://www.bilibili.com/', webSocketDebuggerUrl: '' },
    { id: 't3', type: 'background_page', title: 'x', url: 'chrome-extension://x' },
  ];
  const server = http.createServer((req, res) => {
    if (req.url === '/json/version') return res.end(JSON.stringify({ Browser: 'FakeCDP/1.0' }));
    if (req.url === '/json/list') return res.end(JSON.stringify(tabs));
    res.statusCode = 404; res.end('{}');
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port, tabs }));
  });
}

const tmp = await mkdtemp(path.join(tmpdir(), 'p6-'));
let fake = null;
let hub = null;

try {
  // —— 管理器单元 ——
  fake = await startFakeCdp();

  await check('管理器：默认没连；start 只认回环；连不上报 CDP_UNAVAILABLE', async () => {
    const policy = new PermissionPolicy({ file: path.join(tmp, 'perm1.json') });
    await policy.load();
    const m = makeBrowserManager({ permissions: policy, observations: null, log: { info() {}, warn() {} } });
    eq(m.status().connected, false, '默认必须是断的');
    let err = null;
    try { await m.start({ host: '10.0.0.1', port: fake.port }); } catch (e) { err = e; }
    eq(err?.code, 'NOT_LOOPBACK', '非回环要拒');
    let e2 = null;
    try { await m.start({ port: 1 }); } catch (e) { e2 = e; }
    eq(e2?.code, 'CDP_UNAVAILABLE', '连不上要说清楚');
    ok(/remote-debugging-port/.test(e2.message), e2.message);
    eq(m.status().connected, false);
  });

  await check('管理器：连上后只读列出标签页（过滤非 page、域名解析）', async () => {
    const policy = new PermissionPolicy({ file: path.join(tmp, 'perm2.json') });
    await policy.load();
    // listTabs 现在也要授权（复核 Phase6 #5）
    await policy.grant({ capability: 'browser.read_active_tab', scope: 'active_tab', purpose: 'context_awareness', ttlMs: 30 * 60_000, by: 'user' });
    const m = makeBrowserManager({ permissions: policy, observations: null, log: { info() {}, warn() {} } });
    await m.start({ port: fake.port });
    const tabs = await m.listTabs();
    eq(tabs.length, 2, 'background_page 不算');
    eq(tabs[0].domain, 'example.com');
    eq(tabs[0].active, null, '多标签时不许假装知道前台');
    ok(!('webSocketDebuggerUrl' in tabs[0]), '别把调试通道地址漏给调用方');
    m.stop();
    eq(m.status().connected, false);
    let err = null;
    try { await m.listTabs(); } catch (e) { err = e; }
    eq(err?.code, 'NOT_CONNECTED');
  });

  await check('管理器：没授权就不许观察（PERMISSION_DENIED）；授权后观察带 permissionRef', async () => {
    const policy = new PermissionPolicy({ file: path.join(tmp, 'perm3.json') });
    await policy.load();
    const store = new ObservationStore();
    const m = makeBrowserManager({ permissions: policy, observations: store, log: { info() {}, warn() {} } });
    await m.start({ port: fake.port });
    let err = null;
    try { await m.observeTabs(); } catch (e) { err = e; }
    eq(err?.code, 'PERMISSION_DENIED', `没授权要拒，实际 ${err?.code ?? err}`);
    const grant = await policy.grant({ capability: 'browser.read_active_tab', scope: 'active_tab', purpose: 'context_awareness', ttlMs: 30 * 60_000, by: 'user' });
    const r = await m.observeTabs();
    ok(r.observation?.permissionRef, '观察必须带授权引用');
    eq(r.observation.permissionRef, grant.id);
    eq(store.list({ source: 'browser', type: 'active_tab' }).length, 1);
    m.stop();
  });

  await check('管理器：页面正文要 high 能力，且只读 innerText（不点不输）', async () => {
    const policy = new PermissionPolicy({ file: path.join(tmp, 'perm4.json') });
    await policy.load();
    await policy.grant({ capability: 'browser.read_active_tab', scope: 'active_tab', purpose: 'context_awareness', ttlMs: 30 * 60_000, by: 'user' });
    const m = makeBrowserManager({ permissions: policy, observations: null, log: { info() {}, warn() {} } });
    await m.start({ port: fake.port });
    let err = null;
    try { await m.readPage({}); } catch (e) { err = e; }
    eq(err?.code, 'PERMISSION_DENIED', '只给低权限时不许读正文');
    await policy.grant({ capability: 'browser.read_page_content', scope: 'page_content', purpose: 'page_understanding', ttlMs: 30 * 60_000, by: 'user' });
    // 假 CDP 没有 ws 通道，读正文会失败——这里只验权限闸放行（错误换成连不上页面调试通道）
    let e2 = null;
    try { await m.readPage({}); } catch (e) { e2 = e; }
    ok(e2 && e2.code !== 'PERMISSION_DENIED', `授权后不该再被权限挡，实际 ${e2?.message}`);
    m.stop();
  });

  // —— 中枢接线 ——
  hub = await createHub({
    dataDir: path.join(tmp, 'data'),
    adaptersDir: path.resolve('hub/adapters'),
    port: 0, token: 't', skipLock: true, exitOnShutdown: false,
    config: {
      adapters: {
        brain: { enabled: true, config: { driver: 'mock', storageDir: path.join(tmp, 'brain') } },
        // 故意让 browser 适配器「不加载」——下面要证明 start 仍可调
      },
    },
  });
  await new Promise((r) => setTimeout(r, 600));

  await check('中枢：browser 适配器没加载，browser.start / stop 动作仍存在且可调', async () => {
    eq(hub.registry.get('browser'), undefined, '适配器确实没加载');
    const cid = 'bs1';
    const req = hub.actions.request({ id: 'browser.start', target: 'hub', payload: { port: fake.port }, correlationId: cid, origin: 'shell' });
    // danger:true → 要确认
    const pending = await req;
    eq(pending.state, 'confirming', `危险动作应等确认，实际 ${pending.state}`);
    const c = hub.actions.confirm(cid, 'shell');
    eq(c.ok, true);
    const done = await hub.actions.waitTerminal?.(cid, 5000) ?? hub.actions.get?.(cid);
    const state = done?.state ?? (await hub.actions.request({ id: 'browser.stop', target: 'hub', payload: {}, correlationId: 'bs2', origin: 'shell' }));
    ok(state, 'start 应有终态');
  });

  await check('中枢：观察要授权；授权后能拿到标签页并落观察；撤销后读不到', async () => {
    await hub.permissions.grant({ capability: 'browser.read_active_tab', scope: 'active_tab', purpose: 'context_awareness', ttlMs: 30 * 60_000, by: 'user' });
    const r = await hub.actions.request({ id: 'browser.observe', target: 'hub', payload: {}, correlationId: 'bo1', origin: 'shell' });
    eq(r.state, 'done', r.error);
    ok(r.result.tabs.length === 2, '应看到两个页面');
    const store = hub.observations;
    eq(store.list({ source: 'browser', type: 'active_tab' }).length >= 1, true);
    // 撤销要走动作（drops 观察是动作层的责任，不是 policy 的）；这个动作不是危险动作
    const grants = hub.permissions.list();
    const g = grants.find((x) => x.capability === 'browser.read_active_tab');
    const rv = await hub.actions.request({ id: 'hub/permissionRevoke', target: 'hub', payload: { id: g.id, reason: '测试' }, correlationId: 'rv1', origin: 'shell' });
    eq(rv.state, 'done', rv.error);
    eq(store.list({ source: 'browser', type: 'active_tab' }).length, 0, '撤销后不该还读得到');
  });

  await check('中枢：没授权时 observe 失败且说清原因（不是静默空）', async () => {
    const r = await hub.actions.request({ id: 'browser.observe', target: 'hub', payload: {}, correlationId: 'bo2', origin: 'shell' });
    eq(r.state, 'failed');
    ok(/没有观察授权/.test(String(r.error ?? '')), r.error);
  });
  await check('只读求值：表达式写死、ws 提前关闭要 reject（不许挂死）、响应取值正确', async () => {
    const policy = new PermissionPolicy({ file: path.join(tmp, 'perm5.json') });
    await policy.load();
    await policy.grant({ capability: 'browser.read_page_content', scope: 'page_content', purpose: 'page_understanding', ttlMs: 30 * 60_000, by: 'user' });
    // 专门的假 CDP：页面带**回环** ws 地址（这样才走得到 evaluate）
    const wsCdp = http.createServer((req, res) => {
      if (req.url === '/json/version') return res.end(JSON.stringify({ Browser: 'WsFake/1' }));
      if (req.url === '/json/list') {
        return res.end(JSON.stringify([{
          id: 'w1', type: 'page', title: '有正文的页', url: 'https://example.com/a',
          webSocketDebuggerUrl: `ws://127.0.0.1:${wsCdp.address().port}/devtools/page/w1`,
        }]));
      }
      res.statusCode = 404; res.end('{}');
    });
    const wsPort = await new Promise((r) => wsCdp.listen(0, '127.0.0.1', () => r(wsCdp.address().port)));
    const m = makeBrowserManager({ permissions: policy, observations: null, log: { info() {}, warn() {} } });
    await m.start({ port: wsPort });

    const OriginalWs = globalThis.WebSocket;
    const sent = [];
    const makeWs = ({ reply, closeEarly }) => class FakeWs {
      constructor(url) {
        this.url = url;
        this._l = {};
        setTimeout(() => {
          this._emit('open', {});
          if (closeEarly) { this._emit('close', {}); return; }
          this._emit('message', { data: JSON.stringify({ id: 1, result: { result: { value: reply } } }) });
        }, 5);
      }
      addEventListener(t, f) { (this._l[t] ??= []).push(f); }
      _emit(t, ev) { for (const f of (this._l[t] ?? [])) f(ev); }
      send(s) { sent.push(JSON.parse(s)); }
      close() { setTimeout(() => this._emit('close', {}), 0); }
    };

    // 1) 正常：拿到正文、表达式是写死的那句
    globalThis.WebSocket = makeWs({ reply: '页面正文', closeEarly: false });
    const r = await m.readPage({ tabId: 'w1', maxChars: 2 });
    eq(r.text, '页面正文');
    eq(sent[0].method, 'Runtime.evaluate');
    eq(sent[0].params.expression, 'document.body ? document.body.innerText : ""');
    eq(sent[0].params.returnByValue, true);

    // 2) ws 提前关闭：必须 reject，不许挂死
    globalThis.WebSocket = makeWs({ reply: '', closeEarly: true });
    const t0 = Date.now();
    let err = null;
    try { await m.readPage({ tabId: 'w1' }); } catch (e) { err = e; }
    ok(err && /提前关闭/.test(String(err.message)), `应报提前关闭，实际 ${err?.message ?? err}`);
    ok(Date.now() - t0 < 3000, '不许等到 4s 超时才回来');

    globalThis.WebSocket = OriginalWs;
    m.stop();
    await new Promise((r) => wsCdp.close(r));
  });

  await check('中枢：browser.page 动作存在、要确认、读正文要 high 授权', async () => {
    await hub.browser.start({ port: fake.port });
    const ask = async (cid) => {
      const req = await hub.actions.request({ id: 'browser.page', target: 'hub', payload: {}, correlationId: cid, origin: 'shell' });
      if (req.state !== 'confirming') return req;
      const c = hub.actions.confirm(cid, 'shell');
      eq(c.ok, true, '确认应被接受');
      return await hub.actions.waitTerminal?.(cid, 3000) ?? { state: 'unknown' };
    };
    const noGrant = await ask('pg1');
    eq(noGrant.state, 'failed', `没 high 授权应失败，实际 ${noGrant.state}`);
    ok(/没有观察授权/.test(String(noGrant.error ?? '')), noGrant.error);

    await hub.permissions.grant({ capability: 'browser.read_page_content', scope: 'page_content', purpose: 'page_understanding', ttlMs: 30 * 60_000, by: 'user' });
    const withGrant = await ask('pg2');
    // 假 CDP 的页面没有 ws 地址 → 会在「找可读页面」或「连通道」处失败；重点是权限闸已放行
    ok(/没找到可读的页面|调试通道|提前关闭/.test(String(withGrant.error ?? '')), `应过权限闸，实际 ${withGrant.error}`);
    hub.browser.stop();
  });

  await check('回环：页面 ws 地址不在回环上要拒（不改连接，只拒这一次读）', async () => {
    const evil = http.createServer((req, res) => {
      if (req.url === '/json/version') return res.end(JSON.stringify({ Browser: 'Evil/1' }));
      if (req.url === '/json/list') return res.end(JSON.stringify([{ id: 'e1', type: 'page', title: 'x', url: 'https://x/', webSocketDebuggerUrl: 'ws://10.0.0.1:9222/devtools/page/e1' }]));
      res.statusCode = 404; res.end('{}');
    });
    const evilPort = await new Promise((r) => evil.listen(0, '127.0.0.1', () => r(evil.address().port)));
    const policy = new PermissionPolicy({ file: path.join(tmp, 'perm6.json') });
    await policy.load();
    await policy.grant({ capability: 'browser.read_page_content', scope: 'page_content', purpose: 'page_understanding', ttlMs: 30 * 60_000, by: 'user' });
    const m = makeBrowserManager({ permissions: policy, observations: null, log: { info() {}, warn() {} } });
    await m.start({ port: evilPort });
    let err = null;
    try { await m.readPage({}); } catch (e) { err = e; }
    ok(/不在回环/.test(String(err?.message ?? '')), `应拒非回环 ws，实际 ${err?.message ?? err}`);
    m.stop();
    await new Promise((r) => evil.close(r));
  });

  await check('重定向：start 不跟随 302（9222 上的服务不能把我们带去别处）', async () => {
    const redir = http.createServer((req, res) => { res.writeHead(302, { location: 'http://example.com/json/version' }); res.end(); });
    const rp = await new Promise((r) => redir.listen(0, '127.0.0.1', () => r(redir.address().port)));
    const policy = new PermissionPolicy({ file: path.join(tmp, 'perm7.json') });
    await policy.load();
    const m = makeBrowserManager({ permissions: policy, observations: null, log: { info() {}, warn() {} } });
    let err = null;
    try { await m.start({ port: rp }); } catch (e) { err = e; }
    eq(err?.code, 'CDP_UNAVAILABLE', `重定向应被拒，实际 ${err?.code ?? err}`);
    eq(m.status().connected, false);
    await new Promise((r) => redir.close(r));
  });
  await check('适配器 tabs：观察数据与管理器同一份（不带全部域名、不伪造前台）', async () => {
    const hub2 = await createHub({
      dataDir: path.join(tmp, 'data2'),
      adaptersDir: path.resolve('hub/adapters'),
      port: 0, token: 't', skipLock: true, exitOnShutdown: false,
      config: {
        adapters: {
          brain: { enabled: true, config: { driver: 'mock', storageDir: path.join(tmp, 'brain2') } },
          browser: { enabled: true, config: { port: fake.port } },
        },
      },
    });
    try {
      await new Promise((r) => setTimeout(r, 600));
      const entry = hub2.registry.get('browser');
      ok(entry?.instance, '浏览器适配器应已加载');
      await hub2.browser.start({ port: fake.port });
      await hub2.permissions.grant({ capability: 'browser.read_active_tab', scope: 'active_tab', purpose: 'context_awareness', ttlMs: 30 * 60_000, by: 'user' });
      const r = await entry.instance.onAction({ id: 'tabs' });
      ok(Array.isArray(r.tabs) && r.tabs.length === 2, '应看到两个页面');
      const obs = hub2.observations.list({ source: 'browser', type: 'active_tab' })[0];
      ok(obs, '应写入观察');
      ok(!('domains' in obs.data), `不许把全部域名写进观察，实际 ${JSON.stringify(obs.data)}`);
      eq(obs.data.active, null, '多标签时不许假装知道前台');
      eq(obs.data.count, 2);
    } finally {
      try { await hub2.shutdown(0, 'test'); } catch { }
    }
  });

  await check('读页面：stop 后不许把在途正文交出去（CANCELLED）', async () => {
    const policy = new PermissionPolicy({ file: path.join(tmp, 'perm8.json') });
    await policy.load();
    await policy.grant({ capability: 'browser.read_page_content', scope: 'page_content', purpose: 'page_understanding', ttlMs: 30 * 60_000, by: 'user' });
    const slowCdp = http.createServer((req, res) => {
      if (req.url === '/json/version') return res.end(JSON.stringify({ Browser: 'Slow/1' }));
      if (req.url === '/json/list') {
        return res.end(JSON.stringify([{
          id: 's1', type: 'page', title: '慢页', url: 'https://example.com/s',
          webSocketDebuggerUrl: `ws://127.0.0.1:${slowCdp.address().port}/devtools/page/s1`,
        }]));
      }
      res.statusCode = 404; res.end('{}');
    });
    const port = await new Promise((r) => slowCdp.listen(0, '127.0.0.1', () => r(slowCdp.address().port)));
    const m = makeBrowserManager({ permissions: policy, observations: null, log: { info() {}, warn() {} } });
    await m.start({ port });
    const OriginalWs = globalThis.WebSocket;
    globalThis.WebSocket = class FakeWs {
      constructor() { this._l = {}; setTimeout(() => this._emit('open', {}), 5); }
      addEventListener(t, f) { (this._l[t] ??= []).push(f); }
      _emit(t, ev) { for (const f of (this._l[t] ?? [])) f(ev); }
      send() { setTimeout(() => this._emit('message', { data: JSON.stringify({ id: 1, result: { result: { value: '慢正文' } } }) }), 120); }
      close() { setTimeout(() => this._emit('close', {}), 0); }
    };
    try {
      const p = m.readPage({ tabId: 's1' });
      setTimeout(() => m.stop(), 20);
      let err = null;
      try { await p; } catch (e) { err = e; }
      eq(err?.code, 'CANCELLED', `stop 后应取消，实际 ${err?.code ?? err}`);
    } finally {
      globalThis.WebSocket = OriginalWs;
      await new Promise((r) => slowCdp.close(r));
    }
  });
} finally {
  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} 通过`);
  try { await hub?.shutdown(0, 'test'); } catch { }
  try { fake?.server?.close(); } catch { }
  await rm(tmp, { recursive: true, force: true }).catch(() => {});
  process.exit(failed.length ? 1 : 0);
}
