// 浏览器统一门面 —— 把「看网页/读正文/点东西/看屏幕」三条手段收进一个接口
//
// 背景（2026-12-04）：
//   灵溪够到网页/界面有三条互不通话的路：
//     ① CDP 附着（hub/browser/manager.js）——带他自己的登录态，认 DOM 元素，能读能点；
//     ② DeepSeek Fetch（hub/core/fetch/index.js）——只读抓正文，不带 cookie/不执行脚本；
//     ③ 桌面截图 + 比例坐标点击（hub/desktop/control.js）——不认识网页元素，只认屏幕坐标，
//        是 ① 点不到时的兜底（brain 提示词里早就写了这条降级规则）。
//   这三套参数和「没连上」的错误表现都不一样，调用方要记三份。此门面统一命名与路由。
//
// 设计边界（重要，别改坏）：
//   * **不接管实例所有权**：cdp / fetch / desktop 三个实例由中枢创建并注入，
//     actions.js 还通过 setBrowser / attachSenses 持有它们。门面只是薄封装，
//     所有实际操作都委托给后端原方法 —— 后端的授权闸门（assertCapability /
//     permissions.check / assertAuthorized）照旧生效，这里一道都不省。
//   * **不新增权限**：门面不 check 任何东西，权限语义完全属于后端。
//   * **不改成功返回值、不改错误文案**：后端给什么就原样透传什么。只在**错误对象**上补
//     `via` / `hint` 两个诊断字段，方便调用方知道还能改走哪条路（旧调用方读 message 不变）。
//   * **路由按参数形态，不做隐式危险降级**：CDP 没连时不会偷偷改走别的后端 ——
//     没给坐标就没法用桌面点击，硬降级只会点错地方。只抛带 hint 的清楚错误，
//     真正的降级由调用方（模型看截图给坐标）决定，跟现有 brain 提示词一致。
//
// 统一动作 → 后端：
//   status()                 CDP status + Fetch config + Desktop enabled 汇总
//   listTabs() / observeTabs()  CDP
//   read({url})              Fetch（只读、无登录态、要联网）
//   read({tabId})            CDP readPage（读当前页、带登录态）
//   click({byText/bySelector})  CDP DOM 点击（认元素不认坐标）
//   click({x,y})             Desktop 坐标点击（兜底）
//   capture()                Desktop 截图（配合上面坐标点击）
//   start()/stop()           CDP 连接管理（原有 browser.* 动作语义不变）

