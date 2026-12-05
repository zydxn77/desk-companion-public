const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('selTransApi', {
  close: () => ipcRenderer.send('seltrans:close'),
  onTheme: (cb) => {
    const fn = (_e, theme) => cb?.(theme);
    ipcRenderer.on('float:theme', fn);
    return () => ipcRenderer.removeListener('float:theme', fn);
  },
});
