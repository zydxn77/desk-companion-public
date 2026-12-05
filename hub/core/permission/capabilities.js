// 能力登记 —— V2 T3.1
//
// 「能观察到什么」这件事要先有名单。没有名单的能力，一律拒（fail-closed）。
// 这里只有 id/标签/默认范围；**能不能用**是 PermissionPolicy 的事（T3.2），别混。

export const CAPABILITIES = Object.freeze([
  { id: 'browser.read_active_tab', label: '读当前标签页', scope: 'active_tab', sensitive: 'low' },
  { id: 'browser.read_page_content', label: '读页面正文', scope: 'page_content', sensitive: 'high' },
  // 2026-11-30：DOM 级点击（认元素不认坐标）。写操作，high 敏感；fullAccess 放行。
  { id: 'browser.click_element', label: '点网页元素', scope: 'element', sensitive: 'high' },
  { id: 'system.read_window', label: '读前台窗口', scope: 'window', sensitive: 'medium' },
  // T8.0（资源级权限）：桌面三件事并进同一套权限 —— 资源就是「哪个软件 / 哪个窗口 / 哪组键」。
  // 白名单仍是资源枚举（能授的范围就这些），但**过不过**由 PermissionPolicy 判。
  { id: 'desktop.open_app', label: '打开白名单软件', scope: 'app', sensitive: 'medium' },
  { id: 'desktop.focus_window', label: '叫醒窗口', scope: 'window', sensitive: 'low' },
  { id: 'desktop.send_keys', label: '发按键', scope: 'keys', sensitive: 'medium' },
  // X11：复刻 GUI 操作（截图/点击/输入/滚动/拖拽）。敏感级 high：这些能真的动他的机器。
  { id: 'desktop.screenshot', label: '截前台窗口', scope: 'desktop', sensitive: 'high' },
  { id: 'desktop.click', label: '点击屏幕', scope: 'desktop', sensitive: 'high' },
  { id: 'desktop.type_text', label: '输入文字', scope: 'desktop', sensitive: 'high' },
  { id: 'desktop.scroll', label: '滚动屏幕', scope: 'desktop', sensitive: 'medium' },
  { id: 'desktop.drag', label: '拖拽', scope: 'desktop', sensitive: 'high' },
  // 2026-11-27：Windows Computer Use Pro（数据驱动，面板自动出现，复用 30 分钟授权/撤销）
  // 2026-11-28 复核修 N1：这里原来是 'window' / 'app'，而 hub/index.js 是按 `window:<标题>` 查的，
  // scopeMatches 只做等值或 glob → 授了也永远不匹配，四个 win_* 在关掉完全权限后全部不可用。
  // 统一成 `window:*`（glob 覆盖所有窗口）。粒度是「整类放行」，比逐窗口粗，但至少闸门是活的；
  // 将来要逐窗口授权，得在面板上开一个「选窗口」的入口，把 `window:<标题>` 真正传下来。
  { id: 'windows.list', label: '列窗口与句柄（全部窗口）', scope: 'window:*', sensitive: 'low' },
  { id: 'windows.inspect_ui', label: '读窗口控件树（全部窗口）', scope: 'window:*', sensitive: 'medium' },
  { id: 'windows.inspect_text', label: '读窗口文字（全部窗口）', scope: 'window:*', sensitive: 'medium' },
  { id: 'windows.inspect_ocr', label: '认窗口上的字（全部窗口）', scope: 'window:*', sensitive: 'high' },
  { id: 'windows.capture', label: '截窗口带标尺（全部窗口）', scope: 'window:*', sensitive: 'high' },
  { id: 'windows.uia_act', label: '后台操作控件（全部窗口）', scope: 'window:*', sensitive: 'high' },
  { id: 'windows.send_text', label: '往窗口输入文字（全部窗口）', scope: 'window:*', sensitive: 'high' },
  // 群聊/私聊的「谁在说」不属于环境观察，先不登记；登记了就会有人想拿它做画像。
]);

const BY_ID = new Map(CAPABILITIES.map((c) => [c.id, c]));

export function listCapabilities() {
  return CAPABILITIES.map((c) => ({ ...c }));
}

export function getCapability(id) {
  return BY_ID.get(String(id ?? '')) ?? null;
}

export function assertCapability(id) {
  const c = getCapability(id);
  if (!c) {
    const err = new Error(`没有这个能力：${id}`);
    err.code = 'UNKNOWN_CAPABILITY';
    throw err;
  }
  return c;
}
