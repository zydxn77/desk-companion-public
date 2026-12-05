// 悬浮工具条的 preload：只暴露 act / close
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('selToolApi', {
  act: (kind) => ipcRenderer.send('seltool:act', { kind }),
  close: () => ipcRenderer.send('seltool:close'),
  onTheme: (cb) => {
    const fn = (_e, theme) => cb?.(theme);
    ipcRenderer.on('float:theme', fn);
    return () => ipcRenderer.removeListener('float:theme', fn);
  },
});
