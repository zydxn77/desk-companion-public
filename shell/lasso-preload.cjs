// 圈选窗口的 preload（只暴露 send/cancel 两件事）
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('lassoApi', {
  send: (rect, mode) => ipcRenderer.send('lasso:send', rect, mode),
  cancel: () => ipcRenderer.send('lasso:cancel'),
  onTheme: (cb) => {
    const fn = (_e, theme) => cb?.(theme);
    ipcRenderer.on('float:theme', fn);
    return () => ipcRenderer.removeListener('float:theme', fn);
  },
});
