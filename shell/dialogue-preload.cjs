// 灵溪对话框悬浮窗 preload —— 渲染层只拿具名函数，不直接碰 ipcRenderer。
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('dialogue', {
  // 灵溪说话：主进程转发 notice{voice:true} 的完整文字 + 话轮 id + 时长
  onTtsText: (cb) => {
    const fn = (_e, payload) => cb(payload || {});
    ipcRenderer.on('dialogue:tts-text', fn);
    return () => ipcRenderer.removeListener('dialogue:tts-text', fn);
  },
  // tts.stop：她被提前打断（打字机收尾，但保留已显示的文字）
  onTtsStop: (cb) => {
    const fn = () => cb();
    ipcRenderer.on('dialogue:tts-stop', fn);
    return () => ipcRenderer.removeListener('dialogue:tts-stop', fn);
  },
  // 让窗口贴合气泡尺寸（渲染层量出气泡实际大小）
  resize: (w, h) => ipcRenderer.send('dialogue:resize', { w, h }),
  // 样式/颜色/字号：渲染层上报当前值；主程序「其他」浮层下发新值
  prefs: (p) => ipcRenderer.send('dialogue:prefs-report', p || {}),
  onPrefs: (cb) => {
    const fn = (_e, p) => cb(p || {});
    ipcRenderer.on('dialogue:prefs', fn);
    return () => ipcRenderer.removeListener('dialogue:prefs', fn);
  },
  // 当前皮肤：换肤时气泡颜色跟着主程序主题走
  getTheme: () => ipcRenderer.invoke('appearance:get-theme'),
  onTheme: (cb) => {
    const fn = (_e, t) => cb(String(t || 'cyber'));
    ipcRenderer.on('dialogue:theme', fn);
    return () => ipcRenderer.removeListener('dialogue:theme', fn);
  },
  // 设置面板打开时的实时预览：true=显示示例气泡，false=收起示例
  onPreview: (cb) => {
    const fn = (_e, on) => cb(!!on);
    ipcRenderer.on('dialogue:preview', fn);
    return () => ipcRenderer.removeListener('dialogue:preview', fn);
  },
  // 最后一条气泡淡出后请求窗口隐藏（消息驱动：没消息不透明常驻）
  autoHide: () => ipcRenderer.send('dialogue:auto-hide'),
  // 收起窗口
  close: () => ipcRenderer.send('dialogue:close'),
});
