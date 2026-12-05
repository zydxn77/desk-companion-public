// 浏览器统一门面测试（2026-12-04）
// 验证：三条手段（CDP / Fetch / 桌面截图点击）收进一个接口后
//   (1) 路由按参数形态走对的后端（url→Fetch、tabId→CDP、元素→CDP、坐标→Desktop）
//   (2) 成功返回值与错误 message 完全透传，不加字段不改文案（旧调用方行为不变）
//   (3) 错误补 via/hint 诊断字段，且不重复实现授权（后端抛什么就给什么）
//   (4) status 汇总三后端在线状态与路由表
//   (5) hub/index.js 的四个能力 case 确实改走门面，且保留原参数解析/返回结构
import { readFile } from 'node:fs/promises';

const results = [];
async function check(name, fn) {
  try { await fn(); results.push({ ok: true, name }); console.log(`✅ ${name}`); }
  catch (err) { results.push({ ok: false, name, error: String(err?.stack ?? err) }); console.log(`❌ ${name}\n   ${err?.message ?? err}`); }
}
const ok = (c, w) => { if (!c) throw new Error(w); };
const eq = (a, b, w) => { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${w}: 期望 ${JSON.stringify(b)}，实际 ${JSON.stringify(a)}`); };

const { makeBrowserBackend } = await import('../hub/browser/backend.js');

// 三个假后端：只记调用，返回固定值；可选在指定方法抛错模拟后端闸门拒绝。
function stubs(overrides = {}) {
  const calls = [];
  const errAt = overrides.errAt ?? {};
  const fire = (name, args, ret) => {
    calls.push({ name, args });
    // 真实 CDP manager 的写/读方法开头都有 assertConnected()：未连时抛 NOT_CONNECTED。
    // stub 也要模拟这个行为，门面才有「不提前判、让后端自己抛」的前提。
    if (name.startsWith('cdp.') && !name.startsWith('cdp.status') && !name.startsWith('cdp.start') && !name.startsWith('cdp.stop') && !(overrides.cdpConnected ?? true)) {
      throw Object.assign(new Error('浏览器还没连上：先调 browser.start'), { code: 'NOT_CONNECTED' });
    }
    if (errAt[name]) throw Object.assign(new Error(errAt[name]), { code: 'FROM_BACKEND' });
    return ret;
  };
  const cdp = {
    status: () => ({ connected: overrides.cdpConnected ?? true, port: 9222 }),
    listTabs: () => fire('cdp.listTabs', [], [{ id: 't1', title: 'A' }]),
    observeTabs: () => fire('cdp.observeTabs', [], { tabs: [], observation: {} }),
    readPage: (a) => fire('cdp.readPage', a, { text: '当前页正文', tabId: 't1' }),
    click: (a) => fire('cdp.click', a, { ok: true, clicked: '播放键' }),
    start: (a) => fire('cdp.start', a, { connected: true }),
    stop: () => fire('cdp.stop', [], { connected: false }),
  };
  const fetch = {
    config: () => ({ enabled: true, hasKey: overrides.fetchHasKey ?? true, maxChars: 8000 }),
    fetchPage: (u) => fire('fetch.fetchPage', [u], { ok: true, url: u, content: '抓取正文' }),
  };
  const desktop = {
    enabled: () => overrides.desktopEnabled ?? true,
    screenshot: () => fire('desktop.screenshot', [], { path: 'shot.png' }),
    click: (x, y, o) => fire('desktop.click', [x, y, o], { ok: true, x, y }),
  };
  return { backend: makeBrowserBackend({ cdp, fetch, desktop }), calls };
}

await check('read({url}) → Fetch，返回值原样透传（不加 via 字段）', async () => {
  const { backend, calls } = stubs();
  const r = await backend.read({ url: 'https://example.com' });
  eq(r, { ok: true, url: 'https://example.com', content: '抓取正文' }, 'Fetch 返回值被改了');
  eq(calls.map((c) => c.name), ['fetch.fetchPage'], '路由错了');
  eq(calls[0].args, ['https://example.com'], 'url 没完整传给 Fetch');
});

await check('read({tabId}) → CDP readPage（带登录态的当前页）', async () => {
  const { backend, calls } = stubs();
  const r = await backend.read({ tabId: 't2', maxChars: 500 });
  eq(r, { text: '当前页正文', tabId: 't1' }, 'CDP 返回值被改了');
  eq(calls.map((c) => c.name), ['cdp.readPage'], '路由错了');
  eq(calls[0].args, { tabId: 't2', maxChars: 500 }, 'tabId/maxChars 没完整传给 CDP');
});

await check('click({byText}) → CDP DOM 点击；click({x,y}) → 桌面坐标兜底', async () => {
  const a = stubs();
  const r1 = await a.backend.click({ byText: '播放键', index: 1 });
  eq(r1, { ok: true, clicked: '播放键' }, 'CDP 点击返回值被改了');
  eq(a.calls[0].name, 'cdp.click', '元素点击没走 CDP');
  eq(a.calls[0].args, { byText: '播放键', bySelector: '', index: 1, tabId: '' }, '元素参数没透传');

  const b = stubs();
  const r2 = await b.backend.click({ x: 300, y: 450, button: 'right' });
  eq(r2, { ok: true, x: 300, y: 450 }, '桌面点击返回值被改了');
  eq(b.calls[0].name, 'desktop.click', '坐标点击没走桌面兜底');
  eq(b.calls[0].args, [300, 450, { button: 'right' }], '坐标/按键参数没正确传给桌面');
});

await check('bySelector 也走 CDP；两者都没给则报错不瞎点', async () => {
  const a = stubs();
  await a.backend.click({ bySelector: '#play', index: 2 });
  eq(a.calls[0].args.bySelector, '#play', '选择器没透传');
  const b = stubs();
  let threw = false;
  try { await b.backend.click({}); } catch (e) { threw = true; ok(e.code === 'BAD_CLICK_TARGET', `错误码错了：${e.code}`); ok(!!e.hint, '该给降级 hint'); }
  ok(threw, '没给目标应该报错');
});

await check('后端抛错：message/code 原样透传，只补 via/hint，不重复授权', async () => {
  const { backend } = stubs({ errAt: { 'cdp.click': '没有观察授权（browser.click_element / element）' } });
  let err = null;
  try { await backend.click({ byText: '播放键' }); } catch (e) { err = e; }
  ok(err, '后端错误没抛出来');
  eq(err.message, '没有观察授权（browser.click_element / element）', '错误文案被改了');
  eq(err.code, 'FROM_BACKEND', '错误码被改了');
  eq(err.via, 'cdp', '没补 via');
  ok(!!err.hint, '没补降级 hint');
});

await check('CDP 未连时元素点击不隐式降级（没坐标可点），抛清楚的错', async () => {
  const { backend, calls } = stubs({ cdpConnected: false });
  let err = null;
  try { await backend.click({ byText: '播放键' }); } catch (e) { err = e; }
  ok(err, '没抛错');
  eq(err.message, '浏览器还没连上：先调 browser.start', '仍应透传后端 NOT_CONNECTED 原文案，门面不私自改');
  eq(err.code, 'NOT_CONNECTED', '错误码应透传后端的');
  ok(!!err.hint, '该补降级 hint');
  eq(calls.map((c) => c.name), ['cdp.click'], '不该静默改走别的后端');
});

await check('listTabs / observeTabs / capture / start / stop 都委托对应后端', async () => {
  const { backend, calls } = stubs();
  await backend.listTabs();
  await backend.observeTabs();
  await backend.capture();
  await backend.start({ port: 9333 });
  backend.stop();
  eq(calls.map((c) => c.name), ['cdp.listTabs', 'cdp.observeTabs', 'desktop.screenshot', 'cdp.start', 'cdp.stop'], '委托路由错了');
});

await check('status 汇总三后端状态与路由表', async () => {
  const { backend } = stubs({ cdpConnected: true, fetchHasKey: true, desktopEnabled: true });
  const s = backend.status();
  eq(s.available, ['cdp', 'fetch', 'desktop'], '可用后端列表错了');
  eq(s.routes['read(url)'], 'fetch', 'read(url) 路由错了');
  eq(s.routes['read(tabId)'], 'cdp', 'read(tabId) 路由错了');
  eq(s.routes['click(element)'], 'cdp', 'click(元素) 路由错了');
  eq(s.routes['click(x,y)'], 'desktop', 'click(坐标) 路由错了');
  const off = stubs({ cdpConnected: false, fetchHasKey: false, desktopEnabled: false }).backend.status();
  eq(off.available, [], '全离线时应为空');
  eq(off.routes['click(element)'], null, '离线时元素点击应无可用后端');
});

await check('hub/index.js：四个能力 case 走门面，且保留原参数解析/返回结构', async () => {
  const src = await readFile(new URL('../hub/index.js', import.meta.url), 'utf8');
  ok(/import \{ makeBrowserBackend \} from '\.\/browser\/backend\.js'/.test(src), '没导入门面');
  ok(/const browserBackend = makeBrowserBackend\(\{ cdp: browser, fetch: webFetch, desktop, log \}\)/.test(src), '没实例化门面');
  ok(/case 'web_fetch':[\s\S]{0,120}browserBackend\.read\(\{ url:/.test(src), 'web_fetch 没走门面');
  ok(/case 'browser_tabs':[\s\S]{0,160}browserBackend\.listTabs\(\)/.test(src), 'browser_tabs 没走门面');
  ok(/browserBackend\.click\(\{ byText, bySelector, index: idx \}\)/.test(src), 'browser_click 没走门面');
  ok(/case 'desktop_look':[\s\S]{0,120}browserBackend\.capture\(\)/.test(src), 'desktop_look 没走门面');
  ok(/browserBackend\.click\(\{ x: Number\(a\[0\]\), y: Number\(a\[1\]\), button: s\(2\) \|\| 'left' \}\)/.test(src), 'desktop_click 参数解析被改了');
  ok(/return \{ ok: true, tabs \}/.test(src), 'browser_tabs 返回结构被改了');
  // 三实例所有权没挪：actions 仍拿原实例
  ok(/actions\.setBrowser\(browser\)/.test(src), 'actions 丢了原 browser 实例');
  ok(/attachSenses\(\{ asr, vision, desktop,/.test(src), 'actions 丢了原 desktop 实例');
});

const bad = results.filter((r) => !r.ok);
console.log(`\n${results.length - bad.length}/${results.length} 通过`);
if (bad.length) process.exitCode = 1;
