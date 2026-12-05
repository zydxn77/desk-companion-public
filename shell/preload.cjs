// preload —— 渲染进程只拿到这几个具名函数，不是 ipcRenderer（§6）。
//
// ⚠️ 必须是 CJS（.cjs）：sandbox:true 的 preload 不支持 ESM，
//    而且 package.json 里 type=module，写成 .js 会被当成 ESM 解析，直接挂。
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('desk', {
  // 穿透：true = 忽略鼠标（穿透给下面）
  setPassthrough: (ignore) => ipcRenderer.send('passthrough', !!ignore),
  // 拖窗口：屏幕坐标增量；松手时单独报一次（贴边吸附判定靠它，moved 在 Windows 不可靠）
  dragMove: (dx, dy) => ipcRenderer.send('drag-move', { dx, dy }),
  dragEnd: () => ipcRenderer.send('drag-end'),
  // 贴边小胶囊滑出整圆：正常靠主进程悬停触发，这里是点击兜底
  dockExpand: () => ipcRenderer.send('dock:expand'),
  onDockState: (cb) => {
    const fn = (_e, s) => cb(s);
    ipcRenderer.on('dock:state', fn);
    return () => ipcRenderer.removeListener('dock:state', fn);
  },
  quit: () => ipcRenderer.send('quit'),
  // 形态：collapsed / card / ring
  setLayout: (mode) => ipcRenderer.send('layout', String(mode)),
  onLayoutSide: (cb) => {
    const fn = (_e, side) => cb(side);
    ipcRenderer.on('layout-side', fn);
    return () => ipcRenderer.removeListener('layout-side', fn);
  },
  onLayout: (cb) => {
    const fn = (_e, m) => cb(m);
    ipcRenderer.on('layout', fn);
    return () => ipcRenderer.removeListener('layout', fn);
  },

  // 动作：只发请求；确认/取消走 hub:control
  sendAction: (id, payload, correlationId) => ipcRenderer.invoke('hub:action', { id, payload, correlationId }),
  sendControl: (t, correlationId) => ipcRenderer.invoke('hub:control', { t, correlationId }),
  // 壳里的语音放完了：告诉中枢把「在说话」收成 idle（状态跟随实际播放）
  voiceEnd: () => ipcRenderer.invoke('hub:control', { t: 'voiceEnd' }),
  // 2026-11-27：Web Audio 无缝播放。渲染端 file:// 不能 fetch 本地 wav，
  // 由主进程按白名单只读 voice-dyn/*.wav，返回 ArrayBuffer 给 decodeAudioData。
  readVoiceWav: (rel) => ipcRenderer.invoke('voice:read-wav', rel),
  // 2026-12-03 添加音色：选本地权重 + 参考音（主进程按扩展名归类）
  pickVoiceFiles: () => ipcRenderer.invoke('voice:pick-files'),
  // 2026-12-03 12:27 两步向导：第二步按格式逐个选文件
  pickVoiceFile: (kind) => ipcRenderer.invoke('voice:pick-one', String(kind)),

  // F3（2026-11-26 最终定）：按下=直接停播清队列；松开不做事。onVoiceStop 已于 2026-12-04 清除（无消费方）。
  onVoiceStart: (cb) => {
    const fn = () => cb();
    ipcRenderer.on('hub:voice-start', fn);
    return () => ipcRenderer.removeListener('hub:voice-start', fn);
  },
  onTtsStop: (cb) => {
    const fn = () => cb();
    ipcRenderer.on('hub:tts-stop', fn);
    return () => ipcRenderer.removeListener('hub:tts-stop', fn);
  },

  // 便笺：中枢自有状态（控制消息，不走五类）
  memoOp: (op, args) => ipcRenderer.invoke('hub:memo', { op, ...(args ?? {}) }),
  onMemos: (cb) => {
    const fn = (_e, items) => cb(items);
    ipcRenderer.on('hub:memos', fn);
    return () => ipcRenderer.removeListener('hub:memos', fn);
  },

  // 菜单布局：用户自己摆的容器（存壳本地 userData）
  getMenuLayout: () => ipcRenderer.invoke('layout:get-menu'),
  saveMenuLayout: (containers) => ipcRenderer.invoke('layout:save-menu', { containers }),
  resetMenuLayout: () => ipcRenderer.invoke('layout:reset-menu'),

  // 语音转文字：把采到的 PCM 编成 WAV(base64) 送主进程本机转写，不进中枢动作状态机。
  transcribeAudio: (audio, ext) => ipcRenderer.invoke('asr:transcribe', { audio, ext }),

  // 唤醒词（2026-12-05）：配置只读；命中由渲染层 WakeWord 模块判定，不在这里常驻采音。
  getWakeConfig: () => ipcRenderer.invoke('wake:config'),

  // 中枢状态（连接态、快照、事件、菜单）
  getStatus: () => ipcRenderer.invoke('hub:status'),
  reportCardHeight: (h) => ipcRenderer.send('shell:card-height', h),
  pickIcon: () => ipcRenderer.invoke('appearance:pick'),
  mediaPanel: (op = 'toggle') => ipcRenderer.invoke('media:panel', { op }),
  // 2026-11-24：Live2D 角色悬浮窗开关（独立透明窗，不打扰径向盘）
  live2dToggle: () => ipcRenderer.send('live2d:toggle'),
  // 2026-11-28：游戏语音字幕悬浮窗开关（采 VoiceMeeter 队友声音 → 断句转文字）
  captionsToggle: () => ipcRenderer.send('caption:toggle'),
  // 2026-12-04：字幕窗可见态 → 信息卡「字幕」按钮高亮（跟代说同款激活态）
  captionState: () => ipcRenderer.invoke('caption:get-state'),
  onCaptionState: (cb) => {
    const fn = (_e, on) => cb(!!on);
    ipcRenderer.on('caption:state', fn);
    return () => ipcRenderer.removeListener('caption:state', fn);
  },
  // 2026-12-01：灵溪对话框悬浮窗开关（她说话时文字打字机式显示在气泡里）
  dialogueToggle: () => ipcRenderer.send('dialogue:toggle'),
  // toast 同步进气泡：flash(text, kind) 调用时转发给主进程
  toastBubble: (text, kind) => ipcRenderer.send('ui:toast-bubble', String(text ?? ''), String(kind ?? '')),
  // 设置面板开/关时控制气泡窗的示例预览（弹出真实窗 → 改设置所见即所得）
  dialoguePreviewStart: () => ipcRenderer.send('dialogue:preview-start'),
  dialoguePreviewStop: () => ipcRenderer.send('dialogue:preview-stop'),
  // 气泡窗开关状态：设置面板里的开关跟着高亮（信息卡入口已于 2026-12-02 撤掉）
  onDialogueState: (cb) => {
    const fn = (_e, on) => cb(!!on);
    ipcRenderer.on('dialogue:state', fn);
    return () => ipcRenderer.removeListener('dialogue:state', fn);
  },
  // 对话框外观设置：从主程序「其他」浮层下发 / 接收气泡窗上报的现状
  dialoguePrefsSet: (p) => ipcRenderer.send('dialogue:prefs-set', p || {}),
  dialoguePrefsGet: () => ipcRenderer.invoke('dialogue:get-prefs'),
  dialogueState: () => ipcRenderer.invoke('dialogue:get-state'),
  dialogueEnabled: () => ipcRenderer.invoke('dialogue:get-enabled'),
  onDialoguePrefs: (cb) => {
    const fn = (_e, p) => cb(p || {});
    ipcRenderer.on('dialogue:prefs-state', fn);
    return () => ipcRenderer.removeListener('dialogue:prefs-state', fn);
  },
  // 2026-11-29：队友模式 —— 改 VoiceMeeter 发送位 + 让字幕窗切采集设备
  vmRoute: (op, payload) => ipcRenderer.invoke('vm:route', op, payload),
  // 队友模式按需拉起 VoiceMeeter（优先专业版 Banana/Potato，平时外放不需要它）
  vmStart: () => ipcRenderer.invoke('vm:start'),
  // 队友模式状态同步：信息卡是持有者，主进程存镜像给快捷栏/面板；快捷栏点按钮转到这里执行
  teamState: (on) => ipcRenderer.send('team:state', !!on),
  // 2026-12-04：主进程把队友镜像广播成 team:mode，面板窗(app.js 的 onTeamMode)必须能收到，
  // 否则信息卡队友按钮跟快捷栏状态对不上。上轮只加了上报没加订阅，这里补齐。
  onTeamMode: (cb) => {
    const fn = (_e, on) => cb(!!on);
    ipcRenderer.on('team:mode', fn);
    return () => ipcRenderer.removeListener('team:mode', fn);
  },
  onTeamToggle: (cb) => {
    const fn = () => cb();
    ipcRenderer.on('team:toggle-request', fn);
    return () => ipcRenderer.removeListener('team:toggle-request', fn);
  },
  captionUseBus: (bus) => ipcRenderer.send('caption:use-bus', String(bus)),
  // 标准版没有 B2：队友模式期间 B1 被灵溪占用，字幕暂停转写（避免把她的话转成字幕）
  captionPause: (on) => ipcRenderer.send('caption:pause', !!on),
  // 2026-11-28：盘/圆标缩放统一走 scale:*（旧 dot:scale 只留主进程兼容，不再从这发）
  getScaleStateSync: () => ipcRenderer.sendSync('scale:get-sync'),
  getScaleState: () => ipcRenderer.invoke('scale:get'),
  setScaleValue: (target, value) => ipcRenderer.send('scale:set', { target: String(target), value: Number(value) }),
  setDotScale: (v) => ipcRenderer.send('scale:set', { target: 'dot', value: Number(v) }),
  // 皮肤：jade / brass / botanical
  getTheme: () => ipcRenderer.invoke('appearance:get-theme'),
  setTheme: (t) => ipcRenderer.invoke('appearance:set-theme', String(t)),
  onTheme: (cb) => {
    const fn = (_e, t) => cb(String(t));
    ipcRenderer.on('appearance:theme', fn);
    return () => ipcRenderer.removeListener('appearance:theme', fn);
  },
  // 全体面板字号（2026-12-03）：拖动中走 preview 只缩放不 resize，松手才 set 落盘。
  getPanelFont: () => ipcRenderer.invoke('appearance:get-panel-font'),
  previewPanelFont: (v) => ipcRenderer.invoke('appearance:preview-panel-font', Number(v)),
  setPanelFont: (v) => ipcRenderer.invoke('appearance:set-panel-font', Number(v)),
  onPanelFont: (cb) => {
    const fn = (_e, z) => cb(Number(z));
    ipcRenderer.on('appearance:panel-font', fn);
    return () => ipcRenderer.removeListener('appearance:panel-font', fn);
  },
  // 列表行高（2026-12-03）：选项浮层 / 语音输出 / 备忘列表的一行高度，24–56px 步进 2px。
  getRowHeight: () => ipcRenderer.invoke('appearance:get-row-height'),
  previewRowHeight: (v) => ipcRenderer.invoke('appearance:preview-row-height', Number(v)),
  setRowHeight: (v) => ipcRenderer.invoke('appearance:set-row-height', Number(v)),
  onRowHeight: (cb) => {
    const fn = (_e, h) => cb(Number(h));
    ipcRenderer.on('appearance:row-height', fn);
    return () => ipcRenderer.removeListener('appearance:row-height', fn);
  },
  // 2026-12-03：面板右上角置顶按钮，按当前窗 kind 切换 alwaysOnTop（主进程按 sender 判 kind）。
  getPanelTop: () => ipcRenderer.invoke('panel:get-top'),
  setPanelTop: (on) => ipcRenderer.invoke('panel:set-top', !!on),
  saveChatImage: (bytes, ext) => ipcRenderer.invoke('chat:save-image', { bytes, ext }),
  pickChatImage: () => ipcRenderer.invoke('chat:pick-image'),
  readChatImage: (p) => ipcRenderer.invoke('chat:read-image', p),
  saveChatFile: (bytes, name) => ipcRenderer.invoke('chat:save-file', { bytes, name }),
  pickChatFile: () => ipcRenderer.invoke('chat:pick-file'),
  openChatFile: (p) => ipcRenderer.invoke('chat:open-file', p),
  // X17：圈选（全屏画框）+ 划词（Ctrl+Alt+S 读当前选中）
  startLasso: () => ipcRenderer.invoke('lasso:start'),
  onLassoDone: (cb) => {
    const fn = (_e, d) => cb(d);
    ipcRenderer.on('lasso:done', fn);
    return () => ipcRenderer.removeListener('lasso:done', fn);
  },
  onSelectionTranslate: (cb) => {
    const fn = (_e, d) => cb(d);
    ipcRenderer.on('selection:translate', fn);
    return () => ipcRenderer.removeListener('selection:translate', fn);
  },
  onSelectionDone: (cb) => {
    const fn = (_e, d) => cb(d);
    ipcRenderer.on('selection:done', fn);
    return () => ipcRenderer.removeListener('selection:done', fn);
  },
  // 2026-12-02：图标下蓝泡泡 = 划词工具条启用态
  selToolToggle: () => ipcRenderer.send('seltool:toggle'),
  selToolState: () => ipcRenderer.invoke('seltool:get-state'),
  onSelToolState: (cb) => {
    const fn = (_e, on) => cb(!!on);
    ipcRenderer.on('seltool:state', fn);
    return () => ipcRenderer.removeListener('seltool:state', fn);
  },
  onNoAck: (cb) => {
    const fn = () => cb();
    ipcRenderer.on('hub:no-ack', fn);
    return () => ipcRenderer.removeListener('hub:no-ack', fn);
  },
  onDotImage: (cb) => {
    const fn = (_e, url) => cb(url);
    ipcRenderer.on('dot-image', fn);
    return () => ipcRenderer.removeListener('dot-image', fn);
  },
  memoryList: () => ipcRenderer.invoke('hub:control', { t: 'memory:list' }),
  onMemory: (cb) => {
    const fn = (_e, items) => cb(items);
    ipcRenderer.on('hub:memory', fn);
    return () => ipcRenderer.removeListener('hub:memory', fn);
  },
  // 账本（V2 #5）：目标 / 观察授权 / 待确认推断 / 浏览器只读态，一次读全
  ledgerRead: () => ipcRenderer.invoke('hub:control', { t: 'ledger:read' }),
  onLedger: (cb) => {
    const fn = (_e, view) => cb(view);
    ipcRenderer.on('hub:ledger', fn);
    return () => ipcRenderer.removeListener('hub:ledger', fn);
  },
  // 看历史：按需从中枢拉最近的对话（落盘 chat.jsonl，重启后还在）
  chatHistory: (opts) => ipcRenderer.invoke('hub:control', { t: 'fetchChatHistory', ...(opts ?? {}) }),
  onChatHistory: (cb) => {
    const fn = (_e, entries) => cb(entries);
    ipcRenderer.on('hub:chat-history', fn);
    return () => ipcRenderer.removeListener('hub:chat-history', fn);
  },
  autostartGet: () => ipcRenderer.invoke('autostart:get'),
  autostartSet: (on) => ipcRenderer.invoke('autostart:set', on),
  onStatus: (cb) => {
    const fn = (_e, s) => cb(s);
    ipcRenderer.on('hub:status', fn);
    return () => ipcRenderer.removeListener('hub:status', fn);
  },
  onSnapshot: (cb) => {
    const fn = (_e, s) => cb(s);
    ipcRenderer.on('hub:snapshot', fn);
    return () => ipcRenderer.removeListener('hub:snapshot', fn);
  },
  onEvent: (cb) => {
    const fn = (_e, e) => cb(e);
    ipcRenderer.on('hub:event', fn);
    return () => ipcRenderer.removeListener('hub:event', fn);
  },
  onMenu: (cb) => {
    const fn = (_e, m, meta, items) => cb(m, meta, items);
    ipcRenderer.on('hub:menu', fn);
    return () => ipcRenderer.removeListener('hub:menu', fn);
  },
  // 独立面板窗（卡片/聊天/记忆）
  onLayoutChanged: (cb) => {
    const fn = () => cb();
    ipcRenderer.on('menu:layout-changed', fn);
    return () => ipcRenderer.removeListener('menu:layout-changed', fn);
  },
  panelOpen: (kind) => ipcRenderer.send('panel:open', String(kind)),
  filterReload: () => ipcRenderer.invoke('hub:control', { t: 'filter:reload' }),
  openLog: () => ipcRenderer.invoke('log:open'),
  openSessionLog: () => ipcRenderer.invoke('log:open-session'),
  restartHub: () => ipcRenderer.send('hub:restart'),
  // 2026-12-03：其他面板里的本地游戏辅助脚本开关（摇曳窗口 / 按键连发）。
  gameScriptList: () => ipcRenderer.invoke('gameScript:list'),
  gameScriptStart: (id) => ipcRenderer.invoke('gameScript:start', String(id)),
  gameScriptStop: (id) => ipcRenderer.invoke('gameScript:stop', String(id)),
  panelToggle: (kind) => ipcRenderer.send('panel:toggle', String(kind)),
  panelReset: () => ipcRenderer.send('panel:reset'),
  // 2026-12-02：图标下对话栏缩略 = 快捷对话栏显隐（旧 quickInput/quickToggle 已无消费方，2026-12-04 清除）
  quickBarToggle: () => ipcRenderer.send('quick:toggle'),
  quickBarState: () => ipcRenderer.invoke('quick:get-state'),
  onQuickBarState: (cb) => {
    const fn = (_e, on) => cb(!!on);
    ipcRenderer.on('quick:state', fn);
    return () => ipcRenderer.removeListener('quick:state', fn);
  },
  // 代说状态同步给主进程（快捷栏要用同一份）；主进程广播时两个面板一起跟随
  setSpeakMode: (on) => ipcRenderer.send('speak:mode', !!on),
  onSpeakMode: (cb) => {
    const fn = (_e, on) => cb(!!on);
    ipcRenderer.on('speak:mode', fn);
    return () => ipcRenderer.removeListener('speak:mode', fn);
  },
  // 已发历史：↑↓ 翻。主进程收集，渲染层按需拉
  getSentHistory: () => ipcRenderer.invoke('sent:history'),
  // 主进程记下一句后广播：输入栏刷新数据源（不打断正在翻的下标）
  onSentChanged: (cb) => {
    const fn = () => cb();
    ipcRenderer.on('sent:changed', fn);
    return () => ipcRenderer.removeListener('sent:changed', fn);
  },
  // 2026-12-04：历史对应的语音索引（与 getSentHistory 下标一一对应）
  getSentVoices: () => ipcRenderer.invoke('sent:voices'),
  // ↑↓ 翻到某条 → 主进程把那条当时响过的 wav 送回来重播
  replayVoice: (histIdx) => ipcRenderer.send('voice:replay', Number(histIdx)),
  onVoiceReplay: (cb) => {
    const fn = (_e, d) => cb(d ?? {});
    ipcRenderer.on('voice:replay', fn);
    return () => ipcRenderer.removeListener('voice:replay', fn);
  },
  onChatMe: (cb) => {
    const fn = (_e, d) => cb(d);
    ipcRenderer.on('chat:me', fn);
    return () => ipcRenderer.removeListener('chat:me', fn);
  },
  // 2026-12-04：onQuickClosed 已无消费方（悬停重开机制早撤），删除。
  onQuickSent: (cb) => {
    const fn = (_e, d) => cb(d);
    ipcRenderer.on('quick:sent', fn);
    return () => ipcRenderer.removeListener('quick:sent', fn);
  },
  panelClose: (kind) => ipcRenderer.send('panel:close', String(kind)),
  // 独立面板窗右键「返回上一步」：收当前面板 → 回信息卡「其他」
  panelBack: () => ipcRenderer.send('panel:back'),
  // 2026-11-25：对话面板划词菜单（复制/粘贴/搜索）
  clipboardRead: () => ipcRenderer.invoke('clipboard:read'),
  searchWeb: (text) => ipcRenderer.send('web:search', String(text)),
  resizePanel: (dir, dx, dy) => ipcRenderer.send('panel:resize-by', { dir, dx, dy }),
  resizePanelEnd: () => ipcRenderer.send('panel:resize-end'),
  panelResize: (h) => ipcRenderer.send('panel:resize', Number(h)),
  onPanelMode: (cb) => {
    const fn = (_e, mode) => cb(String(mode));
    ipcRenderer.on('panel:mode', fn);
    return () => ipcRenderer.removeListener('panel:mode', fn);
  },
  // 兼容/自检通道：开信息卡并展开「其他」。日常右键只开卡（openCard），不走这里；
  // 卡片窗是独立 window，外部触发时得经主进程把这条信号转过去。
  panelOpenOther: () => ipcRenderer.send('panel:open-other'),
  // 2026-12-04：星图「架构图」页的「架构诊断」按钮 —— 70M 报告用系统浏览器另开。
  // 主进程只认白名单文件名，这里不传任何路径/URL。
  checkArchDiagnosis: () => ipcRenderer.invoke('arch:check-diagnosis'),
  openArchDiagnosis: () => ipcRenderer.invoke('arch:open-diagnosis'),
  onShowOther: (cb) => {
    const fn = () => cb();
    ipcRenderer.on('card:show-other', fn);
    return () => ipcRenderer.removeListener('card:show-other', fn);
  },
  // 2026-11-25：中枢发起的待确认动作（预测提议落地）。卡片窗打开得比这条请求晚，
  // 主进程会在面板加载完后补推一次，确认条才亮得起来。
  onConfirmAsk: (cb) => {
    const fn = (_e, d) => cb(d);
    ipcRenderer.on('hub:confirm-ask', fn);
    return () => ipcRenderer.removeListener('hub:confirm-ask', fn);
  },
  // 主进程每 100ms 喂一次光标位置（穿透不靠 mousemove 兜底）
  onCursorPoint: (cb) => {
    const fn = (_e, p) => cb(p);
    ipcRenderer.on('hit:cursor', fn);
    return () => ipcRenderer.removeListener('hit:cursor', fn);
  },
  // 自检用（只在 DESK_SHOT 环境下由主进程发）
  onDebug: (cb) => {
    const fn = (_e, m) => cb(m);
    ipcRenderer.on('debug', fn);
    return () => ipcRenderer.removeListener('debug', fn);
  },
});


