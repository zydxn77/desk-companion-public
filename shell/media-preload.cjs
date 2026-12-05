const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('mediaApi', {
  onUpdate: (cb) => ipcRenderer.on('media:update', (_e, list) => cb(list)),
  onTheme: (cb) => ipcRenderer.on('media:theme', (_e, t) => cb(t)),
  resize: (dir, dx, dy) => ipcRenderer.send('media:resize-by', { dir, dx, dy }),
  ready: () => ipcRenderer.send('media:ready'),
  close: () => ipcRenderer.send('media:close'),
  act: (id, payload) => ipcRenderer.send('media:act', { id, payload }),
  // 内容变高/变矮时告诉主进程调窗口高度（自适应，不用手拖）
  fit: (h) => ipcRenderer.send('media:fit', Number(h)),
});
