// 裁剪窗的 preload —— 只给三个动作：取图、保存、取消
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('cropApi', {
  getImage: () => ipcRenderer.invoke('appearance:crop-image'),
  save: (payload) => ipcRenderer.invoke('appearance:crop-save', payload),
  cancel: () => ipcRenderer.send('appearance:crop-cancel'),
});
