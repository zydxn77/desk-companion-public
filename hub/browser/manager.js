// 浏览器只读连接（CDP）—— V2 T6.1 / T6.2 / T6.3
//
// 边界（计划里写死的）：
//   * 默认**不连**：只有 `browser.start` 动作被确认后才去碰 CDP，而且只连回环地址；
//   * 不自己起浏览器、不常驻 9222/9223：连不上就报清楚，不去杀进程、不改配置；
//   * 默认只读：listTabs 用 HTTP /json/list；页面正文只能由用户显式触发（browser.page），
//     并且用 Runtime.evaluate 读 document.body.innerText。
//   * 2026-11-30 唯一写操作例外：click() 通过 Runtime.evaluate 找元素 .click()，
//     单独授权（browser.click_element），completeAccess 放行；不导航、不输入、不注入事件。
//   * 观察必须带授权（browser.read_active_tab / browser.read_page_content），
//     授权从哪来由 PermissionPolicy 决定，这里只 check。
//
// 2026-11-15 复核（Phase 6 #1–#9）补的：
//   * 回环校验不止 start 的 host：HTTP 不许跟随重定向；ws 目标也必须是回环；
//   * start/stop 用 epoch 防「在途 start 覆盖 stop」「失败 start 清掉可用连接」；
//   * ws 提前关闭要 reject，不能把 Promise 挂死；CDP exceptionDetails 不能当空文本；
//   * listTabs 也要授权；观察只写「当前页 + 数量」，不再把所有标签页域名塞进观察；
//   * /json/list 没有「前台页」字段：多标签时 active 记 null，不假装知道。

import { assertCapability } from '../core/permission/capabilities.js';
import { drain } from '../core/http-drain.js';

const LOOPBACK = new Set(['127.0.0.1', 'localhost', '::1']);
const DEFAULT_PORT = 9222;
const OBS_TTL_MS = 10 * 60_000;

function domainOf(url) {
  try { return new URL(url).hostname; } catch { return ''; }
}

function isLoopbackHost(h) {
  return LOOPBACK.has(String(h ?? '').toLowerCase());
}

