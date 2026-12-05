// 浏览器只读适配器 —— V2 T6.1 / T6.2 / T6.3
//
// 位置说明（计划写死）：**连接与启停不在这个适配器里**。
//   * `browser.start` / `browser.stop` 由中枢内建注册（hub/system.js）——适配器没加载也能调，
//     否则就是「开机键藏在没开的机器里」；
//   * 这个适配器只做两件事：报「连没连上」的指标；提供一个**只读**动作 `tabs`
//     （取标题/URL/域名，写一条观察，走 ctx.observations 门面 → 授权/权限引用由门面填）。
//   * 默认 `enabled:false`（config/hub.json）：不加载、不连、不占端口。
//
// 适配器不拥有页面操作能力：这里没有 click / type / navigate 的入口。

export default {
  apiVersion: 1,
  id: 'browser',
  name: '浏览器（只读）',
  capabilities: ['browser'],
  origin: 'browser',

  configSchema: {
    type: 'object',
    properties: {
      // 校验器不认 title/description 这类注解关键字，只留类型与边界
      port: { type: 'number', default: 9222, minimum: 1, maximum: 65535 },
      // 2026-11-24（他要的）：开机就自己连一次，不用在盘上点「连浏览器」。
      // 默认 false —— 想默认连的人显式打开，别替所有人改默认。
      autoConnect: { type: 'boolean', default: false },
    },
    additionalProperties: false,
  },

  actions: [
    { id: 'tabs', label: '看当前标签页', danger: false, desc: '只读：标题 / URL / 域名 / 数量，写一条观察' },
  ],

  menu: [],

  async start(ctx) {
    this._ctx = ctx;
    // 连没连上由中枢的 browser.* 动作控制，这里只报状态
    try {
      const s = ctx.browser?.status?.() ?? { connected: false };
      ctx.emit({
        type: 'metric',
        payload: { id: 'browser.cdp', label: '浏览器', value: s.connected ? s.port : 0, unit: s.connected ? '端口' : '', level: s.connected ? 'ok' : 'off' },
      });
    } catch { /* 指标失败不影响加载 */ }
  },

  async stop() {
    this._ctx = null;
  },

  async onAction({ id, payload } = {}) {
    const ctx = this._ctx;
    if (id !== 'tabs') throw new Error(`不知道的动作：${id}`);
    if (!ctx?.browser) throw new Error('浏览器连接没接上（先调 browser.start）');
    // 观察**交给管理器**做：数据最小化（只写当前页 + 数量）与授权检查只写一份。
    // 以前适配器自己拼 data，把全部标签页域名塞了进去、还把第一个标签当成当前页 ——
    // 管理器修了 #5/#7，适配器这条独立路径漏了（复核 Phase6-2 #1）。
    return await ctx.browser.observeTabs();
  },
};
