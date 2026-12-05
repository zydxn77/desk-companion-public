// 工作台适配器（大肥鱼）—— 架构 §3.3 / §13.4 / §2.6
//
// 它只做四件事：
//   1. 找它：读 server.json（{port, token, pid}），1s 一次 stat；文件不在就降频，别空转。
//   2. 判活：文件在 + pid 活 = present（没验证过）；GET /api/status 成功 = online。
//      **HTTP 只在按需时打** —— 工作台 180s 空闲会自杀，定时轮询会把它养成常驻。
//   3. 读状态：10 项 items + 5 项 stats + game{} → 映射成 metric（七格用 canonical id）。
//   4. 发动作：动作前先 GET 一次确认它还活着，再 POST /api/action/<名字>。白名单转发。
//
// 铁律：**永远不删 server.json**（那是工作台的文件，还会跟它的「启动重写/退出删除」抢竞态）。

const DEFAULT_BASE = 'I:\\dafeiyu\\logs\\workbench';

import http from 'node:http';
import fsSync from 'node:fs';
import { runProbe, summarize } from './probe.js';

// 配置默认值自己兜着：注册表不一定替我们填 schema default（2026-11-10 实测：
// 只传 baseDir 时 timeoutMs 是 undefined，AbortSignal.timeout(undefined) 直接抛，
// 表现成「文件看见了、状态一直 present、数据一个都不出」）。
const DEFAULTS = { pollMs: 1000, idlePollMs: 5000, timeoutMs: 8000 };  // /api/status 实测 ~2s（它要挨个探进程），1.5s 会假超时

// 工作台 6 种 level → 总线 4 种（§13.4 / 交接 §8.1）
const LEVEL_MAP = { ok: 'ok', warn: 'warn', bad: 'bad', off: 'off', busy: 'warn', unk: 'off' };

// 七格用 canonical id（壳里写死的那七个），其余状态用 wb.* 名字，免得打架
const CELL_FOR_ITEM = {
  // 工作台的「大脑」是 AstrBot；桌宠自己的大脑是 brain 适配器，别互相盖
  brain: 'wb.brain',
  qq: 'qq',
  deepseek: 'wb.balance',   // 工作台查的是 QQ 机器人那把 key，别和桌宠的余额抢同一格
  memory: 'memory',
  voice: 'voice',
  vs: 'vs',
  vision: 'vision',
  autostart: 'autostart',
  memes: 'memes',
  pet: 'pet',
};

const STAT_CELL = { replies: 'replies', tokens: 'wb.tokens', msgs: 'msgs', memories: 'memories', memes: 'memes' };

// 动作白名单：名字 → { label, danger, petal }
const ACTIONS_MAP = {
  game_on: { label: '打游戏模式（让出显存）', danger: true, petal: 'game' },
  game_off: { label: '打完了，恢复', danger: false, petal: 'game' },
  start_astrbot: { label: '打开大脑', danger: false, petal: 'fix' },
  restart_astrbot: { label: '重启大脑', danger: true, petal: 'fix' },
  relogin: { label: '重新登 QQ', danger: true, petal: 'fix' },
  restart_qq: { label: '重启登 QQ 的程序', danger: true, petal: 'fix' },
  start_breeze: { label: '打开语音', danger: false, petal: 'voice' },
  start_ollama: { label: '打开记忆', danger: false, petal: 'memory' },
  diag: { label: '复制求助信息', danger: false, petal: 'fix' },
  backup: { label: '备份到桌面', danger: false, petal: 'more' },
  autostart_fix: { label: '补开机自启', danger: false, petal: 'more' },
  qq_watch: { label: '掉线提醒', danger: false, petal: 'more' },
  restart_petbridge: { label: '重开大肥鱼桥', danger: false, petal: 'more' },
};

