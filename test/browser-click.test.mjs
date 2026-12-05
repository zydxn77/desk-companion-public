// DOM 级点击测试：manager.click() 通过 CDP 找元素并点击，认元素不认坐标。
// 不依赖真实浏览器：用假 WebSocket 模拟 CDP 的 Runtime.evaluate 往返，
// 验证 (1) 生成的 JS 安全注入 (2) 文字/选择器两种找法 (3) 回执解析 (4) 权限闸门。
import { createServer } from 'node:http';
import { once } from 'node:events';

const results = [];
async function check(name, fn) {
  try { await fn(); results.push({ ok: true, name }); console.log(`✅ ${name}`); }
  catch (err) { results.push({ ok: false, name, error: String(err?.stack ?? err) }); console.log(`❌ ${name}\n   ${err?.message ?? err}`); }
}
const ok = (c, w) => { if (!c) throw new Error(w); };

// —— 捕获 manager 生成的表达式，不真的连浏览器 ——
// 通过注入一个假的全局 WebSocket：open 后把 send 的表达式记下来，回一条 OK 结果。
let lastExpression = '';
class FakeWS {
  static CONNECTING = 0; static OPEN = 1; static CLOSING = 2; static CLOSED = 3;
  constructor(url) {
    this.url = url;
    this.readyState = 1;
    this._events = {};
    queueMicrotask(() => this._events.open?.({}));
  }
  addEventListener(t, fn) { this._events[t] = fn; }
  send(raw) {
    const msg = JSON.parse(raw);
    lastExpression = msg.params.expression;
    queueMicrotask(() => this._events.message?.({ data: JSON.stringify({ id: msg.id, result: { result: { value: 'OK:测试播放键' } } }) }));
  }
  close() { this.readyState = 3; this._events.close?.({}); }
}

const savedWS = globalThis.WebSocket;
globalThis.WebSocket = FakeWS;

let httpServer = null;
let port = 0;
try {
  // 假 CDP HTTP：/json/list 返回一个 page
  httpServer = createServer((req, res) => {
    res.setHeader('content-type', 'application/json');
    if (req.url.startsWith('/json/list')) {
      res.end(JSON.stringify([{ id: 't1', type: 'page', title: 'B站', url: 'https://www.bilibili.com/video/BV1', webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/page/t1` }]));
    } else if (req.url.startsWith('/json/version')) {
      res.end(JSON.stringify({ Browser: 'Fake' }));
    } else { res.statusCode = 404; res.end('{}'); }
  });
  httpServer.listen(0, '127.0.0.1');
  await once(httpServer, 'listening');
  port = httpServer.address().port;

  const { makeBrowserManager } = await import('../hub/browser/manager.js');

  await check('按文字点击：生成安全表达式 + 回执解析', async () => {
    let granted = null;
    const bm = makeBrowserManager({
      log: { info() {}, warn() {} },
      permissions: { check: (q) => { granted = q; return { allowed: true, grant: null }; } },
      observations: null, defaultPort: port, isFullAccess: () => false,
    });
    await bm.start({ port });
    const r = await bm.click({ byText: '测试播放键' });
    ok(r.ok === true, `应成功：${JSON.stringify(r)}`);
    ok(r.clicked === '测试播放键', `回执命中文字：${r.clicked}`);
    ok(granted?.capability === 'browser.click_element' && granted?.scope === 'element', `授权检查：${JSON.stringify(granted)}`);
    ok(lastExpression.includes('.click()'), '表达式要真的调用 .click()');
    ok(lastExpression.includes('测试播放键'), '表达式要带上目标文字');
    ok(lastExpression.includes('aria-label') && lastExpression.includes('innerText'), '要按可见文字/aria-label 找');
  });

  await check('文字注入安全：引号被 JSON 转义，不破坏表达式', async () => {
    const bm = makeBrowserManager({
      log: { info() {}, warn() {} },
      permissions: { check: () => ({ allowed: true }) },
      observations: null, defaultPort: port, isFullAccess: () => true,
    });
    await bm.start({ port });
    await bm.click({ byText: `点"一下"';alert(1)//` });
    ok(lastExpression.includes('\\"'), '双引号应被转义成 \\"');
    ok(!lastExpression.includes(';alert(1)//\''), '原始注入串不应原样出现在表达式里');
  });

  await check('按 CSS 选择器点击', async () => {
    const bm = makeBrowserManager({
      log: { info() {}, warn() {} },
      permissions: { check: () => ({ allowed: true }) },
      observations: null, defaultPort: port, isFullAccess: () => true,
    });
    await bm.start({ port });
    await bm.click({ bySelector: 'button.play', index: 1 });
    ok(lastExpression.includes('querySelectorAll(selector)'), '选择器路径要用 querySelectorAll');
    ok(lastExpression.includes('button.play'), '选择器要传进去');
    ok(/const nth = 1;/.test(lastExpression) && lastExpression.includes('els[nth]'), '第几个（index=1）要生效');
  });

  await check('无授权时拒绝（fail-closed）', async () => {
    const bm = makeBrowserManager({
      log: { info() {}, warn() {} },
      permissions: { check: () => ({ allowed: false, reason: '未授权' }) },
      observations: null, defaultPort: port, isFullAccess: () => false,
    });
    await bm.start({ port });
    let denied = false;
    try { await bm.click({ byText: '播放' }); } catch (e) { denied = e.code === 'PERMISSION_DENIED'; }
    ok(denied, '没授权应抛 PERMISSION_DENIED');
  });

  await check('fullAccess 开时放行', async () => {
    const bm = makeBrowserManager({
      log: { info() {}, warn() {} },
      permissions: { check: () => { throw new Error('不该查权限'); } },
      observations: null, defaultPort: port, isFullAccess: () => true,
    });
    await bm.start({ port });
    const r = await bm.click({ byText: '播放' });
    ok(r.ok === true, `fullAccess 应放行：${JSON.stringify(r)}`);
  });

} finally {
  globalThis.WebSocket = savedWS;
  try { httpServer?.close(); } catch {}
  const failed = results.filter((r) => !r.ok);
  for (const r of failed) console.log(`\n${r.name}\n${r.error}\n`);
  console.log(`\nDOM 点击：${results.length - failed.length}/${results.length} 通过`);
  process.exit(failed.length ? 1 : 0);
}
