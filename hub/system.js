// 中枢内建动作 + 内建菜单 —— 架构 §13.9 / §13.1。
//
// 为什么单独一份：中枢自己就有一批动作（重载适配器、将来的退出），它们不属于任何适配器，
// 但**必须进同一份能力清单**，否则壳的径向盘会漏一瓣（交接稿 §5.2 第 3 个缺陷的根）。
// 规矩：不把中枢伪装成适配器。adapters 是 adapters，system 是 system，快照里分开给。

export const SYSTEM_ACTIONS = [
  { id: 'hub/reloadAdapters', label: '重载适配器', danger: false },
  { id: 'hub/diag', label: '复制求助信息', danger: false },
  { id: 'hub/qqStart', label: '联通 QQ', danger: false },
  { id: 'hub/qqStop', label: '断开 QQ', danger: false },
  { id: 'hub/desktopShortcut', label: '放个桌面图标', danger: false },
  { id: 'hub/removeDesktopShortcut', label: '收起桌面图标', danger: false },
  // 2026-11-24：放/收合成一个「一键切换」——盘上只占一格，两个老动作本体保留给模型/外部调用
  { id: 'hub/toggleDesktopShortcut', label: '桌面图标（放/收）', danger: false },
  { id: 'hub/proactiveNow', label: '主动发一句', danger: false },
  { id: 'hub/toggleGroupChat', label: '群对话开关', danger: false },
  { id: 'hub/switchBrain', label: '换模型', danger: false },
  { id: 'hub/switchQqRoute', label: '切 QQ 通路', danger: true },
  { id: 'hub/capabilities', label: '她的能力', danger: false },
  { id: 'hub/features', label: '功能开关总览', danger: false },
  { id: 'hub/capabilityPolicy', label: '能力权限总览', danger: false },
  // 2026-11-20：改代码的「任务授权」—— 一次开 15 分钟、40 次写入，结束或超时自动失效。
  // 开的时候要确认（危险），开完之后 file_write / file_edit 就不再逐次问人。
  { id: 'hub/codeGrant', label: '开始改代码', danger: true },
  { id: 'hub/filesMode', label: '切换文件权限', danger: true },
  // 2026-11-24：三档轮换（只读 → 工作区 → 整机），danger 走确认；与 hub/filesMode 两档切换并存
  { id: 'hub/toolMode', label: '切换权限档位（只读/工作区/整机）', danger: true },
  { id: 'hub/codeGrantEnd', label: '结束改代码', danger: false },
  // 2026-11-24：开始/结束合成一个「一键切换」——盘上只占一格，两个老动作本体保留给模型/外部调用
  { id: 'hub/codeGrantToggle', label: '改代码（开/关）', danger: true },
  // Phase 6：浏览器只读。启停**在中枢**注册 —— 适配器没加载时也要能调（T6.1 验收）。
  // 连上调试端口能读到整页内容，所以 start 按危险动作走确认；stop 无害。
  { id: 'browser.start', label: '连浏览器（只读）', danger: true },
  { id: 'browser.stop', label: '断开浏览器', danger: false },
  { id: 'browser.observe', label: '看当前标签页', danger: false },
  // T6.3：读页面正文，高敏感（会看到整页内容），必须确认
  { id: 'browser.page', label: '读当前页面正文', danger: true },
  // 感官：看屏幕 / 桌面控制（默认关，打开后每次都要确认）
  { id: 'vision.look', label: '看屏幕', danger: true },
  { id: 'desktop.openApp', label: '打开一个软件', danger: true },
  { id: 'desktop.focus', label: '把窗口叫到前面', danger: true },
  { id: 'desktop.keys', label: '发一组按键', danger: true },
];

// 中枢自己挂到瓣上的那一项（§13.1 的第二类来源：适配器 + 内建）
// 2026-11-24 整理：按用途重排归属、删掉重复/不需要的项。
// 动作本体全部保留（模型/外部还能调），这里只决定「盘上显示哪些、放在哪一瓣」。
export const SYSTEM_MENU = [
  // 2026-11-24：「跟她聊」瓣连同「新对话」从盘上撤掉（动作本体保留，聊天走 QQ/托盘入口）
  // —— QQ（qq）：连接 / 群对话 / 通路归到一瓣，不再散在「她在干嘛」和「设置」——
  {
    petal: 'qq', id: 'hub.qqStart', label: '联通 QQ', icon: 'chat',
    kind: 'A', actionId: 'hub/qqStart', danger: false, order: 10,
  },
  {
    petal: 'qq', id: 'hub.qqStop', label: '断开 QQ', icon: 'power',
    kind: 'A', actionId: 'hub/qqStop', danger: false, order: 12,
  },
  // 状态贴在动作上：点一下切换，标签后直接显示当前开/关（metricState 不挑 kind）
  {
    petal: 'qq', id: 'hub.groupChatToggle', label: '群对话', icon: 'power',
    kind: 'A', actionId: 'hub/toggleGroupChat', metricId: 'qq.groupChat', danger: false, order: 20,
  },
  {
    petal: 'qq', id: 'hub.switchQqRoute', label: '切通路', icon: 'refresh',
    kind: 'A', actionId: 'hub/switchQqRoute', danger: true, order: 30,
  },

  // —— 她的能力（ability）：开始/结束改代码合成一键切换 ——
  // 2026-11-24：「她会做什么」从盘上撤掉（聊天里直接问她即可），动作本体保留
  {
    petal: 'ability', id: 'hub.codeGrantToggle', label: '改代码', icon: 'box',
    kind: 'A', actionId: 'hub/codeGrantToggle', metricId: 'code.grant', danger: true, order: 9,
  },
  {
    petal: 'ability', id: 'hub.toolMode', label: '权限档位', icon: 'box',
    kind: 'A', actionId: 'hub/toolMode', metricId: 'files.mode', danger: true, order: 11,
  },

  // —— 桌面（desktop）：放/收合成一个开关，点一下切换、标签后贴当前有无 ——
  {
    petal: 'desktop', id: 'hub.toggleDesktopShortcut', label: '桌面图标', icon: 'box',
    kind: 'A', actionId: 'hub/toggleDesktopShortcut', metricId: 'desktop.shortcut', danger: false, order: 38,
  },

  // —— 设置与修复（fix）：模型状态+切换合成一个可点项（labelWithState 贴模型名）——
  {
    petal: 'fix', id: 'hub.switchBrain', label: '换模型', icon: 'refresh',
    kind: 'A', actionId: 'hub/switchBrain', metricId: 'brain.model', danger: false, order: 30,
  },
  {
    petal: 'fix', id: 'hub.diag', label: '求助信息', icon: 'copy',
    kind: 'A', actionId: 'hub/diag', danger: false, order: 40,
  },
];

export function systemCapabilities() {
  return {
    actions: SYSTEM_ACTIONS.map(({ id, label, danger }) => ({ id, label, danger: !!danger })),
  };
}