export default {
  apiVersion: 1,
  id: 'workbench',
  configSchema: {
    type: 'object',
    properties: {
      baseDir: { type: 'string', default: DEFAULT_BASE },
      pollMs: { type: 'integer', minimum: 200, default: 1000 },
      idlePollMs: { type: 'integer', minimum: 300, default: 5000 },
      timeoutMs: { type: 'integer', minimum: 200, default: 8000 },
    },
    additionalProperties: false,
  },

  actions: [
    { id: 'workbench.refresh', label: '刷新工作台状态', danger: false, payloadSchema: { type: 'object', additionalProperties: false } },
    { id: 'workbench.probe', label: '自检（只探，不读数据）', danger: false, payloadSchema: { type: 'object', additionalProperties: false } },
    ...Object.entries(ACTIONS_MAP).map(([name, m]) => ({
      id: `workbench.${name}`,
      label: m.label,
      danger: !!m.danger,
      payloadSchema: {
        type: 'object',
        properties: {
          port: { type: 'integer' },
          body: { type: 'object' },
        },
        additionalProperties: false,
      },
    })),
  ],

  menu: [
    { petal: 'online', id: 'wb.online', label: '看看她', icon: 'pulse', kind: 'S', metricId: 'summary', order: 20 },
    { petal: 'game', id: 'wb.game_on', label: '打游戏模式', icon: 'game', kind: 'A', actionId: 'workbench.game_on', danger: true, order: 5 },
    { petal: 'game', id: 'wb.game_off', label: '恢复', icon: 'refresh', kind: 'A', actionId: 'workbench.game_off', order: 15 },
    { petal: 'fix', id: 'wb.relogin', label: '重新登 QQ', icon: 'refresh', kind: 'A', actionId: 'workbench.relogin', danger: true, order: 30 },
    { petal: 'fix', id: 'wb.restart_brain', label: '重启大脑', icon: 'power', kind: 'A', actionId: 'workbench.restart_astrbot', danger: true, order: 40 },
    { petal: 'fix', id: 'wb.diag', label: '求助信息', icon: 'copy', kind: 'A', actionId: 'workbench.diag', order: 60 },
    { petal: 'memory', id: 'wb.ollama', label: '打开记忆', icon: 'book', kind: 'A', actionId: 'workbench.start_ollama', order: 20 },
    { petal: 'voice', id: 'wb.breeze', label: '打开语音', icon: 'mic', kind: 'A', actionId: 'workbench.start_breeze', order: 20 },
    { petal: 'more', id: 'wb.backup', label: '备份到桌面', icon: 'box', kind: 'A', actionId: 'workbench.backup', order: 20 },
    { petal: 'more', id: 'wb.autostart', label: '补开机自启', icon: 'power', kind: 'A', actionId: 'workbench.autostart_fix', order: 30 },
    { petal: 'more', id: 'wb.refresh', label: '刷新状态', icon: 'refresh', kind: 'A', actionId: 'workbench.refresh', order: 90 },
  ],

  // —— 私有状态（不是类，用 _ 前缀）——
  _timer: null,
  _ctx: null,
  _file: null,
  _mode: 'offline',      // offline | present | online | stale
  _fails: 0,
  _info: null,           // { port, token, pid }
  _lastStatusAt: 0,
  _busy: false,

  async start(ctx) {
    this._cfg = { ...DEFAULTS, ...(ctx.config ?? {}) };
    this._ctx = ctx;
    this._file = `${this._cfg.baseDir ?? DEFAULT_BASE}\\server.json`;
    this._mode = 'offline';
    this._fails = 0;
    this._info = null;
    // 首轮探测异步跑：start 不许被 HTTP 卡住（§2.6：start 必须快速返回）
    this._schedule();
    setTimeout(() => { this._tick().catch((err) => ctx.log('warn', `首次探测失败：${String(err?.message ?? err)}`)); }, 0);
    ctx.log('info', '工作台适配器已启动');
  },

  async stop() {
    if (this._timer) { clearTimeout(this._timer); this._timer = null; }
    this._ctx = null;
    this._info = null;
  },

  _schedule() {
    if (!this._ctx) return;
    const ms = this._fails >= 10 ? (this._cfg.idlePollMs ?? 5000) : (this._cfg.pollMs ?? 1000);
    this._timer = setTimeout(() => { this._tick().finally(() => this._schedule()); }, ms);
  },

  // 每秒看一眼「文件在不在、pid 活不活」—— 这一步不碰 HTTP，不会吵醒工作台
  async _tick() {
    const ctx = this._ctx;
    try {
      const fs = await import('node:fs');
    } catch { /* 日志失败不影响正事 */ }
    if (!ctx) return;
    let stat = null;
    try {
      const { statSync } = await import('node:fs');
      stat = statSync(this._file);
    } catch { stat = null; }

    if (!stat) {
      this._fails += 1;
      if (this._mode !== 'offline') {
        this._mode = 'offline';
        this._info = null;
        this._emitState();
        this._emitOffline();
      }
      return;
    }

    // 文件在：读它（pid + port + token）
    this._fails = 0;
    let info = null;
    try {
      const { readFile } = await import('node:fs/promises');
      info = JSON.parse(await readFile(this._file, 'utf8'));
    } catch { info = null; }

    if (!info?.port) {
      if (this._mode !== 'offline') { this._mode = 'offline'; this._emitState(); this._emitOffline(); }
      return;
    }

    const pidAlive = this._pidAlive(info.pid);
    if (!pidAlive) {
      // 僵尸文件：判离线，但**绝不删它**（§3.3）
      if (this._mode !== 'offline') { this._mode = 'offline'; this._info = null; this._emitState(); this._emitOffline(); }
      return;
    }

    const changed = !this._info || this._info.port !== info.port || this._info.token !== info.token;
    this._info = info;
    if (changed) {
      // 换了端口/token → 必须重新验证
      this._mode = 'present';
      this._emitState();
      this.refresh('文件变了').catch(() => {});
    } else if (this._mode === 'offline') {
      this._mode = 'present';
      this._emitState();
      this.refresh('刚出现').catch(() => {});
    }
  },

  _pidAlive(pid) {
    if (!Number.isInteger(pid)) return false;
    try { process.kill(pid, 0); return true; } catch { return false; }
  },

  _emitState() {
    const ctx = this._ctx;
    if (!ctx) return;
    const level = this._mode === 'online' ? 'ok' : this._mode === 'present' ? 'warn' : this._mode === 'stale' ? 'warn' : 'off';
    ctx.emit({
      type: 'metric',
      payload: { id: 'workbench.state', label: '工作台', value: this._mode, level },
    });
  },

  _emitOffline() {
    const ctx = this._ctx;
    if (!ctx) return;
    // 灯要立刻灭，别等人点开才发现
    for (const id of ['summary']) {
      ctx.emit({ type: 'metric', payload: { id, label: '工作台', value: '没开', level: 'off' } });
    }
  },

  // 按需刷新：GET /api/status。**只在需要时调**，不做定时轮询（§13.4）
  async refresh(reason = '手动') {
    const ctx = this._ctx;
    if (!ctx || !this._info) return;
    if (this._busy) { console.error('[workbench] refresh 跳过：busy'); return; }
    this._busy = true;
    try {
      const data = await this._get('/api/status');
      this._lastStatusAt = Date.now();
      if (this._mode !== 'online') { this._mode = 'online'; this._emitState(); }
      this._applyStatus(data);
      ctx.log('info', `状态已刷新（${reason}）`);
    } catch (err) {
      // 验证失败：文件在、pid 活，但服务不应答 → stale（不是 offline）
      if (this._mode === 'online') { this._mode = 'stale'; this._emitState(); }
      ctx.log('warn', `刷新失败：${String(err?.message ?? err)}`);
    } finally {
      this._busy = false;
    }
  },

  _headers() {
    return {
      'X-DFY-Token': this._info.token,
      Accept: 'application/json',
    };
  },

  async _get(pathname) {
    return await this._request('GET', pathname);
  },

  async _post(pathname, body) {
    return await this._request('POST', pathname, body ?? {});
  },

  // 直接用 node:http（不走 fetch：fetch 在无 hooks 的老版本上行为不一致）。
  // 超时给 8s —— 工作台的 /api/status 要挨个探进程，实测约 2s，1.5s 会假超时。
  async _request(method, pathname, body) {
    return await new Promise((resolve, reject) => {
      const payload = body === undefined || method === 'GET' ? null : JSON.stringify(body);
      const req = http.request({
        host: '127.0.0.1',
        port: this._info.port,
        path: pathname,
        method,
        headers: {
          ...this._headers(),
          ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}),
        },
        timeout: this._cfg?.timeoutMs ?? 8000,
      }, (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          if (res.statusCode < 200 || res.statusCode >= 300) {
            reject(new Error(`HTTP ${res.statusCode} ${text.slice(0, 120)}`));
            return;
          }
          try { resolve(text ? JSON.parse(text) : {}); } catch (err) { reject(err); }
        });
      });
      req.on('timeout', () => req.destroy(new Error('请求超时')));
      req.on('error', reject);
      if (payload) req.write(payload);
      req.end();
    });
  },

  _applyStatus(data) {
    const ctx = this._ctx;
    if (!ctx || !data) return;

    for (const item of data.items ?? []) {
      const cell = CELL_FOR_ITEM[item.id];
      if (!cell) continue;
      // 余额这种「一整句话」的值，取短的那个数，卡片上才看得见
      let value = item.pill || item.text || item.id;
      if (item.id === 'deepseek') {
        const m = /[¥￥]\s*([\d.]+)/.exec(item.text ?? '');
        if (m) value = `¥${m[1]}`;
      }
      ctx.emit({
        type: 'metric',
        payload: {
          id: cell,
          label: item.name ?? item.label ?? item.id,
          value,
          level: LEVEL_MAP[item.state] ?? LEVEL_MAP[item.level] ?? 'off',
          // 工作台的每一项自带 fix 指针 → 原样带出来，壳的红灯格就能直接点
          ...(item.fix?.action ? { fix: `workbench.${item.fix.action}`, fixLabel: item.fix.label ?? '修一下' } : {}),
        },
      });
    }

    for (const st of data.stats ?? []) {
      const cell = STAT_CELL[st.id];
      if (!cell) continue;
      ctx.emit({
        type: 'metric',
        payload: { id: cell, label: st.label ?? st.id, value: st.n, unit: st.unit, level: 'ok' },
      });
    }

    if (data.game) {
      ctx.emit({
        type: 'metric',
        payload: {
          id: 'workbench.game',
          label: '打游戏模式',
          value: data.game.on ? '开着' : '没开',
          level: data.game.on ? 'warn' : 'off',
        },
      });
    }

    // 一句话总评：红灯数
    const bads = (data.items ?? []).filter((i) => (i.state ?? i.level) === 'bad' || (i.state ?? i.level) === 'off').length;
    ctx.emit({
      type: 'metric',
      payload: {
        id: 'summary',
        label: '状态',
        value: bads === 0 ? '都好着，能聊' : `${bads} 项要看看`,
        level: bads === 0 ? 'ok' : bads > 2 ? 'bad' : 'warn',
      },
    });
  },

  async onAction(action, ctx) {
    const id = String(action.id ?? '');
    if (id === 'workbench.refresh') {
      await this.refresh('菜单');
      return;
    }
    if (id === 'workbench.probe') {
      const info = this._info;
      if (!info?.port) {
        ctx.emit({ type: 'notice', payload: { title: '工作台自检', text: '没有 server.json，先让它跑起来', level: 'warn' } });
        return;
      }
      const result = await runProbe({
        port: info.port,
        token: info.token,
        outFile: this._cfg.probeOut ?? 'data/wb-probe.json',
      });
      ctx.emit({
        type: 'notice',
        payload: { title: '工作台自检', text: summarize(result), level: 'info' },
      });
      return;
    }
    if (!id.startsWith('workbench.')) throw new Error(`不认识的动作 ${id}`);
    const name = id.slice('workbench.'.length);
    if (!ACTIONS_MAP[name]) throw new Error(`不在动作白名单里：${name}`);
    if (!this._info) throw new Error('工作台没开着');

    // 动作前先探一次：探不到就不许往死端口 POST（§13.4）
    await this.refresh('动作前');
    if (this._mode !== 'online') throw new Error('工作台这会儿不应答（先看看它是不是假死了）');

    await this._post(`/api/action/${name}`, action.payload?.body ?? {});
    ctx.emit({
      type: 'notice',
      payload: { title: '工作台', text: `已执行：${ACTIONS_MAP[name].label}`, level: 'info' },
    });
    // 动作后刷一次，看有没有生效
    setTimeout(() => { this.refresh('动作后').catch(() => {}); }, 800);
  },
};
