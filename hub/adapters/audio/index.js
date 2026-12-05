// SMTC / 音量适配器 —— 架构 §4（PS/C# 子进程桥）/ §13.8
//
// 为什么是子进程：SMTC 是 WinRT，per-app 音量是 Core Audio COM。Node 侧没有成熟绑定，
// 所以交给 `tools/media.ps1`（里面调 DeskAudio.cs）。**适配器只读 JSON 行、发五类事件。**
//
// 契约：
//   - 会话 id = 归一化的应用名（msedge / spotify…），跨重启稳定（§2.6 硬约束 6）；
//   - 一个应用一条会话（V1 一应用一窗，§13.8）；
//   - 会话消失 → 发 `session{gone:true}`，壳据此把它从气泡里删掉；
//   - 音量走 `action{audio.setVolume, payload:{app, percent}}`。

const DEFAULT_SCRIPT = 'tools\\media.ps1';

import { spawn } from 'node:child_process';

function normalizeApp(app) {
  if (!app) return '';
  return String(app)
    .toLowerCase()
    .replace(/^microsoft\./, '')
    .replace(/\.exe$/, '')
    .replace(/[^a-z0-9._-]/g, '');
}

const VIDEO_APPS = /anich|potplayer|vlc|mpv|mpc|kmplayer|bilibili|哔哩|iqiyi|爱奇艺|youku|优酷|netflix|qqvideo|腾讯视频|腾讯会议|zoom/i;
const VIDEO_TITLE = /第\s*\d+\s*[集期话]|电视剧|动漫|动画|纪录片|电影|预告|花絮|直播|网课|课程/i;

// 媒体会话判「视频 / 音乐」：SMTC 的 PlaybackType 优先，再按已知视频端/剧集标题兜底。
// 实测 anich.exe 放动画时自报 Music，所以不能只信 PlaybackType。
export function classifyMediaKind({ app = '', title = '', kind = '' } = {}) {
  if (kind === 'video') return 'video';
  if (kind === 'image') return 'music';
  const hay = `${app} ${title}`;
  return VIDEO_APPS.test(hay) || VIDEO_TITLE.test(String(title)) ? 'video' : 'music';
}

// 假的桥：测试用（不 spawn 进程，也能验「事件怎么发」）
function fakeBridge(ctx, intervalMs) {
  let n = 0;
  const timer = setInterval(() => {
    n += 1;
    const playing = n % 3 !== 0;
    ctx.emit({
      type: 'session',
      payload: {
        id: 'fakeplayer',
        kind: 'music',
        title: playing ? '假会话正在放' : '假会话暂停了',
        app: 'fakeplayer',
        playing,
        prog: 30 + (n % 40),
        vol: 55,
      },
    });
  }, intervalMs);
  return { stop: () => clearInterval(timer) };
}

