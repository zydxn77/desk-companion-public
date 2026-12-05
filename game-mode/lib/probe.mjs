// 状态探测：只读。探的是灵溪自己的组件，端口 + 文件，不碰任何进程。
import net from 'node:net';
import fs from 'node:fs';
import {
  HUB_PORT, QQ_BRIDGE_PORT, VOICE_PORT,
  RUNTIME, HEALTH, MEMORY_DIR, START_SCRIPT, HUB_GAME_FILE,
  readJson, hubToken, startupDir,
} from './paths.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function portOpen(port, host = '127.0.0.1', timeout = 800) {
  return new Promise((resolve) => {
    const sock = new net.Socket();
    let done = false;
    const finish = (v) => { if (!done) { done = true; sock.destroy(); resolve(v); } };
    sock.setTimeout(timeout);
    sock.once('connect', () => finish(true));
    sock.once('timeout', () => finish(false));
    sock.once('error', () => finish(false));
    sock.connect(port, host);
  });
}

async function httpJson(port, pathname, { token = '', timeout = 1200 } = {}) {
  try {
    const res = await fetch(`http://127.0.0.1:${port}${pathname}`, {
      signal: AbortSignal.timeout(timeout),
      headers: token ? { 'x-hub-token': token } : {},
    });
    const text = await res.text();
    let body = null;
    try { body = JSON.parse(text); } catch { /* 非 JSON */ }
    return { status: res.status, ok: res.ok, body };
  } catch { return null; }
}

function memSummary() {
  const files = ['memory.jsonl', 'facts.jsonl', 'chat.jsonl'];
  const out = {};
  for (const f of files) {
    const p = `${MEMORY_DIR}/${f}`;
    try {
      const stat = fs.statSync(p);
      let lines = 0;
      try { lines = fs.readFileSync(p, 'utf8').split('\n').filter(Boolean).length; } catch { /* ignore */ }
      out[f] = { lines, bytes: stat.size, mtime: stat.mtimeMs };
    } catch { out[f] = null; }
  }
  return out;
}

function autostartInfo() {
  const sdir = startupDir();
  let hasLingxi = false;
  let hasRecovery = false;
  try {
    for (const f of fs.readdirSync(sdir)) {
      if (/desk-companion\.lnk$/i.test(f)) hasLingxi = true;
      if (/灵溪.*恢复.*\.(cmd|lnk)$/.test(f)) hasRecovery = true;
    }
  } catch { /* 读不到按没有算 */ }
  return { hasLingxi, hasRecovery, dir: sdir };
}

// 汇总成工作台状态。shape 保持稳定，方便灵溪花瓣直接映射成 metric。
export async function collectStatus({ includeMemory = true } = {}) {
  const rt = readJson(RUNTIME, {});
  const health = readJson(HEALTH, {});
  const token = rt.token || hubToken();
  const autostart = autostartInfo();
  const [hubUp, qqUp, voiceUp, voiceApi] = await Promise.all([
    portOpen(HUB_PORT),
    portOpen(QQ_BRIDGE_PORT),
    portOpen(VOICE_PORT),
    httpJson(VOICE_PORT, '/api').catch(() => null),
  ]);

  const adapters = health?.adapters ?? {};
  const voiceReady = voiceApi?.ok && voiceApi?.body?.ready === true;
  const voiceWarming = voiceApi?.ok && voiceApi?.body?.warming === true;

  const items = [
    {
      id: 'hub', label: '中枢',
      state: hubUp ? 'ok' : 'bad',
      text: hubUp ? `在线（PID ${rt.pid || '?'}）` : '没在跑',
      port: HUB_PORT,
    },
    {
      id: 'voice', label: '语音（GSV-Lite）',
      state: voiceReady ? 'ok' : voiceWarming ? 'busy' : voiceUp ? 'warn' : 'off',
      text: voiceReady ? '就绪，能说话' : voiceWarming ? '预热中' : voiceUp ? '在跑但没就绪' : '已卸下',
      port: VOICE_PORT,
      ready: !!voiceReady, warming: !!voiceWarming,
    },
    {
      id: 'qq', label: 'QQ 桥',
      state: qqUp ? (adapters.qq === 'online' ? 'ok' : 'warn') : 'off',
      text: qqUp ? (adapters.qq === 'online' ? '连上了' : '桥在等 NapCat 连') : '没在跑',
      port: QQ_BRIDGE_PORT,
    },
    {
      id: 'brain', label: '大脑',
      state: adapters.brain === 'online' ? 'ok' : hubUp ? 'warn' : 'off',
      text: adapters.brain === 'online' ? '在线（能回话）' : hubUp ? '中枢在但大脑没就绪' : '随中枢一起停',
    },
    {
      id: 'autostart', label: '开机自启',
      state: autostart.hasLingxi ? 'ok' : 'off',
      text: autostart.hasLingxi ? '开机自己起' : '没配自启',
    },
  ];
  if (includeMemory) {
    const m = memSummary();
    items.push({
      id: 'memory', label: '记忆',
      state: m['memory.jsonl']?.lines ? 'ok' : 'off',
      text: m['memory.jsonl'] ? `${m['memory.jsonl'].lines} 条长期记忆` : '没有记忆文件',
      files: m,
    });
  }

  // 游戏态以中枢写的文件为准（中枢重启后仍在），不再读本模块自己的缓存。
  const game = readJson(HUB_GAME_FILE, {}) || {};
  return {
    ok: true,
    at: Date.now(),
    items,
    adapters,
    game: { on: !!game.on, since: game.since || 0 },
    ports: { hub: HUB_PORT, qq: QQ_BRIDGE_PORT, voice: VOICE_PORT },
    autostart,
  };
}

export { httpJson };