export function makeBrowserManager({ log, permissions, observations, defaultPort = DEFAULT_PORT, isFullAccess = () => false, now = () => Date.now() } = {}) {
  let port = Number(defaultPort) || DEFAULT_PORT;
  let host = '127.0.0.1';
  let connectedAt = 0;
  let lastError = null;
  let epoch = 0;          // 每次 start/stop 自增：在途请求拿旧 epoch 就不能改状态

  function base() { return `http://${host}:${port}`; }

  async function httpJson(pathname, { timeoutMs = 2500 } = {}) {
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), timeoutMs);
    try {
      const r = await fetch(`${base()}${pathname}`, {
        signal: ctl.signal,
        headers: { accept: 'application/json' },
        redirect: 'error',   // 不跟随重定向：9222 上的服务不能把我们带去别处
      });
      if (!r.ok) { await drain(r); throw new Error(`HTTP ${r.status}`); }
      return await r.json();
    } finally {
      clearTimeout(t);
    }
  }

  async function start({ port: p = port, host: h = host } = {}) {
    if (!isLoopbackHost(h)) {
      const e = new Error(`只允许连回环地址，拒绝 ${h}`);
      e.code = 'NOT_LOOPBACK';
      throw e;
    }
    const myEpoch = ++epoch;
    const nextPort = Number(p) || DEFAULT_PORT;
    const nextHost = String(h);
    try {
      // 先按目标地址探测，成功才改正式状态（失败的 start 不许清掉已有连接）
      const probe = `http://${nextHost}:${nextPort}/json/version`;
      const ctl = new AbortController();
      const t = setTimeout(() => ctl.abort(), 2500);
      let v = null;
      try {
        const r = await fetch(probe, { signal: ctl.signal, headers: { accept: 'application/json' }, redirect: 'error' });
        if (!r.ok) { await drain(r); throw new Error(`HTTP ${r.status}`); }
        v = await r.json();
      } finally {
        clearTimeout(t);
      }
      if (epoch !== myEpoch) {
        const e = new Error('这次连接被 stop 取消了');
        e.code = 'CANCELLED';
        throw e;
      }
      port = nextPort;
      host = nextHost;
      connectedAt = now();
      lastError = null;
      log?.info?.('browser', `已连上 CDP ${host}:${port}（${String(v?.Browser ?? '').slice(0, 40)}）`);
      return { connected: true, port, host, browser: String(v?.Browser ?? '').slice(0, 60) };
    } catch (err) {
      if (epoch === myEpoch) {
        // 只有「这次 start 还是最新的」才允许改状态；失败时不要动已有连接
        lastError = String(err?.message ?? err);
      }
      log?.warn?.('browser', `连不上 CDP ${nextHost}:${nextPort}：${String(err?.message ?? err)}`);
      const e = new Error(`连不上浏览器调试端口 ${nextHost}:${nextPort}（${String(err?.message ?? err)}）——先自己带 --remote-debugging-port=${nextPort} 启动浏览器`);
      e.code = err?.code === 'CANCELLED' ? 'CANCELLED' : 'CDP_UNAVAILABLE';
      throw e;
    }
  }

  function stop() {
    epoch += 1;
    const was = connectedAt > 0;
    connectedAt = 0;
    lastError = null;
    log?.info?.('browser', was ? '已断开 CDP（不常驻）' : '本来就是断开的');
    return { connected: false };
  }

  function status() {
    return { connected: connectedAt > 0, port, host, connectedAt: connectedAt || null, lastError };
  }

  function assertConnected() {
    if (!connectedAt) {
      const e = new Error('浏览器还没连上：先调 browser.start（它只连回环，不会替你开浏览器）');
      e.code = 'NOT_CONNECTED';
      throw e;
    }
  }

  // 连接突然没了：把状态纠正过来，别让指标一直亮着
  function markGone(err) {
    connectedAt = 0;
    lastError = String(err?.message ?? err);
    const e = new Error(`浏览器连接断了：${lastError}`);
    e.code = 'CDP_GONE';
    return e;
  }

  function requireGrant(capabilityId, scope) {
    assertCapability(capabilityId);
    // 完全权限开时视为全放行（与 hub/index.js 的 checkWindowsGrant 一致）
    if (isFullAccess?.() === true) return null;
    const chk = permissions?.check?.({ capability: capabilityId, scope });
    if (!chk?.allowed) {
      const e = new Error(`没有观察授权（${capabilityId} / ${scope}）：${chk?.reason ?? '未授权'}`);
      e.code = 'PERMISSION_DENIED';
      throw e;
    }
    return chk.grant ?? null;
  }

  // 当前页（只读）。注意：/json/list 没有「哪个是前台」的字段，
  // 多标签时 active 只能是 null —— 不假装知道（复核 Phase6 #7）。
  async function listTabs({ requireAuth = true } = {}) {
    assertConnected();
    if (requireAuth) requireGrant('browser.read_active_tab', 'active_tab');
    let list = null;
    try {
      list = await httpJson('/json/list');
    } catch (err) {
      throw markGone(err);
    }
    const pages = (Array.isArray(list) ? list : []).filter((t) => t?.type === 'page' && t?.url);
    const tabs = pages.slice(0, 20).map((t) => ({
      id: String(t.id ?? ''),
      title: String(t.title ?? '').slice(0, 120),
      url: String(t.url ?? '').slice(0, 500),
      domain: domainOf(t.url).slice(0, 120),
      active: null,   // 未知，见上
    }));
    if (tabs.length === 1) tabs[0].active = true;
    return tabs;
  }

  // 观察写入口：门面（Gateway）优先；直接给 store 时用 grant.id 补 permissionRef。
  function writeObservation(grant, data) {
    if (typeof observations?.observe === 'function') {
      return observations.observe({ source: 'browser', type: 'active_tab', data, ttlMs: OBS_TTL_MS });
    }
    if (typeof observations?.add === 'function') {
      return observations.add({
        source: 'browser', type: 'active_tab', data, permissionRef: grant?.id ?? '', ttlMs: OBS_TTL_MS,
      });
    }
    return null;
  }

  // T6.2：当前页 + 标签页数（必须授权）。观察里只放「当前页 + 数量」，
  // 不把全部标签页的域名塞进去 —— 授权范围是 active_tab（复核 Phase6 #5）。
  async function observeTabs() {
    assertConnected();
    const grant = requireGrant('browser.read_active_tab', 'active_tab');
    const myEpoch = epoch;
    const tabs = await listTabs({ requireAuth: false });
    if (epoch !== myEpoch) {
      const e = new Error('这次观察被 stop 取消了');
      e.code = 'CANCELLED';
      throw e;
    }
    const active = tabs.length === 1 ? tabs[0] : null;
    const data = { active, count: tabs.length, activeKnown: tabs.length === 1 };
    let obs = null;
    try {
      obs = writeObservation(grant, data);
    } catch (err) {
      log?.warn?.('browser', `观察没写进 store：${String(err?.message ?? err)}`);
      throw err;
    }
    return { tabs, observation: obs, grant };
  }

  // T6.3：页面正文（用户显式触发、高敏感、要 browser.read_page_content）
  async function readPage({ tabId = '', maxChars = 2000 } = {}) {
    assertConnected();
    requireGrant('browser.read_page_content', 'page_content');
    const myEpoch = epoch;
    const list = await httpJson('/json/list').catch((err) => { throw markGone(err); });
    if (epoch !== myEpoch) {
      const e = new Error('这次读页面被 stop 取消了');
      e.code = 'CANCELLED';
      throw e;
    }
    const page = (Array.isArray(list) ? list : []).find((t) => {
      if (t?.type !== 'page') return false;   // 传了 tabId 也不许指向 background_page/扩展页
      return tabId ? String(t.id) === String(tabId) : true;
    });
    if (!page?.webSocketDebuggerUrl) throw new Error('没找到可读的页面');
    const wsUrl = String(page.webSocketDebuggerUrl);
    // ws 目标也必须是回环：端口被别的本地进程占住时，这个字段可能是任意地址
    let wsHost = '';
    try { wsHost = new URL(wsUrl).hostname; } catch { /* 解析失败下面统一拒 */ }
    if (!isLoopbackHost(wsHost)) throw new Error(`页面调试通道不在回环上（${wsHost || wsUrl}），拒绝连接`);
    const text = await evaluateText(wsUrl, 'document.body ? document.body.innerText : ""');
    // stop 之后不许把在途的整页正文交出去（与 observeTabs 一致，复核 Phase6-2 #2）
    if (epoch !== myEpoch) {
      const e = new Error('这次读页面被 stop 取消了');
      e.code = 'CANCELLED';
      throw e;
    }
    const clipped = String(text ?? '').slice(0, Math.max(100, Number(maxChars) || 2000));
    return {
      tabId: String(page.id ?? ''),
      title: String(page.title ?? '').slice(0, 120),
      url: String(page.url ?? '').slice(0, 500),
      domain: domainOf(page.url),
      text: clipped,
      truncated: String(text ?? '').length > clipped.length,
    };
  }

  // 2026-11-30：DOM 级点击 —— 在页面里找元素并 .click()，认元素不认屏幕坐标，窗口挪了/被挡也不点偏。
  // 与「只读」的分界：这是唯一一个**写**操作，单独授权（browser.click_element），其余仍然只读。
  // 找元素两种：byText（按可见文字/aria-label，最贴合「点播放」这种说法）或 bySelector（CSS）。
  async function click({ tabId = '', byText = '', bySelector = '', index = 0 } = {}) {
    assertConnected();
    const scope = 'element';
    requireGrant('browser.click_element', scope);
    const myEpoch = epoch;
    const list = await httpJson('/json/list').catch((err) => { throw markGone(err); });
    if (epoch !== myEpoch) {
      const e = new Error('这次点击被 stop 取消了');
      e.code = 'CANCELLED';
      throw e;
    }
    const page = (Array.isArray(list) ? list : []).find((t) => {
      if (t?.type !== 'page') return false;
      return tabId ? String(t.id) === String(tabId) : true;
    });
    if (!page?.webSocketDebuggerUrl) throw new Error('没找到可点击的页面（先在调试 Edge 里打开网页）');
    const wsUrl = String(page.webSocketDebuggerUrl);
    let wsHost = '';
    try { wsHost = new URL(wsUrl).hostname; } catch { /* 下面统一拒 */ }
    if (!isLoopbackHost(wsHost)) throw new Error(`页面调试通道不在回环上（${wsHost || wsUrl}），拒绝连接`);

    const text = String(byText ?? '').trim().slice(0, 120);
    const selector = String(bySelector ?? '').trim().slice(0, 300);
    const nth = Math.max(0, Math.min(20, Number(index) || 0));
    if (!text && !selector) throw new Error('要点什么：给文字（byText）或 CSS 选择器（bySelector）');

    // JSON.stringify 把用户输入编成 JS 字符串字面量，杜绝引号/换行注入。
    const expr = `(() => {
      const needle = ${JSON.stringify(text)};
      const selector = ${JSON.stringify(selector)};
      const nth = ${nth};
      let els = [];
      if (selector) {
        try { els = Array.from(document.querySelectorAll(selector)); } catch (e) { return 'ERR:选择器无效'; }
      } else if (needle) {
        const cand = Array.from(document.querySelectorAll('button,a,input,div,span,li,[role=button],[aria-label],video'));
        els = cand.filter(el => {
          const label = (el.getAttribute('aria-label') || el.getAttribute('title') || el.innerText || el.value || '').trim();
          return label && label.includes(needle);
        });
        // 文字命中时优先取最内层（避免点到包含播放键的大容器）
        els = els.filter((el, i) => !els.some((other, j) => j !== i && el.contains(other)));
      }
      if (!els.length) return 'ERR:没找到元素' + (needle ? '「' + needle + '」' : '');
      const el = els[nth];
      if (!el) return 'ERR:只有 ' + els.length + ' 个匹配，没有第 ' + (nth + 1) + ' 个';
      const desc = ((el.getAttribute('aria-label') || el.innerText || el.value || el.tagName || '') + '').trim().slice(0, 60);
      try { el.click(); } catch (e) { return 'ERR:点击失败 ' + String(e?.message || e); }
      return 'OK:' + desc;
    })()`;

    const result = await evaluateText(wsUrl, expr);
    if (epoch !== myEpoch) {
      const e = new Error('这次点击被 stop 取消了');
      e.code = 'CANCELLED';
      throw e;
    }
    const out = String(result ?? '');
    if (out.startsWith('ERR:')) throw new Error(out.slice(4));
    return {
      tabId: String(page.id ?? ''),
      title: String(page.title ?? '').slice(0, 120),
      url: String(page.url ?? '').slice(0, 500),
      clicked: out.startsWith('OK:') ? out.slice(3) : out.slice(0, 60),
      ok: true,
    };
  }

  // 只读求值：连 ws → Runtime.evaluate → 读结果 → 关。不保留连接（不常驻）。
  async function evaluateText(wsUrl, expression) {
    if (typeof WebSocket !== 'function') throw new Error('这个 Node 没有 WebSocket，读不了页面');
    return await new Promise((resolve, reject) => {
      const ws = new WebSocket(wsUrl);
      let settled = false;
      const finish = (fn, v) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        try { ws.close(); } catch { /* 已关 */ }
        fn(v);
      };
      const timer = setTimeout(() => finish(reject, new Error('读页面超时')), 4000);
      ws.addEventListener('open', () => {
        try {
          ws.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression, returnByValue: true } }));
        } catch (err) {
          finish(reject, new Error(`发不出 CDP 请求：${String(err?.message ?? err)}`));
        }
      });
      ws.addEventListener('message', (ev) => {
        let msg = null;
        try { msg = JSON.parse(String(ev.data)); } catch { return; }
        if (msg?.id !== 1) return;
        if (msg.error) return finish(reject, new Error(String(msg.error.message ?? 'CDP 错误')));
        // CDP 的异常不会走 msg.error，而是在 result.exceptionDetails 里
        if (msg.result?.exceptionDetails) {
          return finish(reject, new Error(String(msg.result.exceptionDetails.text ?? '页面脚本异常')));
        }
        finish(resolve, msg.result?.result?.value ?? '');
      });
      ws.addEventListener('error', () => finish(reject, new Error('连不上页面调试通道')));
      // 提前关闭必须 reject：以前只 clearTimeout，Promise 永远不 settle（复核 Phase6 #4）
      ws.addEventListener('close', () => finish(reject, new Error('页面调试通道提前关闭')));
    });
  }

  return { start, stop, status, listTabs, observeTabs, readPage, click };
}
