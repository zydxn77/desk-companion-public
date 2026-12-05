// 快捷发送栏的桥：只有「发一句 / 收起」两个动作，别的一概不给
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('quickApi', {
  send: (text, mode) => ipcRenderer.send('quick:send', String(text ?? ''), !!mode),
  close: () => ipcRenderer.send('quick:close'),
  // 拖动整条快捷栏：拖动把手发累积位移，主进程挪窗并记住位置
  dragMove: (dx, dy) => ipcRenderer.send('quick:drag-move', { dx, dy }),
  resetPos: () => ipcRenderer.send('quick:reset-pos'),
  // 代说状态切换（主进程持有，跟信息卡开关同一份）
  setSpeakMode: (on) => ipcRenderer.send('speak:mode', !!on),
  onSpeakMode: (cb) => {
    const fn = (_e, on) => cb(!!on);
    ipcRenderer.on('speak:mode', fn);
    return () => ipcRenderer.removeListener('speak:mode', fn);
  },
  // 队友模式：切换请求只转发给信息卡执行；状态由主进程镜像广播回来
  toggleTeam: () => ipcRenderer.send('team:toggle'),
  onTeamMode: (cb) => {
    const fn = (_e, on) => cb(!!on);
    ipcRenderer.on('team:mode', fn);
    return () => ipcRenderer.removeListener('team:mode', fn);
  },
  onShow: (cb) => { ipcRenderer.on('quick:shown', (_e, d) => cb(d ?? {})); },
  // 代说/队友常开时不重开窗口，只推增量历史，让 ↑↓ 立刻翻到刚说的那句
  onHistory: (cb) => {
    const fn = (_e, d) => cb(d ?? {});
    ipcRenderer.on('quick:history', fn);
    return () => ipcRenderer.removeListener('quick:history', fn);
  },
  // 2026-12-04：↑↓ 翻历史时重播那条当时响过的语音（由主窗播放）
  replayVoice: (histIdx) => ipcRenderer.send('voice:replay', Number(histIdx)),
  // 2026-11-25：快捷栏也跟随全应用主题（窗口复用，打开时拉一次、换肤时推一次）
  getTheme: () => ipcRenderer.invoke('appearance:get-theme'),
  onTheme: (cb) => {
    const fn = (_e, t) => cb(String(t));
    ipcRenderer.on('quick:theme', fn);
    return () => ipcRenderer.removeListener('quick:theme', fn);
  },
});
