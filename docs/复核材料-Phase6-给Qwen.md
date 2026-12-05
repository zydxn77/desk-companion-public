# 复核材料：Phase 6（浏览器只读 CDP，T6.1–T6.3）

> 把本文件整份粘给 Qwen。材料已内联、带行号（形如 `L0042`）。
> 要求它：只列真实缺陷、给函数名与行号、没有就明说「没有」、不要改文件、不评风格。

---

## 一、背景

Windows 上的「桌面伴侣」（Node 24，Electron 壳 + Node 中枢）。Phase 1–5 已收口。
Phase 6 加**浏览器只读观察**，边界在计划里写死：

- 默认**不连**：配置里 `adapters.browser.enabled=false`（不加载），运行层靠 `browser.start` 动作临时连；
- **只连回环**（127.0.0.1 / localhost / ::1），**不替用户起浏览器**、不常驻 9222/9223；
- **启停动作由中枢内建注册**（`hub/system.js`），适配器没加载也能调 —— 「开机键不能藏在没开的机器里」；
- 适配器**只读**：没有点击/输入/导航入口；页正文只在用户显式触发时读，且只读 `document.body.innerText`；
- 观察必须授权（`browser.read_active_tab` / `browser.read_page_content`），撤销授权后观察与候选一起清掉。

## 二、设计意图（判定时以此为准）

1. 回环 + 不常驻：`start` 只探测 `http://127.0.0.1:<port>/json/version`；连不上就报错让人自己去启动浏览器。
2. 只读：管理器没有任何`Page.navigate`/输入/点击的方法；`readPage` 的表达式由代码写死。
3. 授权在写入侧：观察经门面（Gateway）写入，`permissionRef` 由门面按当前有效授权填，**不接受调用方自报**。
4. 撤销即清：`hub/permissionRevoke` 动作会 `dropByPermission` 观察与候选。

## 三、材料（与源码逐字一致）

### 1. 浏览器只读连接（CDP / 回环 / 授权 / 只读求值）

文件：`hub/browser/manager.js`（第 1–282 行）