export default {
  apiVersion: 1,
  id: 'audio',
  configSchema: {
    type: 'object',
    properties: {
      scriptPath: { type: 'string', default: DEFAULT_SCRIPT },
      intervalMs: { type: 'integer', minimum: 500, default: 1500 },
      actionTimeoutMs: { type: 'integer', minimum: 1000, default: 8000 },
      bridge: { type: 'string', enum: ['powershell', 'fake'], default: 'powershell' },
    },
    additionalProperties: false,
  },

  actions: [
    {
      id: 'audio.setVolume',
      label: '调这个应用的音量',
      danger: false,
      payloadSchema: {
        type: 'object',
        properties: {
          app: { type: 'string', minLength: 1 },
          percent: { type: 'integer', minimum: 0, maximum: 100 },
        },
        required: ['app', 'percent'],
        additionalProperties: false,
      },
    },
    {
      id: 'audio.setMasterVolume',
      label: '调系统音量',
      danger: false,
      payloadSchema: {
        type: 'object',
        properties: { percent: { type: 'integer', minimum: 0, maximum: 100 } },
        required: ['percent'],
        additionalProperties: false,
      },
    },
    {
      id: 'audio.seek',
      label: '跳到指定进度',
      danger: false,
      payloadSchema: {
        type: 'object',
        properties: {
          app: { type: 'string' },
          positionMs: { type: 'integer', minimum: 0 },
        },
        required: ['positionMs'],
        additionalProperties: false,
      },
    },
    {
      id: 'audio.playPause',
      label: '播放 / 暂停',
      danger: false,
      payloadSchema: {
        type: 'object',
        properties: { app: { type: 'string' } },
        additionalProperties: false,
      },
    },
    {
      id: 'audio.next',
      label: '下一首',
      danger: false,
      payloadSchema: { type: 'object', additionalProperties: false },
    },
    {
      id: 'audio.prev',
      label: '上一首',
      danger: false,
      payloadSchema: { type: 'object', additionalProperties: false },
    },
  ],

  menu: [
    { petal: 'voice', id: 'audio.playPause', label: '播放/暂停', icon: 'music', kind: 'A', actionId: 'audio.playPause', order: 40 },
    { petal: 'voice', id: 'audio.next', label: '下一首', icon: 'refresh', kind: 'A', actionId: 'audio.next', order: 50 },
    { petal: 'voice', id: 'audio.prev', label: '上一首', icon: 'refresh', kind: 'A', actionId: 'audio.prev', order: 55 },
  ],

  _ctx: null,
  _bridge: null,
  _seen: new Set(),
  _child: null,

  async start(ctx) {
    this._ctx = ctx;
    this._seen = new Set();
    if (ctx.config.bridge === 'fake') {
      this._bridge = fakeBridge(ctx, ctx.config.intervalMs);
      ctx.log('info', '音视频适配器：用假桥（测试）');
      return;
    }
    this._spawnWatch();
    ctx.log('info', '音视频适配器已启动（PS/C# 桥）');
  },

  async stop() {
    this._bridge?.stop?.();
    this._bridge = null;
    try { this._child?.kill(); } catch { /* 已退 */ }
    this._child = null;
    this._ctx = null;
  },

  async onAction(action, ctx) {
    const cfg = ctx.config;
    const cmd = {
      'audio.setVolume': 'setVolume',
      'audio.setMasterVolume': 'setSysVolume',
      'audio.seek': 'seek',
      'audio.playPause': 'playPause',
      'audio.next': 'next',
      'audio.prev': 'prev',
    }[action.id];
    if (!cmd) throw new Error(`不认识的动作 ${action.id}`);

    if (cfg.bridge === 'fake') {
      ctx.emit({ type: 'notice', payload: { title: '音量', text: `（假桥）${action.id}`, level: 'info' } });
      return;
    }

    const args = ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', this._scriptPath()];
    if (cmd === 'seek') {
      args.push('-Command', 'seek', '-PositionMs', String(action.payload.positionMs));
      if (action.payload?.app) args.push('-App', String(action.payload.app));
    } else if (cmd === 'setSysVolume') {
      args.push('-Command', 'setSysVolume', '-Percent', String(action.payload.percent));
    } else if (cmd === 'setVolume') {
      args.push('-Command', 'setVolume', '-App', String(action.payload.app), '-Percent', String(action.payload.percent));
    } else {
      args.push('-Command', cmd);
      if (action.payload?.app) args.push('-App', String(action.payload.app));
    }

    const out = await this._run(args, cfg.actionTimeoutMs);
    let parsed = null;
    try { parsed = JSON.parse(out.trim().split('\n').pop()); } catch { /* 没输出 */ }
    if (parsed && parsed.ok === false) throw new Error(parsed.error ?? '桥报错');
  },

  _scriptPath() {
    return this._ctx.config.scriptPath;
  },

  // 长驻：-Watch 每 N ms 打一行 JSON
  _spawnWatch() {
    const ctx = this._ctx;
    const args = [
      '-NoProfile', '-ExecutionPolicy', 'Bypass',
      '-File', this._scriptPath(),
      '-Watch', '-IntervalMs', String(ctx.config.intervalMs),
    ];
    const child = spawn('powershell.exe', args, { windowsHide: true });
    this._child = child;

    let buf = '';
    child.stdout.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      let idx;
      while ((idx = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line) continue;
        try { this._ingest(JSON.parse(line)); } catch { /* 跳过坏行 */ }
      }
    });
    child.stderr.on('data', (chunk) => {
      ctx.log('warn', `媒体桥 stderr：${chunk.toString().trim().slice(0, 200)}`);
    });
    child.on('exit', (code) => {
      if (!this._ctx) return;
      ctx.log('warn', `媒体桥退出 code=${code}`);
    });
  },

  _run(args, timeoutMs) {
    return new Promise((resolve, reject) => {
      const child = spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', ...args], { windowsHide: true });
      let out = '';
      const timer = setTimeout(() => { try { child.kill(); } catch {} reject(new Error('桥超时')); }, timeoutMs);
      child.stdout.on('data', (c) => { out += c.toString('utf8'); });
      child.stderr.on('data', (c) => { out += c.toString('utf8'); });
      child.on('error', (err) => { clearTimeout(timer); reject(err); });
      child.on('exit', () => { clearTimeout(timer); resolve(out); });
    });
  },

  // 一份快照 → 若干 session 事件；消失的发 gone
  _ingest(snap) {
    const ctx = this._ctx;
    if (!ctx || !snap) return;
    const list = Array.isArray(snap.sessions) ? snap.sessions : [];
    const now = new Set();

    for (const s of list) {
      const id = normalizeApp(s.app || s.id);
      if (!id) continue;
      now.add(id);
      // 类型：SMTC 的 PlaybackType 优先；有些视频播放器会自报 Music（实测 anich.exe 放动画报 music），
      // 所以 classifyMediaKind 再按「知道的视频端 + 集数/剧集标题」兜底。
      const kind = classifyMediaKind({ app: s.app, title: s.title, kind: s.kind });
      ctx.emit({
        type: 'session',
        payload: {
          id,
          kind,
          title: s.title || s.app || id,
          app: s.app || id,
          playing: !!s.playing,
          prog: s.durationMs ? Math.min(100, Math.round((s.positionMs / s.durationMs) * 100)) : 0,
          durationMs: typeof s.durationMs === 'number' ? s.durationMs : 0,
          positionMs: typeof s.positionMs === 'number' ? s.positionMs : 0,
          vol: typeof s.vol === 'number' ? s.vol : undefined,
          systemVol: typeof snap.systemVol === 'number' ? snap.systemVol : undefined,
        },
      });
      // 顺带把「在放什么」也做成 metric，方便信息卡/大脑读
      ctx.emit({
        type: 'metric',
        payload: {
          id: 'media.now',
          label: '正在放',
          value: s.title || s.app || '—',
          level: s.playing ? 'ok' : 'off',
        },
      });
    }

    for (const id of this._seen) {
      if (!now.has(id)) {
        ctx.emit({
          type: 'session',
          payload: { id, kind: 'music', title: '（已停止）', app: id, playing: false, prog: 0, gone: true },
        });
      }
    }
    this._seen = now;
  },
};
