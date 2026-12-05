// Live2D 悬浮窗 preload —— 渲染层只拿到具名函数，不直接碰 ipcRenderer
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('live2d', {
  // 口型：主进程在她开始说话 / 停播时广播
  onSpeak: (cb) => {
    const fn = (_e, on) => cb(!!on);
    ipcRenderer.on('live2d:speak', fn);
    return () => ipcRenderer.removeListener('live2d:speak', fn);
  },
  // 情绪：中枢 affect 状态（happy / sad / calm）
  onMood: (cb) => {
    const fn = (_e, mood) => cb(String(mood ?? ''));
    ipcRenderer.on('live2d:mood', fn);
    return () => ipcRenderer.removeListener('live2d:mood', fn);
  },
  // 窗口拖动：屏幕坐标增量
  dragMove: (dx, dy) => ipcRenderer.send('live2d:drag-move', { dx, dy }),
  // 缩放/复位/显隐由主进程菜单控制，这里只读
  onReset: (cb) => {
    const fn = () => cb();
    ipcRenderer.on('live2d:reset', fn);
    return () => ipcRenderer.removeListener('live2d:reset', fn);
  },
  close: () => ipcRenderer.send('live2d:close'),
  ready: () => ipcRenderer.send('live2d:ready'),
});