```js
L0001  // 浏览器只读连接（CDP）—— V2 T6.1 / T6.2 / T6.3
L0002  //
L0003  // 边界（计划里写死的）：
L0004  //   * 默认**不连**：只有 `browser.start` 动作被确认后才去碰 CDP，而且只连回环地址；
L0005  //   * 不自己起浏览器、不常驻 9222/9223：连不上就报清楚，不去杀进程、不改配置；
L0006  //   * **只读**：listTabs 用 HTTP /json/list；页面正文只能由用户显式触发（browser.page），
L0007  //     并且用 Runtime.evaluate 只读 document.body.innerText —— 不做任何点击/输入/导航；
L0008  //   * 观察必须带授权（browser.read_active_tab / browser.read_page_content），
L0009  //     授权从哪来由 PermissionPolicy 决定，这里只 check。
L0010  //
L0011  // 2026-11-15 复核（Phase 6 #1–#9）补的：
L0012  //   * 回环校验不止 start 的 host：HTTP 不许跟随重定向；ws 目标也必须是回环；
L0013  //   * start/stop 用 epoch 防「在途 start 覆盖 stop」「失败 start 清掉可用连接」；
L0014  //   * ws 提前关闭要 reject，不能把 Promise 挂死；CDP exceptionDetails 不能当空文本；
L0015  //   * listTabs 也要授权；观察只写「当前页 + 数量」，不再把所有标签页域名塞进观察；
L0016  //   * /json/list 没有「前台页」字段：多标签时 active 记 null，不假装知道。
L0017  
L0018  import { assertCapability } from '../core/permission/capabilities.js';
L0019  
L0020  const LOOPBACK = new Set(['127.0.0.1', 'localhost', '::1']);
L0021  const DEFAULT_PORT = 9222;
L0022  const OBS_TTL_MS = 10 * 60_000;
L0023  
L0024  function domainOf(url) {
L0025    try { return new URL(url).hostname; } catch { return ''; }
L0026  }
L0027  
L0028  function isLoopbackHost(h) {
L0029    return LOOPBACK.has(String(h ?? '').toLowerCase());
L0030  }
L0031  
L0032  export function makeBrowserManager({ log, permissions, observations, defaultPort = DEFAULT_PORT, now = () => Date.now() } = {}) {
L0033    let port = Number(defaultPort) || DEFAULT_PORT;
L0034    let host = '127.0.0.1';
L0035    let connectedAt = 0;
L0036    let lastError = null;
L0037    let epoch = 0;          // 每次 start/stop 自增：在途请求拿旧 epoch 就不能改状态
L0038  
L0039    function base() { return `http://${host}:${port}`; }
L0040  
L0041    async function httpJson(pathname, { timeoutMs = 2500 } = {}) {
L0042      const ctl = new AbortController();
L0043      const t = setTimeout(() => ctl.abort(), timeoutMs);
L0044      try {
L0045        const r = await fetch(`${base()}${pathname}`, {
L0046          signal: ctl.signal,
L0047          headers: { accept: 'application/json' },
L0048          redirect: 'error',   // 不跟随重定向：9222 上的服务不能把我们带去别处
L0049        });
L0050        if (!r.ok) throw new Error(`HTTP ${r.status}`);
L0051        return await r.json();
L0052      } finally {
L0053        clearTimeout(t);
L0054      }
L0055    }
L0056  
L0057    async function start({ port: p = port, host: h = host } = {}) {
L0058      if (!isLoopbackHost(h)) {
L0059        const e = new Error(`只允许连回环地址，拒绝 ${h}`);
L0060        e.code = 'NOT_LOOPBACK';
L0061        throw e;
L0062      }
L0063      const myEpoch = ++epoch;
L0064      const nextPort = Number(p) || DEFAULT_PORT;
L0065      const nextHost = String(h);
L0066      try {
L0067        // 先按目标地址探测，成功才改正式状态（失败的 start 不许清掉已有连接）
L0068        const probe = `http://${nextHost}:${nextPort}/json/version`;
L0069        const ctl = new AbortController();
L0070        const t = setTimeout(() => ctl.abort(), 2500);
L0071        let v = null;
L0072        try {
L0073          const r = await fetch(probe, { signal: ctl.signal, headers: { accept: 'application/json' }, redirect: 'error' });
L0074          if (!r.ok) throw new Error(`HTTP ${r.status}`);
L0075          v = await r.json();
L0076        } finally {
L0077          clearTimeout(t);
L0078        }
L0079        if (epoch !== myEpoch) {
L0080          const e = new Error('这次连接被 stop 取消了');
L0081          e.code = 'CANCELLED';
L0082          throw e;
L0083        }
L0084        port = nextPort;
L0085        host = nextHost;
L0086        connectedAt = now();
L0087        lastError = null;
L0088        log?.info?.('browser', `已连上 CDP ${host}:${port}（${String(v?.Browser ?? '').slice(0, 40)}）`);
L0089        return { connected: true, port, host, browser: String(v?.Browser ?? '').slice(0, 60) };
L0090      } catch (err) {
L0091        if (epoch === myEpoch) {
L0092          // 只有「这次 start 还是最新的」才允许改状态；失败时不要动已有连接
L0093          lastError = String(err?.message ?? err);
L0094        }
L0095        log?.warn?.('browser', `连不上 CDP ${nextHost}:${nextPort}：${String(err?.message ?? err)}`);
L0096        const e = new Error(`连不上浏览器调试端口 ${nextHost}:${nextPort}（${String(err?.message ?? err)}）——先自己带 --remote-debugging-port=${nextPort} 启动浏览器`);
L0097        e.code = err?.code === 'CANCELLED' ? 'CANCELLED' : 'CDP_UNAVAILABLE';
L0098        throw e;
L0099      }
L0100    }
L0101  
L0102    function stop() {
L0103      epoch += 1;
L0104      const was = connectedAt > 0;
L0105      connectedAt = 0;
L0106      lastError = null;
L0107      log?.info?.('browser', was ? '已断开 CDP（不常驻）' : '本来就是断开的');
L0108      return { connected: false };
L0109    }
L0110  
L0111    function status() {
L0112      return { connected: connectedAt > 0, port, host, connectedAt: connectedAt || null, lastError };
L0113    }
L0114  
L0115    function assertConnected() {
L0116      if (!connectedAt) {
L0117        const e = new Error('浏览器还没连上：先调 browser.start（它只连回环，不会替你开浏览器）');
L0118        e.code = 'NOT_CONNECTED';
L0119        throw e;
L0120      }
L0121    }
L0122  
L0123    // 连接突然没了：把状态纠正过来，别让指标一直亮着
L0124    function markGone(err) {
L0125      connectedAt = 0;
L0126      lastError = String(err?.message ?? err);
L0127      const e = new Error(`浏览器连接断了：${lastError}`);
L0128      e.code = 'CDP_GONE';
L0129      return e;
L0130    }
L0131  
L0132    function requireGrant(capabilityId, scope) {
L0133      assertCapability(capabilityId);
L0134      const chk = permissions?.check?.({ capability: capabilityId, scope });
L0135      if (!chk?.allowed) {
L0136        const e = new Error(`没有观察授权（${capabilityId} / ${scope}）：${chk?.reason ?? '未授权'}`);
L0137        e.code = 'PERMISSION_DENIED';
L0138        throw e;
L0139      }
L0140      return chk.grant ?? null;
L0141    }
L0142  
L0143    // 当前页（只读）。注意：/json/list 没有「哪个是前台」的字段，
L0144    // 多标签时 active 只能是 null —— 不假装知道（复核 Phase6 #7）。
L0145    async function listTabs({ requireAuth = true } = {}) {
L0146      assertConnected();
L0147      if (requireAuth) requireGrant('browser.read_active_tab', 'active_tab');
L0148      let list = null;
L0149      try {
L0150        list = await httpJson('/json/list');
L0151      } catch (err) {
L0152        throw markGone(err);
L0153      }
L0154      const pages = (Array.isArray(list) ? list : []).filter((t) => t?.type === 'page' && t?.url);
L0155      const tabs = pages.slice(0, 20).map((t) => ({
L0156        id: String(t.id ?? ''),
L0157        title: String(t.title ?? '').slice(0, 120),
L0158        url: String(t.url ?? '').slice(0, 500),
L0159        domain: domainOf(t.url).slice(0, 120),
L0160        active: null,   // 未知，见上
L0161      }));
L0162      if (tabs.length === 1) tabs[0].active = true;
L0163      return tabs;
L0164    }
L0165  
L0166    // 观察写入口：门面（Gateway）优先；直接给 store 时用 grant.id 补 permissionRef。
L0167    function writeObservation(grant, data) {
L0168      if (typeof observations?.observe === 'function') {
L0169        return observations.observe({ source: 'browser', type: 'active_tab', data, ttlMs: OBS_TTL_MS });
L0170      }
L0171      if (typeof observations?.add === 'function') {
L0172        return observations.add({
L0173          source: 'browser', type: 'active_tab', data, permissionRef: grant?.id ?? '', ttlMs: OBS_TTL_MS,
L0174        });
L0175      }
L0176      return null;
L0177    }
L0178  
L0179    // T6.2：当前页 + 标签页数（必须授权）。观察里只放「当前页 + 数量」，
L0180    // 不把全部标签页的域名塞进去 —— 授权范围是 active_tab（复核 Phase6 #5）。
L0181    async function observeTabs() {
L0182      assertConnected();
L0183      const grant = requireGrant('browser.read_active_tab', 'active_tab');
L0184      const myEpoch = epoch;
L0185      const tabs = await listTabs({ requireAuth: false });
L0186      if (epoch !== myEpoch) {
L0187        const e = new Error('这次观察被 stop 取消了');
L0188        e.code = 'CANCELLED';
L0189        throw e;
L0190      }
L0191      const active = tabs.length === 1 ? tabs[0] : null;
L0192      const data = { active, count: tabs.length, activeKnown: tabs.length === 1 };
L0193      let obs = null;
L0194      try {
L0195        obs = writeObservation(grant, data);
L0196      } catch (err) {
L0197        log?.warn?.('browser', `观察没写进 store：${String(err?.message ?? err)}`);
L0198        throw err;
L0199      }
L0200      return { tabs, observation: obs, grant };
L0201    }
L0202  
L0203    // T6.3：页面正文（用户显式触发、高敏感、要 browser.read_page_content）
L0204    async function readPage({ tabId = '', maxChars = 2000 } = {}) {
L0205      assertConnected();
L0206      requireGrant('browser.read_page_content', 'page_content');
L0207      const myEpoch = epoch;
L0208      const list = await httpJson('/json/list').catch((err) => { throw markGone(err); });
L0209      if (epoch !== myEpoch) {
L0210        const e = new Error('这次读页面被 stop 取消了');
L0211        e.code = 'CANCELLED';
L0212        throw e;
L0213      }
L0214      const page = (Array.isArray(list) ? list : []).find((t) => {
L0215        if (t?.type !== 'page') return false;   // 传了 tabId 也不许指向 background_page/扩展页
L0216        return tabId ? String(t.id) === String(tabId) : true;
L0217      });
L0218      if (!page?.webSocketDebuggerUrl) throw new Error('没找到可读的页面');
L0219      const wsUrl = String(page.webSocketDebuggerUrl);
L0220      // ws 目标也必须是回环：端口被别的本地进程占住时，这个字段可能是任意地址
L0221      let wsHost = '';
L0222      try { wsHost = new URL(wsUrl).hostname; } catch { /* 解析失败下面统一拒 */ }
L0223      if (!isLoopbackHost(wsHost)) throw new Error(`页面调试通道不在回环上（${wsHost || wsUrl}），拒绝连接`);
L0224      const text = await evaluateText(wsUrl, 'document.body ? document.body.innerText : ""');
L0225      // stop 之后不许把在途的整页正文交出去（与 observeTabs 一致，复核 Phase6-2 #2）
L0226      if (epoch !== myEpoch) {
L0227        const e = new Error('这次读页面被 stop 取消了');
L0228        e.code = 'CANCELLED';
L0229        throw e;
L0230      }
L0231      const clipped = String(text ?? '').slice(0, Math.max(100, Number(maxChars) || 2000));
L0232      return {
L0233        tabId: String(page.id ?? ''),
L0234        title: String(page.title ?? '').slice(0, 120),
L0235        url: String(page.url ?? '').slice(0, 500),
L0236        domain: domainOf(page.url),
L0237        text: clipped,
L0238        truncated: String(text ?? '').length > clipped.length,
L0239      };
L0240    }
L0241  
L0242    // 只读求值：连 ws → Runtime.evaluate → 读结果 → 关。不保留连接（不常驻）。
L0243    async function evaluateText(wsUrl, expression) {
L0244      if (typeof WebSocket !== 'function') throw new Error('这个 Node 没有 WebSocket，读不了页面');
L0245      return await new Promise((resolve, reject) => {
L0246        const ws = new WebSocket(wsUrl);
L0247        let settled = false;
L0248        const finish = (fn, v) => {
L0249          if (settled) return;
L0250          settled = true;
L0251          clearTimeout(timer);
L0252          try { ws.close(); } catch { /* 已关 */ }
L0253          fn(v);
L0254        };
L0255        const timer = setTimeout(() => finish(reject, new Error('读页面超时')), 4000);
L0256        ws.addEventListener('open', () => {
L0257          try {
L0258            ws.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression, returnByValue: true } }));
L0259          } catch (err) {
L0260            finish(reject, new Error(`发不出 CDP 请求：${String(err?.message ?? err)}`));
L0261          }
L0262        });
L0263        ws.addEventListener('message', (ev) => {
L0264          let msg = null;
L0265          try { msg = JSON.parse(String(ev.data)); } catch { return; }
L0266          if (msg?.id !== 1) return;
L0267          if (msg.error) return finish(reject, new Error(String(msg.error.message ?? 'CDP 错误')));
L0268          // CDP 的异常不会走 msg.error，而是在 result.exceptionDetails 里
L0269          if (msg.result?.exceptionDetails) {
L0270            return finish(reject, new Error(String(msg.result.exceptionDetails.text ?? '页面脚本异常')));
L0271          }
L0272          finish(resolve, msg.result?.result?.value ?? '');
L0273        });
L0274        ws.addEventListener('error', () => finish(reject, new Error('连不上页面调试通道')));
L0275        // 提前关闭必须 reject：以前只 clearTimeout，Promise 永远不 settle（复核 Phase6 #4）
L0276        ws.addEventListener('close', () => finish(reject, new Error('页面调试通道提前关闭')));
L0277      });
L0278    }
L0279  
L0280    return { start, stop, status, listTabs, observeTabs, readPage };
L0281  }
L0282  
```

### 2. 浏览器适配器（只报状态 + 只读 tabs 动作）

文件：`hub/adapters/browser/index.js`（第 1–60 行）

```js
L0001  // 浏览器只读适配器 —— V2 T6.1 / T6.2 / T6.3
L0002  //
L0003  // 位置说明（计划写死）：**连接与启停不在这个适配器里**。
L0004  //   * `browser.start` / `browser.stop` 由中枢内建注册（hub/system.js）——适配器没加载也能调，
L0005  //     否则就是「开机键藏在没开的机器里」；
L0006  //   * 这个适配器只做两件事：报「连没连上」的指标；提供一个**只读**动作 `tabs`
L0007  //     （取标题/URL/域名，写一条观察，走 ctx.observations 门面 → 授权/权限引用由门面填）。
L0008  //   * 默认 `enabled:false`（config/hub.json）：不加载、不连、不占端口。
L0009  //
L0010  // 适配器不拥有页面操作能力：这里没有 click / type / navigate 的入口。
L0011  
L0012  export default {
L0013    apiVersion: 1,
L0014    id: 'browser',
L0015    name: '浏览器（只读）',
L0016    capabilities: ['browser'],
L0017    origin: 'browser',
L0018  
L0019    configSchema: {
L0020      type: 'object',
L0021      properties: {
L0022        // 校验器不认 title/description 这类注解关键字，只留类型与边界
L0023        port: { type: 'number', default: 9222, minimum: 1, maximum: 65535 },
L0024      },
L0025      additionalProperties: false,
L0026    },
L0027  
L0028    actions: [
L0029      { id: 'tabs', label: '看当前标签页', danger: false, desc: '只读：标题 / URL / 域名 / 数量，写一条观察' },
L0030    ],
L0031  
L0032    menu: [],
L0033  
L0034    async start(ctx) {
L0035      this._ctx = ctx;
L0036      // 连没连上由中枢的 browser.* 动作控制，这里只报状态
L0037      try {
L0038        const s = ctx.browser?.status?.() ?? { connected: false };
L0039        ctx.emit({
L0040          type: 'metric',
L0041          payload: { id: 'browser.cdp', label: '浏览器', value: s.connected ? s.port : 0, unit: s.connected ? '端口' : '', level: s.connected ? 'ok' : 'off' },
L0042        });
L0043      } catch { /* 指标失败不影响加载 */ }
L0044    },
L0045  
L0046    async stop() {
L0047      this._ctx = null;
L0048    },
L0049  
L0050    async onAction({ id, payload } = {}) {
L0051      const ctx = this._ctx;
L0052      if (id !== 'tabs') throw new Error(`不知道的动作：${id}`);
L0053      if (!ctx?.browser) throw new Error('浏览器连接没接上（先调 browser.start）');
L0054      // 观察**交给管理器**做：数据最小化（只写当前页 + 数量）与授权检查只写一份。
L0055      // 以前适配器自己拼 data，把全部标签页域名塞了进去、还把第一个标签当成当前页 ——
L0056      // 管理器修了 #5/#7，适配器这条独立路径漏了（复核 Phase6-2 #1）。
L0057      return await ctx.browser.observeTabs();
L0058    },
L0059  };
L0060  
```

### 3. 中枢内建动作（启停在这里注册）

文件：`hub/system.js`（第 7–89 行）

```js
L0007  export const SYSTEM_ACTIONS = [
L0008    { id: 'hub/reloadAdapters', label: '重载适配器', danger: false },
L0009    { id: 'hub/diag', label: '复制求助信息', danger: false },
L0010    { id: 'hub/qqStart', label: '联通 QQ', danger: false },
L0011    { id: 'hub/qqStop', label: '断开 QQ', danger: false },
L0012    { id: 'hub/desktopShortcut', label: '放个桌面图标', danger: false },
L0013    { id: 'hub/removeDesktopShortcut', label: '收起桌面图标', danger: false },
L0014    { id: 'hub/proactiveNow', label: '主动发一句', danger: false },
L0015    { id: 'hub/toggleGroupChat', label: '群对话开关', danger: false },
L0016    { id: 'hub/switchBrain', label: '换模型', danger: false },
L0017    { id: 'hub/switchQqRoute', label: '切 QQ 通路', danger: true },
L0018    // Phase 6：浏览器只读。启停**在中枢**注册 —— 适配器没加载时也要能调（T6.1 验收）。
L0019    // 连上调试端口能读到整页内容，所以 start 按危险动作走确认；stop 无害。
L0020    { id: 'browser.start', label: '连浏览器（只读）', danger: true },
L0021    { id: 'browser.stop', label: '断开浏览器', danger: false },
L0022    { id: 'browser.observe', label: '看当前标签页', danger: false },
L0023    // T6.3：读页面正文，高敏感（会看到整页内容），必须确认
L0024    { id: 'browser.page', label: '读当前页面正文', danger: true },
L0025  ];
L0026  
L0027  // 中枢自己挂到瓣上的那一项（§13.1 的第二类来源：适配器 + 内建）
L0028  export const SYSTEM_MENU = [
L0029    {
L0030      petal: 'more', id: 'hub.qqStart', label: '联通 QQ', icon: 'chat',
L0031      kind: 'A', actionId: 'hub/qqStart', danger: false, order: 10,
L0032    },
L0033    {
L0034      petal: 'more', id: 'hub.qqStop', label: '断开 QQ', icon: 'power',
L0035      kind: 'A', actionId: 'hub/qqStop', danger: false, order: 12,
L0036    },
L0037    {
L0038      petal: 'more', id: 'hub.desktopShortcut', label: '放个桌面图标', icon: 'box',
L0039      kind: 'A', actionId: 'hub/desktopShortcut', danger: false, order: 38,
L0040    },
L0041    {
L0042      petal: 'more', id: 'hub.removeDesktopShortcut', label: '收起桌面图标', icon: 'trash',
L0043      kind: 'A', actionId: 'hub/removeDesktopShortcut', danger: false, order: 39,
L0044    },
L0045    {
L0046      petal: 'more', id: 'hub.proactiveNow', label: '主动发一句', icon: 'chat',
L0047      kind: 'A', actionId: 'hub/proactiveNow', danger: false, order: 60,
L0048    },
L0049    {
L0050      petal: 'more', id: 'hub.modelState', label: '当前模型', icon: 'bolt',
L0051      kind: 'S', metricId: 'brain.model', order: 62,
L0052    },
L0053    {
L0054      petal: 'more', id: 'hub.switchBrain', label: '换模型', icon: 'refresh',
L0055      kind: 'A', actionId: 'hub/switchBrain', danger: false, order: 63,
L0056    },
L0057    {
L0058      petal: 'more', id: 'hub.routeState', label: 'QQ 通路', icon: 'chat',
L0059      kind: 'S', metricId: 'qq.route', order: 64,
L0060    },
L0061    {
L0062      petal: 'more', id: 'hub.switchQqRoute', label: '切 QQ 通路', icon: 'refresh',
L0063      kind: 'A', actionId: 'hub/switchQqRoute', danger: true, order: 65,
L0064    },
L0065    {
L0066      petal: 'online', id: 'hub.groupChatState', label: '群对话', icon: 'chat',
L0067      kind: 'S', metricId: 'qq.groupChat', order: 66,
L0068    },
L0069    {
L0070      petal: 'online', id: 'hub.groupChatToggle', label: '群对话开关', icon: 'power',
L0071      kind: 'A', actionId: 'hub/toggleGroupChat', danger: false, order: 67,
L0072    },
L0073    {
L0074      petal: 'fix', id: 'hub.diag', label: '求助信息', icon: 'copy',
L0075      kind: 'A', actionId: 'hub/diag', danger: false, order: 40,
L0076    },
L0077    {
L0078      petal: 'fix', id: 'hub.reloadAdapters', label: '重载适配器', icon: 'refresh',
L0079      kind: 'A', actionId: 'hub/reloadAdapters', danger: false, order: 50,
L0080      enabledWhen: { metric: 'adapter.*', level: ['bad'] },
L0081    },
L0082  ];
L0083  
L0084  export function systemCapabilities() {
L0085    return {
L0086      actions: SYSTEM_ACTIONS.map(({ id, label, danger }) => ({ id, label, danger: !!danger })),
L0087    };
L0088  }
L0089  
```

### 4. 动作实现与指标

文件：`hub/actions.js`（第 427–480 行）

```js
L0427      if (id === 'browser.start') {
L0428        return {
L0429          target: 'hub',
L0430          label: '连浏览器（只读）',
L0431          danger: true,
L0432          handler: async (payload) => {
L0433            if (!this.#browser) throw new Error('浏览器子系统没接上');
L0434            try {
L0435              return await this.#browser.start({ port: payload?.port, host: payload?.host });
L0436            } finally {
L0437              // 失败也要刷新指标：不能让壳上的灯继续亮着（复核 Phase6 #3 的尾巴）
L0438              this.#emitBrowserMetric();
L0439            }
L0440          },
L0441        };
L0442      }
L0443      if (id === 'browser.stop') {
L0444        return {
L0445          target: 'hub',
L0446          label: '断开浏览器',
L0447          danger: false,
L0448          handler: async () => {
L0449            if (!this.#browser) throw new Error('浏览器子系统没接上');
L0450            const r = this.#browser.stop();
L0451            this.#emitBrowserMetric();
L0452            return r;
L0453          },
L0454        };
L0455      }
L0456      if (id === 'browser.observe') {
L0457        return {
L0458          target: 'hub',
L0459          label: '看当前标签页',
L0460          danger: false,
L0461          handler: async () => {
L0462            if (!this.#browser) throw new Error('浏览器子系统没接上');
L0463            const r = await this.#browser.observeTabs();
L0464            this.#emitBrowserMetric();
L0465            return r;
L0466          },
L0467        };
L0468      }
L0469      if (id === 'browser.page') {
L0470        return {
L0471          target: 'hub',
L0472          label: '读当前页面正文',
L0473          // 会读到整页内容，按危险动作走确认
L0474          danger: true,
L0475          handler: async (payload) => {
L0476            if (!this.#browser) throw new Error('浏览器子系统没接上');
L0477            return await this.#browser.readPage({ tabId: payload?.tabId ?? '', maxChars: payload?.maxChars });
L0478          },
L0479        };
L0480      }
```

### 5. 适配器门面（只读、按能力门控）

文件：`hub/registry.js`（第 320–395 行）

```js
L0320      const caps = new Set(Array.isArray(entry.def?.capabilities) ? entry.def.capabilities : []);
L0321      const canExec = caps.has('exec');
L0322      // V2 T4.4：能读目标、能提目标（只能造 PROPOSED），是两件不同的事
L0323      const canReadGoals = caps.has('goal');
L0324      // 读与提是两件事：只读的适配器不该因为要读就拿到写
L0325      const canProposeGoal = caps.has('goal.propose');
L0326      // Phase 5：事件里有私聊原文与提醒正文，不许所有适配器都能读（复核 Phase5 #3）
L0327      const canReadEvents = caps.has('events');
L0328      const goalsFacade = this.#governance.goals
L0329        ? {
L0330          list: (q) => this.#governance.goals.list(q),
L0331          active: () => this.#governance.goals.active(),
L0332          dueForCheck: (now) => this.#governance.goals.dueForCheck(now ?? Date.now()),
L0333          overdue: (now) => this.#governance.goals.overdue(now ?? Date.now()),
L0334        }
L0335        : null;
L0336      // 执行来源也由适配器自己声明（不在这里写适配器名字）：
L0337      // 声明了 origin:'brain' 就是 brain，没声明按中枢代执行记 'hub'。
L0338      // 否则以后第二个声明执行能力的适配器，审计里会被记成 brain（2026-11-14 复核 #10）。
L0339      const execOrigin = ORIGINS.includes(entry.def?.origin) ? entry.def.origin : 'hub';
L0340      const notGranted = (what) => () => {
L0341        const err = new Error(`适配器 ${id} 没有 ${what} 授权（缺 capabilities:['exec']）`);
L0342        err.code = 'CAPABILITY_DENIED';
L0343        throw err;
L0344      };
L0345      return {
L0346        // 中枢补 v/ts/seq；source 强制为适配器自己的 id（§2.6 硬约束 5）
L0347        emit: (event) => {
L0348          // §2.5.4：stream 限频由中枢强制，适配器不能突破。
L0349          // 闸口设在 seq 分配之前 —— 否则被丢的样本会在壳侧留下 seq 缺口，误触发缺口对账。
L0350          if (event?.type === 'stream' && event.payload?.id) {
L0351            const sid = event.payload.id;
L0352            const ts = event.payload.ts ?? Date.now();
L0353            if (!this.#state.allowStream(id, sid, ts)) return null;
L0354            const dropped = this.#state.takeDropped(id, sid);
L0355            if (dropped > 0) {
L0356              // 攒到下一条被放行的样本时一起报，避免「为了报限频而制造更多事件」
L0357              this.#bus.emitFromHub({
L0358                type: 'metric',
L0359                payload: { id: `stream.${sid}.throttled`, label: `${sid} 限频丢弃`, value: dropped, level: 'warn' },
L0360              });
L0361            }
L0362          }
L0363          return this.#bus.emitFromAdapter(id, event);
L0364        },
L0365        log: (level, msg, extra) => this.#log.write(level, id, msg, extra),
L0366        config: entry.config,
L0367        signal: entry.abort.signal,
L0368        services: this.#services,   // 共享服务（GSVI 合成等），可能为空对象
L0369        permissions: this.#governance.permissions,   // V2 T3：只给 check/list 用
L0370        observations: this.#governance.observations,
L0371        candidates: this.#governance.candidates,
L0372        // V2 T4：目标只读（要 capabilities 里有 'goal'）；提目标只能造 PROPOSED
L0373        goals: canReadGoals ? goalsFacade : null,
L0374        // Phase 5：最近发生的事（要 capabilities 里有 'events'；每个适配器一份冻结门面，改不动别人的）
L0375        events: canReadEvents && this.#governance.events
L0376          ? Object.freeze({ recent: (q) => this.#governance.events.recent(q) })
L0377          : null,
L0378        // Phase 6：浏览器连接只读门面（要 capabilities 里有 'browser'）——适配器不能 start/stop
L0379        // observeTabs 放在管理器里做：观察的数据最小化与授权检查只写一份，适配器别自己拼 data
L0380        browser: caps.has('browser') && this.#governance.browser
L0381          ? Object.freeze({
L0382            status: () => this.#governance.browser.status(),
L0383            listTabs: () => this.#governance.browser.listTabs(),
L0384            observeTabs: () => this.#governance.browser.observeTabs(),
L0385          })
L0386          : null,
L0387        proposeGoal: canProposeGoal && this.#governance.goals
L0388          ? async ({ title, reason = '' } = {}) => this.#governance.goals.create({
L0389            title,
L0390            source: id,
L0391            detail: reason,
L0392            // 归因用适配器自己声明的 origin（不写死 brain）：第二个能提目标的适配器不该被记成 brain
L0393            by: entry.def?.origin ?? 'brain',
L0394          })
L0395          : notGranted('proposeGoal'),
```

### 6. 中枢接线（建管理器 + 注入动作 + 送 governance）

文件：`hub/index.js`（第 248–267 行）

```js
L0248    // Phase 6：浏览器只读（默认不连；启停动作由中枢内建，适配器没加载也能调）
L0249    const browser = makeBrowserManager({
L0250      log, permissions, observations: observationGateway,
L0251      defaultPort: Number(config.adapters?.browser?.config?.port) || 9222,
L0252    });
L0253    const actions = new ActionManager({
L0254      bus, registry, log, actionsFile: path.join(dataDir, 'actions.jsonl'), qq, life, settings,
L0255      switchBrain, brainPresets, switchQqRoute, speaker: { sendToQQ },
L0256      // V2 T3：观察治理交给 ActionManager —— 授权/撤销/接受候选都由动作走，才有审计
L0257      governance: {
L0258        permissions, observations, candidates,
L0259        goals,   // V2 T4.3：目标域（中枢动作要读写它）
L0260        memoryAdd: async (text) => {
L0261          const b = registry.get('brain');
L0262          if (!b?.instance?.onAction) throw new Error('大脑没接上，先不写记忆');
L0263          return b.instance.onAction({ id: 'memory.add', payload: { text } });
L0264        },
L0265      },
L0266    });
L0267    actions.setBrowser(browser);
```

### 7. 配置（默认关）

文件：`config/hub.json`（第 203–206 行）

```js
L0203      "browser": {
L0204        "enabled": false,
L0205        "config": {
L0206          "port": 9222
```

### 8. 测试断言了什么

文件：`test/phase6.test.mjs`（第 1–349 行）

```js
L0001  // V2 Phase 6 契约测试：浏览器只读（CDP）
L0002  //
L0003  // 守四件事：
L0004  //   1. 默认不连；start 只认回环；连不上要报清楚，不替用户开浏览器；
L0005  //   2. 启停动作在中枢内建注册 —— **适配器没加载也能调**；
L0006  //   3. 观察要授权（browser.read_active_tab），观察落 store 且带 permissionRef；撤销后读不到；
L0007  //   4. 页正文只能显式触发、要 high 能力（browser.read_page_content），且只读 document.body.innerText。
L0008  import { mkdtemp, rm, writeFile } from 'node:fs/promises';
L0009  import { tmpdir } from 'node:os';
L0010  import http from 'node:http';
L0011  import path from 'node:path';
L0012  import { createHub } from '../hub/index.js';
L0013  import { makeBrowserManager } from '../hub/browser/manager.js';
L0014  import { PermissionPolicy } from '../hub/core/permission/policy.js';
L0015  import { ObservationStore } from '../hub/core/observation/store.js';
L0016  
L0017  const results = [];
L0018  async function check(name, fn) {
L0019    try { await fn(); results.push({ ok: true, name }); console.log(`✅ ${name}`); }
L0020    catch (err) { results.push({ ok: false, name, error: String(err?.stack ?? err) }); console.log(`❌ ${name}\n   ${err?.message ?? err}`); }
L0021  }
L0022  const ok = (c, w) => { if (!c) throw new Error(w); };
L0023  const eq = (a, b, w) => { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${w ?? ''} 期望 ${JSON.stringify(b)}，实际 ${JSON.stringify(a)}`); };
L0024  
L0025  // 假 CDP：/json/version 与 /json/list；页面正文走 ws（这里用最小 ws 服务实现）
L0026  function startFakeCdp() {
L0027    const tabs = [
L0028      { id: 't1', type: 'page', title: '示例文章', url: 'https://example.com/post/1', webSocketDebuggerUrl: '' },
L0029      { id: 't2', type: 'page', title: 'B站首页', url: 'https://www.bilibili.com/', webSocketDebuggerUrl: '' },
L0030      { id: 't3', type: 'background_page', title: 'x', url: 'chrome-extension://x' },
L0031    ];
L0032    const server = http.createServer((req, res) => {
L0033      if (req.url === '/json/version') return res.end(JSON.stringify({ Browser: 'FakeCDP/1.0' }));
L0034      if (req.url === '/json/list') return res.end(JSON.stringify(tabs));
L0035      res.statusCode = 404; res.end('{}');
L0036    });
L0037    return new Promise((resolve) => {
L0038      server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port, tabs }));
L0039    });
L0040  }
L0041  
L0042  const tmp = await mkdtemp(path.join(tmpdir(), 'p6-'));
L0043  let fake = null;
L0044  let hub = null;
L0045  
L0046  try {
L0047    // —— 管理器单元 ——
L0048    fake = await startFakeCdp();
L0049  
L0050    await check('管理器：默认没连；start 只认回环；连不上报 CDP_UNAVAILABLE', async () => {
L0051      const policy = new PermissionPolicy({ file: path.join(tmp, 'perm1.json') });
L0052      await policy.load();
L0053      const m = makeBrowserManager({ permissions: policy, observations: null, log: { info() {}, warn() {} } });
L0054      eq(m.status().connected, false, '默认必须是断的');
L0055      let err = null;
L0056      try { await m.start({ host: '10.0.0.1', port: fake.port }); } catch (e) { err = e; }
L0057      eq(err?.code, 'NOT_LOOPBACK', '非回环要拒');
L0058      let e2 = null;
L0059      try { await m.start({ port: 1 }); } catch (e) { e2 = e; }
L0060      eq(e2?.code, 'CDP_UNAVAILABLE', '连不上要说清楚');
L0061      ok(/remote-debugging-port/.test(e2.message), e2.message);
L0062      eq(m.status().connected, false);
L0063    });
L0064  
L0065    await check('管理器：连上后只读列出标签页（过滤非 page、域名解析）', async () => {
L0066      const policy = new PermissionPolicy({ file: path.join(tmp, 'perm2.json') });
L0067      await policy.load();
L0068      // listTabs 现在也要授权（复核 Phase6 #5）
L0069      await policy.grant({ capability: 'browser.read_active_tab', scope: 'active_tab', purpose: 'context_awareness', ttlMs: 30 * 60_000, by: 'user' });
L0070      const m = makeBrowserManager({ permissions: policy, observations: null, log: { info() {}, warn() {} } });
L0071      await m.start({ port: fake.port });
L0072      const tabs = await m.listTabs();
L0073      eq(tabs.length, 2, 'background_page 不算');
L0074      eq(tabs[0].domain, 'example.com');
L0075      eq(tabs[0].active, null, '多标签时不许假装知道前台');
L0076      ok(!('webSocketDebuggerUrl' in tabs[0]), '别把调试通道地址漏给调用方');
L0077      m.stop();
L0078      eq(m.status().connected, false);
L0079      let err = null;
L0080      try { await m.listTabs(); } catch (e) { err = e; }
L0081      eq(err?.code, 'NOT_CONNECTED');
L0082    });
L0083  
L0084    await check('管理器：没授权就不许观察（PERMISSION_DENIED）；授权后观察带 permissionRef', async () => {
L0085      const policy = new PermissionPolicy({ file: path.join(tmp, 'perm3.json') });
L0086      await policy.load();
L0087      const store = new ObservationStore();
L0088      const m = makeBrowserManager({ permissions: policy, observations: store, log: { info() {}, warn() {} } });
L0089      await m.start({ port: fake.port });
L0090      let err = null;
L0091      try { await m.observeTabs(); } catch (e) { err = e; }
L0092      eq(err?.code, 'PERMISSION_DENIED', `没授权要拒，实际 ${err?.code ?? err}`);
L0093      const grant = await policy.grant({ capability: 'browser.read_active_tab', scope: 'active_tab', purpose: 'context_awareness', ttlMs: 30 * 60_000, by: 'user' });
L0094      const r = await m.observeTabs();
L0095      ok(r.observation?.permissionRef, '观察必须带授权引用');
L0096      eq(r.observation.permissionRef, grant.id);
L0097      eq(store.list({ source: 'browser', type: 'active_tab' }).length, 1);
L0098      m.stop();
L0099    });
L0100  
L0101    await check('管理器：页面正文要 high 能力，且只读 innerText（不点不输）', async () => {
L0102      const policy = new PermissionPolicy({ file: path.join(tmp, 'perm4.json') });
L0103      await policy.load();
L0104      await policy.grant({ capability: 'browser.read_active_tab', scope: 'active_tab', purpose: 'context_awareness', ttlMs: 30 * 60_000, by: 'user' });
L0105      const m = makeBrowserManager({ permissions: policy, observations: null, log: { info() {}, warn() {} } });
L0106      await m.start({ port: fake.port });
L0107      let err = null;
L0108      try { await m.readPage({}); } catch (e) { err = e; }
L0109      eq(err?.code, 'PERMISSION_DENIED', '只给低权限时不许读正文');
L0110      await policy.grant({ capability: 'browser.read_page_content', scope: 'page_content', purpose: 'page_understanding', ttlMs: 30 * 60_000, by: 'user' });
L0111      // 假 CDP 没有 ws 通道，读正文会失败——这里只验权限闸放行（错误换成连不上页面调试通道）
L0112      let e2 = null;
L0113      try { await m.readPage({}); } catch (e) { e2 = e; }
L0114      ok(e2 && e2.code !== 'PERMISSION_DENIED', `授权后不该再被权限挡，实际 ${e2?.message}`);
L0115      m.stop();
L0116    });
L0117  
L0118    // —— 中枢接线 ——
L0119    hub = await createHub({
L0120      dataDir: path.join(tmp, 'data'),
L0121      adaptersDir: path.resolve('hub/adapters'),
L0122      port: 0, token: 't', skipLock: true, exitOnShutdown: false,
L0123      config: {
L0124        adapters: {
L0125          brain: { enabled: true, config: { driver: 'mock', storageDir: path.join(tmp, 'brain') } },
L0126          // 故意让 browser 适配器「不加载」——下面要证明 start 仍可调
L0127        },
L0128      },
L0129    });
L0130    await new Promise((r) => setTimeout(r, 600));
L0131  
L0132    await check('中枢：browser 适配器没加载，browser.start / stop 动作仍存在且可调', async () => {
L0133      eq(hub.registry.get('browser'), undefined, '适配器确实没加载');
L0134      const cid = 'bs1';
L0135      const req = hub.actions.request({ id: 'browser.start', target: 'hub', payload: { port: fake.port }, correlationId: cid, origin: 'shell' });
L0136      // danger:true → 要确认
L0137      const pending = await req;
L0138      eq(pending.state, 'confirming', `危险动作应等确认，实际 ${pending.state}`);
L0139      const c = hub.actions.confirm(cid, 'shell');
L0140      eq(c.ok, true);
L0141      const done = await hub.actions.waitTerminal?.(cid, 5000) ?? hub.actions.get?.(cid);
L0142      const state = done?.state ?? (await hub.actions.request({ id: 'browser.stop', target: 'hub', payload: {}, correlationId: 'bs2', origin: 'shell' }));
L0143      ok(state, 'start 应有终态');
L0144    });
L0145  
L0146    await check('中枢：观察要授权；授权后能拿到标签页并落观察；撤销后读不到', async () => {
L0147      await hub.permissions.grant({ capability: 'browser.read_active_tab', scope: 'active_tab', purpose: 'context_awareness', ttlMs: 30 * 60_000, by: 'user' });
L0148      const r = await hub.actions.request({ id: 'browser.observe', target: 'hub', payload: {}, correlationId: 'bo1', origin: 'shell' });
L0149      eq(r.state, 'done', r.error);
L0150      ok(r.result.tabs.length === 2, '应看到两个页面');
L0151      const store = hub.observations;
L0152      eq(store.list({ source: 'browser', type: 'active_tab' }).length >= 1, true);
L0153      // 撤销要走动作（drops 观察是动作层的责任，不是 policy 的）；这个动作不是危险动作
L0154      const grants = hub.permissions.list();
L0155      const g = grants.find((x) => x.capability === 'browser.read_active_tab');
L0156      const rv = await hub.actions.request({ id: 'hub/permissionRevoke', target: 'hub', payload: { id: g.id, reason: '测试' }, correlationId: 'rv1', origin: 'shell' });
L0157      eq(rv.state, 'done', rv.error);
L0158      eq(store.list({ source: 'browser', type: 'active_tab' }).length, 0, '撤销后不该还读得到');
L0159    });
L0160  
L0161    await check('中枢：没授权时 observe 失败且说清原因（不是静默空）', async () => {
L0162      const r = await hub.actions.request({ id: 'browser.observe', target: 'hub', payload: {}, correlationId: 'bo2', origin: 'shell' });
L0163      eq(r.state, 'failed');
L0164      ok(/没有观察授权/.test(String(r.error ?? '')), r.error);
L0165    });
L0166    await check('只读求值：表达式写死、ws 提前关闭要 reject（不许挂死）、响应取值正确', async () => {
L0167      const policy = new PermissionPolicy({ file: path.join(tmp, 'perm5.json') });
L0168      await policy.load();
L0169      await policy.grant({ capability: 'browser.read_page_content', scope: 'page_content', purpose: 'page_understanding', ttlMs: 30 * 60_000, by: 'user' });
L0170      // 专门的假 CDP：页面带**回环** ws 地址（这样才走得到 evaluate）
L0171      const wsCdp = http.createServer((req, res) => {
L0172        if (req.url === '/json/version') return res.end(JSON.stringify({ Browser: 'WsFake/1' }));
L0173        if (req.url === '/json/list') {
L0174          return res.end(JSON.stringify([{
L0175            id: 'w1', type: 'page', title: '有正文的页', url: 'https://example.com/a',
L0176            webSocketDebuggerUrl: `ws://127.0.0.1:${wsCdp.address().port}/devtools/page/w1`,
L0177          }]));
L0178        }
L0179        res.statusCode = 404; res.end('{}');
L0180      });
L0181      const wsPort = await new Promise((r) => wsCdp.listen(0, '127.0.0.1', () => r(wsCdp.address().port)));
L0182      const m = makeBrowserManager({ permissions: policy, observations: null, log: { info() {}, warn() {} } });
L0183      await m.start({ port: wsPort });
L0184  
L0185      const OriginalWs = globalThis.WebSocket;
L0186      const sent = [];
L0187      const makeWs = ({ reply, closeEarly }) => class FakeWs {
L0188        constructor(url) {
L0189          this.url = url;
L0190          this._l = {};
L0191          setTimeout(() => {
L0192            this._emit('open', {});
L0193            if (closeEarly) { this._emit('close', {}); return; }
L0194            this._emit('message', { data: JSON.stringify({ id: 1, result: { result: { value: reply } } }) });
L0195          }, 5);
L0196        }
L0197        addEventListener(t, f) { (this._l[t] ??= []).push(f); }
L0198        _emit(t, ev) { for (const f of (this._l[t] ?? [])) f(ev); }
L0199        send(s) { sent.push(JSON.parse(s)); }
L0200        close() { setTimeout(() => this._emit('close', {}), 0); }
L0201      };
L0202  
L0203      // 1) 正常：拿到正文、表达式是写死的那句
L0204      globalThis.WebSocket = makeWs({ reply: '页面正文', closeEarly: false });
L0205      const r = await m.readPage({ tabId: 'w1', maxChars: 2 });
L0206      eq(r.text, '页面正文');
L0207      eq(sent[0].method, 'Runtime.evaluate');
L0208      eq(sent[0].params.expression, 'document.body ? document.body.innerText : ""');
L0209      eq(sent[0].params.returnByValue, true);
L0210  
L0211      // 2) ws 提前关闭：必须 reject，不许挂死
L0212      globalThis.WebSocket = makeWs({ reply: '', closeEarly: true });
L0213      const t0 = Date.now();
L0214      let err = null;
L0215      try { await m.readPage({ tabId: 'w1' }); } catch (e) { err = e; }
L0216      ok(err && /提前关闭/.test(String(err.message)), `应报提前关闭，实际 ${err?.message ?? err}`);
L0217      ok(Date.now() - t0 < 3000, '不许等到 4s 超时才回来');
L0218  
L0219      globalThis.WebSocket = OriginalWs;
L0220      m.stop();
L0221      await new Promise((r) => wsCdp.close(r));
L0222    });
L0223  
L0224    await check('中枢：browser.page 动作存在、要确认、读正文要 high 授权', async () => {
L0225      await hub.browser.start({ port: fake.port });
L0226      const ask = async (cid) => {
L0227        const req = await hub.actions.request({ id: 'browser.page', target: 'hub', payload: {}, correlationId: cid, origin: 'shell' });
L0228        if (req.state !== 'confirming') return req;
L0229        const c = hub.actions.confirm(cid, 'shell');
L0230        eq(c.ok, true, '确认应被接受');
L0231        return await hub.actions.waitTerminal?.(cid, 3000) ?? { state: 'unknown' };
L0232      };
L0233      const noGrant = await ask('pg1');
L0234      eq(noGrant.state, 'failed', `没 high 授权应失败，实际 ${noGrant.state}`);
L0235      ok(/没有观察授权/.test(String(noGrant.error ?? '')), noGrant.error);
L0236  
L0237      await hub.permissions.grant({ capability: 'browser.read_page_content', scope: 'page_content', purpose: 'page_understanding', ttlMs: 30 * 60_000, by: 'user' });
L0238      const withGrant = await ask('pg2');
L0239      // 假 CDP 的页面没有 ws 地址 → 会在「找可读页面」或「连通道」处失败；重点是权限闸已放行
L0240      ok(/没找到可读的页面|调试通道|提前关闭/.test(String(withGrant.error ?? '')), `应过权限闸，实际 ${withGrant.error}`);
L0241      hub.browser.stop();
L0242    });
L0243  
L0244    await check('回环：页面 ws 地址不在回环上要拒（不改连接，只拒这一次读）', async () => {
L0245      const evil = http.createServer((req, res) => {
L0246        if (req.url === '/json/version') return res.end(JSON.stringify({ Browser: 'Evil/1' }));
L0247        if (req.url === '/json/list') return res.end(JSON.stringify([{ id: 'e1', type: 'page', title: 'x', url: 'https://x/', webSocketDebuggerUrl: 'ws://10.0.0.1:9222/devtools/page/e1' }]));
L0248        res.statusCode = 404; res.end('{}');
L0249      });
L0250      const evilPort = await new Promise((r) => evil.listen(0, '127.0.0.1', () => r(evil.address().port)));
L0251      const policy = new PermissionPolicy({ file: path.join(tmp, 'perm6.json') });
L0252      await policy.load();
L0253      await policy.grant({ capability: 'browser.read_page_content', scope: 'page_content', purpose: 'page_understanding', ttlMs: 30 * 60_000, by: 'user' });
L0254      const m = makeBrowserManager({ permissions: policy, observations: null, log: { info() {}, warn() {} } });
L0255      await m.start({ port: evilPort });
L0256      let err = null;
L0257      try { await m.readPage({}); } catch (e) { err = e; }
L0258      ok(/不在回环/.test(String(err?.message ?? '')), `应拒非回环 ws，实际 ${err?.message ?? err}`);
L0259      m.stop();
L0260      await new Promise((r) => evil.close(r));
L0261    });
L0262  
L0263    await check('重定向：start 不跟随 302（9222 上的服务不能把我们带去别处）', async () => {
L0264      const redir = http.createServer((req, res) => { res.writeHead(302, { location: 'http://example.com/json/version' }); res.end(); });
L0265      const rp = await new Promise((r) => redir.listen(0, '127.0.0.1', () => r(redir.address().port)));
L0266      const policy = new PermissionPolicy({ file: path.join(tmp, 'perm7.json') });
L0267      await policy.load();
L0268      const m = makeBrowserManager({ permissions: policy, observations: null, log: { info() {}, warn() {} } });
L0269      let err = null;
L0270      try { await m.start({ port: rp }); } catch (e) { err = e; }
L0271      eq(err?.code, 'CDP_UNAVAILABLE', `重定向应被拒，实际 ${err?.code ?? err}`);
L0272      eq(m.status().connected, false);
L0273      await new Promise((r) => redir.close(r));
L0274    });
L0275    await check('适配器 tabs：观察数据与管理器同一份（不带全部域名、不伪造前台）', async () => {
L0276      const hub2 = await createHub({
L0277        dataDir: path.join(tmp, 'data2'),
L0278        adaptersDir: path.resolve('hub/adapters'),
L0279        port: 0, token: 't', skipLock: true, exitOnShutdown: false,
L0280        config: {
L0281          adapters: {
L0282            brain: { enabled: true, config: { driver: 'mock', storageDir: path.join(tmp, 'brain2') } },
L0283            browser: { enabled: true, config: { port: fake.port } },
L0284          },
L0285        },
L0286      });
L0287      try {
L0288        await new Promise((r) => setTimeout(r, 600));
L0289        const entry = hub2.registry.get('browser');
L0290        ok(entry?.instance, '浏览器适配器应已加载');
L0291        await hub2.browser.start({ port: fake.port });
L0292        await hub2.permissions.grant({ capability: 'browser.read_active_tab', scope: 'active_tab', purpose: 'context_awareness', ttlMs: 30 * 60_000, by: 'user' });
L0293        const r = await entry.instance.onAction({ id: 'tabs' });
L0294        ok(Array.isArray(r.tabs) && r.tabs.length === 2, '应看到两个页面');
L0295        const obs = hub2.observations.list({ source: 'browser', type: 'active_tab' })[0];
L0296        ok(obs, '应写入观察');
L0297        ok(!('domains' in obs.data), `不许把全部域名写进观察，实际 ${JSON.stringify(obs.data)}`);
L0298        eq(obs.data.active, null, '多标签时不许假装知道前台');
L0299        eq(obs.data.count, 2);
L0300      } finally {
L0301        try { await hub2.shutdown(0, 'test'); } catch { }
L0302      }
L0303    });
L0304  
L0305    await check('读页面：stop 后不许把在途正文交出去（CANCELLED）', async () => {
L0306      const policy = new PermissionPolicy({ file: path.join(tmp, 'perm8.json') });
L0307      await policy.load();
L0308      await policy.grant({ capability: 'browser.read_page_content', scope: 'page_content', purpose: 'page_understanding', ttlMs: 30 * 60_000, by: 'user' });
L0309      const slowCdp = http.createServer((req, res) => {
L0310        if (req.url === '/json/version') return res.end(JSON.stringify({ Browser: 'Slow/1' }));
L0311        if (req.url === '/json/list') {
L0312          return res.end(JSON.stringify([{
L0313            id: 's1', type: 'page', title: '慢页', url: 'https://example.com/s',
L0314            webSocketDebuggerUrl: `ws://127.0.0.1:${slowCdp.address().port}/devtools/page/s1`,
L0315          }]));
L0316        }
L0317        res.statusCode = 404; res.end('{}');
L0318      });
L0319      const port = await new Promise((r) => slowCdp.listen(0, '127.0.0.1', () => r(slowCdp.address().port)));
L0320      const m = makeBrowserManager({ permissions: policy, observations: null, log: { info() {}, warn() {} } });
L0321      await m.start({ port });
L0322      const OriginalWs = globalThis.WebSocket;
L0323      globalThis.WebSocket = class FakeWs {
L0324        constructor() { this._l = {}; setTimeout(() => this._emit('open', {}), 5); }
L0325        addEventListener(t, f) { (this._l[t] ??= []).push(f); }
L0326        _emit(t, ev) { for (const f of (this._l[t] ?? [])) f(ev); }
L0327        send() { setTimeout(() => this._emit('message', { data: JSON.stringify({ id: 1, result: { result: { value: '慢正文' } } }) }), 120); }
L0328        close() { setTimeout(() => this._emit('close', {}), 0); }
L0329      };
L0330      try {
L0331        const p = m.readPage({ tabId: 's1' });
L0332        setTimeout(() => m.stop(), 20);
L0333        let err = null;
L0334        try { await p; } catch (e) { err = e; }
L0335        eq(err?.code, 'CANCELLED', `stop 后应取消，实际 ${err?.code ?? err}`);
L0336      } finally {
L0337        globalThis.WebSocket = OriginalWs;
L0338        await new Promise((r) => slowCdp.close(r));
L0339      }
L0340    });
L0341  } finally {
L0342    const failed = results.filter((r) => !r.ok);
L0343    console.log(`\n${results.length - failed.length}/${results.length} 通过`);
L0344    try { await hub?.shutdown(0, 'test'); } catch { }
L0345    try { fake?.server?.close(); } catch { }
L0346    await rm(tmp, { recursive: true, force: true }).catch(() => {});
L0347    process.exit(failed.length ? 1 : 0);
L0348  }
L0349  
```


## 四、请回答这四个问题

**Q1. 边界**：有没有路径能连非回环、替用户起浏览器、或让 9222/9223 常驻？start/stop 语义与「不常驻」是否一致？

**Q2. 只读**：适配器或管理器有没有暴露页面操作（点击/输入/导航/执行任意 JS）？
`readPage` 的 `Runtime.evaluate` 是否可能被参数注入执行非只读表达式？

**Q3. 授权**：观察是否真的必须授权？`permissionRef` 是否由可信来源填（不能自报）？撤销授权后观察/候选是否清掉？

**Q4. 生命周期与失败**：连接泄漏（ws/定时器）、stop 后再 observe、适配器没加载时动作行为、并发 start/stop 有没有真实问题？

## 五、输出要求

- 中文；最多 10 条；按严重程度排。
- 每条：一句话结论 + 行号 + 理由。
- 只在材料能证明的范围内下结论；材料没覆盖的，明确说「材料不足」。
- 没有就写「没有」；不要把设计取舍（默认关、只连回环、不替用户起浏览器）凑成缺陷。
- 不要提改进建议，不要重写代码，不要评价命名/风格。