export function makeBrowserBackend({ cdp, fetch, desktop, log } = {}) {
  const has = (o, m) => !!o && typeof o[m] === 'function';

  function assertBackend(name, obj, method) {
    if (!has(obj, method)) {
      const e = new Error(`浏览器门面缺少后端：${name}.${method} 没接上`);
      e.code = 'BACKEND_MISSING';
      e.via = name;
      throw e;
    }
  }

  // 补诊断字段，不改 message / code —— 现有调用方读到的错误文案完全一致。
  function annotate(err, via, hint) {
    if (err && typeof err === 'object') {
      if (via && err.via === undefined) err.via = via;
      if (hint && err.hint === undefined) err.hint = hint;
    }
    return err;
  }

  // 三个后端谁在线：给 UI / 诊断用，不触发任何连接动作。
  function status() {
    let cdpState = null;
    try { cdpState = has(cdp, 'status') ? cdp.status() : null; }
    catch { cdpState = null; }
    let fetchState = null;
    try { fetchState = has(fetch, 'config') ? fetch.config() : null; }
    catch { fetchState = null; }
    let desktopState = null;
    try { desktopState = has(desktop, 'enabled') ? { enabled: !!desktop.enabled() } : null; }
    catch { desktopState = null; }
    // 路由表：统一动作 → 当前实际会走哪个后端（诊断用，不触发连接）。
    // read 分两路看有没有 url，click 分两路看给的是元素还是坐标，这里只标可用后端。
    const available = [];
    if (cdpState?.connected) available.push('cdp');
    if (fetchState?.hasKey && fetchState?.enabled !== false) available.push('fetch');
    if (desktopState?.enabled) available.push('desktop');
    const routes = {
      tabs: cdpState?.connected ? 'cdp' : null,
      observeTabs: cdpState?.connected ? 'cdp' : null,
      'read(url)': fetchState?.hasKey && fetchState?.enabled !== false ? 'fetch' : null,
      'read(tabId)': cdpState?.connected ? 'cdp' : null,
      'click(element)': cdpState?.connected ? 'cdp' : null,
      'click(x,y)': desktopState?.enabled ? 'desktop' : null,
      capture: desktopState?.enabled ? 'desktop' : null,
    };
    return { cdp: cdpState, fetch: fetchState, desktop: desktopState, available, routes };
  }

  async function listTabs() {
    assertBackend('cdp', cdp, 'listTabs');
    return await cdp.listTabs();
  }

  async function observeTabs() {
    assertBackend('cdp', cdp, 'observeTabs');
    return await cdp.observeTabs();
  }

  // 读正文：给了 url 走 Fetch；没给（读当前页）走 CDP。
  // Fetch 只读不登录，CDP 带登录态 —— 这个区别由参数形态表达，调用方不必知道后端名。
  async function read({ url = '', tabId = '', maxChars = 2000 } = {}) {
    const u = String(url ?? '').trim();
    if (u) {
      assertBackend('fetch', fetch, 'fetchPage');
      try {
        return await fetch.fetchPage(u);   // 原样透传，不多加一个字段
      } catch (err) {
        throw annotate(err, 'fetch', '这个链接读不到；若要读登录后的页面，先连 CDP 再 read({tabId})');
      }
    }
    assertBackend('cdp', cdp, 'readPage');
    // 不在这里提前判 connected —— 让 CDP 后端自己抛它的标准错误（文案/code 与原来一致），
    // 门面只补 hint。这样现有调用方读到的错误完全不变。
    try {
      return await cdp.readPage({ tabId, maxChars });
    } catch (err) {
      throw annotate(err, 'cdp', '给 url 可走 read({url})（只读、无登录态）；或连上 CDP 再读当前页');
    }
  }

  // 点击：给了元素描述走 CDP（认元素），只给坐标走 Desktop（兜底）。
  // 两者都没给就报错，绝不瞎点。
  async function click({ byText = '', bySelector = '', index = 0, tabId = '', x, y, button = 'left' } = {}) {
    const text = String(byText ?? '').trim();
    const selector = String(bySelector ?? '').trim();
    const hasElement = !!(text || selector);
    const px = Number(x);
    const py = Number(y);
    const hasPoint = x !== '' && y !== '' && x !== null && y !== null && Number.isFinite(px) && Number.isFinite(py);

    if (hasElement) {
      assertBackend('cdp', cdp, 'click');
      // 同样不提前判 connected：CDP 自己的 NOT_CONNECTED 文案照旧给调用方。
      try {
        return await cdp.click({ byText: text, bySelector: selector, index, tabId });
      } catch (err) {
        // CDP 连着但元素找不到 —— 不隐式降级：桌面坐标得由模型看截图给，门面拿不到。
        throw annotate(err, 'cdp', '元素点不到时，用 capture() 截图后 click({x,y}) 兜底');
      }
    }
    if (hasPoint) {
      assertBackend('desktop', desktop, 'click');
      try {
        return await desktop.click(px, py, { button: String(button || 'left') });
      } catch (err) {
        throw annotate(err, 'desktop', '桌面点击失败；网页里的按钮优先 click({byText}) 走 CDP');
      }
    }
    const e = new Error('要点什么：给文字/CSS 选择器（走 CDP），或给截图坐标 x,y（走桌面兜底）');
    e.code = 'BAD_CLICK_TARGET';
    throw annotate(e, 'backend', '点网页按钮优先 click({byText:"按钮文字"})；点不到再 capture() + click({x,y})');
  }

  // 看屏幕：桌面截图，作为坐标点击的前置动作。
  async function capture() {
    assertBackend('desktop', desktop, 'screenshot');
    try {
      return await desktop.screenshot();
    } catch (err) {
      throw annotate(err, 'desktop', '截图失败；只读网页正文可用 read({url})');
    }
  }

  async function start(args) {
    assertBackend('cdp', cdp, 'start');
    return await cdp.start(args);
  }

  function stop() {
    assertBackend('cdp', cdp, 'stop');
    return cdp.stop();
  }

  return {
    status, listTabs, observeTabs, read, click, capture, start, stop,
    // 原样暴露后端，给确实需要专属能力的地方（desktop.scroll / drag / type 等），
    // 避免为了统一而把非网页能力硬塞进门面。
    backends: () => ({ cdp, fetch, desktop }),
  };
}
