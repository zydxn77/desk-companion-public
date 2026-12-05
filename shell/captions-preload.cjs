// 游戏语音字幕窗 preload —— 渲染层只拿具名函数，不直接碰 ipcRenderer。
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('captions', {
  // 2026-12-05：换肤时主进程推主题过来；开窗时也会补推一次。只换色，不碰采集/沉浸态。
  onTheme: (cb) => {
    const fn = (_e, t) => cb(String(t || 'cyber'));
    ipcRenderer.on('caption:theme', fn);
    return () => ipcRenderer.removeListener('caption:theme', fn);
  },
  // 队友模式：主进程让字幕窗切采集总线（B1 ↔ B2）
  onUseBus: (cb) => {
    const fn = (_e, bus) => cb(String(bus ?? ''));
    ipcRenderer.on('caption:use-bus', fn);
    return () => ipcRenderer.removeListener('caption:use-bus', fn);
  },
  // 她开始/结束说话：主进程广播，字幕窗据此屏蔽（把她的声音转进字幕）
  onSpeak: (cb) => {
    const fn = (_e, on) => cb(!!on);
    ipcRenderer.on('caption:speak', fn);
    return () => ipcRenderer.removeListener('caption:speak', fn);
  },
  // 队友模式：标准版 B1 被灵溪占用，主进程让字幕整段暂停/恢复（不是只屏蔽她说话那几秒）
  onPause: (cb) => {
    const fn = (_e, on) => cb(!!on);
    ipcRenderer.on('caption:pause', fn);
    return () => ipcRenderer.removeListener('caption:pause', fn);
  },
  // 常驻转写引擎加载完成（首次约 20s）：状态栏给用户一个可见回执
  onAsrReady: (cb) => {
    const fn = () => cb(true);
    ipcRenderer.on('caption:asr-ready', fn);
    return () => ipcRenderer.removeListener('caption:asr-ready', fn);
  },
  // 窗口拖动 / 关闭
  dragMove: (dx, dy) => ipcRenderer.send('caption:drag-move', { dx, dy }),
  close: () => ipcRenderer.send('caption:close'),
  ready: () => ipcRenderer.send('caption:ready'),
  // 本机转写：复用主进程 asr:transcribe（同一台 faster-whisper，不进中枢动作状态机）
  transcribeAudio: (audio, ext) => ipcRenderer.invoke('asr:transcribe', { audio, ext }),
  // 真流式：sherpa-onnx 常驻，逐帧喂、partial 即时回；断了就回退上面的整句转写。
  // feed/reset/commit 全走 send，保证三条命令在同一渲染进程里按发送顺序到达。
  asrStreamStart: () => ipcRenderer.invoke('asr:stream-start'),
  asrStreamFeed: (audio) => { ipcRenderer.send('asr:stream-feed', String(audio ?? '')); return true; },
  asrStreamReset: () => { ipcRenderer.send('asr:stream-reset'); return true; },
  asrStreamCommit: (id) => new Promise((resolve) => {
    const want = String(id ?? '');
    const done = (r) => {
      clearTimeout(timer);
      ipcRenderer.removeListener('asr:final', fn);
      resolve(r ?? { ok: false, reason: '没有定稿回执' });
    };
    const fn = (_e, r) => { if (String(r?.id ?? '') === want) done(r); };
    const timer = setTimeout(() => done({ ok: false, reason: '定稿回执超时' }), 20000);
    ipcRenderer.on('asr:final', fn);
    ipcRenderer.send('asr:stream-commit', want);
  }),
  onAsrPartial: (cb) => {
    const fn = (_e, payload) => cb(String(payload?.text ?? ''));
    ipcRenderer.on('asr:partial', fn);
    return () => ipcRenderer.removeListener('asr:partial', fn);
  },
  // 系统声音 Loopback（冒险岛走默认扬声器、不进 VM 时的采集源）
  loopbackStart: () => ipcRenderer.invoke('caption:loopback-start'),
  loopbackStop: () => ipcRenderer.send('caption:loopback-stop'),
  onLoopbackPCM: (cb) => {
    const fn = (_e, audio) => cb(String(audio ?? ''));
    ipcRenderer.on('caption:loopback-pcm', fn);
    return () => ipcRenderer.removeListener('caption:loopback-pcm', fn);
  },
  onLoopbackStatus: (cb) => {
    const fn = (_e, s) => cb(s || {});
    ipcRenderer.on('caption:loopback-status', fn);
    return () => ipcRenderer.removeListener('caption:loopback-status', fn);
  },
});
