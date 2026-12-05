// X12：内部时钟（连续，不随重启归零）
//
// 记三件事：
//   firstSeenAt  第一次醒来（能回溯就用最早记忆的时间，否则从现在起）
//   totalMs      累计「醒着」的时间（跨重启累加）
//   sessionStart 本次启动
//
// 只写 data/clock.json（走统一存储），不碰人格、不进记忆。
// 用途：给上下文一行「时间感」——认识第几天、这次醒着多久、累计多久；重启不再像第一次开机。

import path from 'node:path';
import { store as defaultStore } from '../../store/index.js';

const DAY = 86_400_000;

export function makeClock({ dataDir = 'data', store = defaultStore, now = () => Date.now(), saveEveryMs = 60_000, firstSeenAt: fallbackFirstSeen = null } = {}) {
  const file = path.join(dataDir, 'clock.json');
  const state = { firstSeenAt: null, totalMs: 0, lastSavedAt: 0 };
  let sessionStart = now();
  let timer = null;
  let loaded = false;

  async function load() {
    if (loaded) return;
    loaded = true;
    try {
      const raw = await store.readJson(file);
      if (raw && typeof raw === 'object') {
        if (Number(raw.firstSeenAt) > 0) state.firstSeenAt = Number(raw.firstSeenAt);
        if (Number(raw.totalMs) > 0) state.totalMs = Number(raw.totalMs);
        if (Number(raw.lastSavedAt) > 0) state.lastSavedAt = Number(raw.lastSavedAt);
      }
    } catch { /* 第一次跑：没有文件是正常的 */ }
    if (!state.firstSeenAt) state.firstSeenAt = Number(fallbackFirstSeen) || now();
    sessionStart = now();
  }

  function sessionMs(at = now()) { return Math.max(0, at - sessionStart); }
  function totalMs(at = now()) { return state.totalMs + sessionMs(at); }
  function days(at = now()) { return Math.max(1, Math.floor((at - state.firstSeenAt) / DAY) + 1); }

  async function flush() {
    const t = now();
    state.totalMs += sessionMs(t);
    sessionStart = t;
    state.lastSavedAt = t;
    try { await store.writeJson(file, { ...state }); } catch { /* 写不进去下次再试 */ }
    return { ...state };
  }

  function start() {
    if (timer) return;
    timer = setInterval(() => { flush().catch(() => {}); }, Math.max(5_000, Number(saveEveryMs) || 60_000));
    timer.unref?.();
  }

  function stop() {
    if (timer) { clearInterval(timer); timer = null; }
  }

  function fmt(ms) {
    const m = Math.floor(ms / 60_000);
    if (m < 60) return `${m} 分钟`;
    const h = Math.floor(m / 60);
    if (h < 48) return `${h} 小时 ${m % 60} 分`;
    return `${Math.floor(h / 24)} 天 ${h % 24} 小时`;
  }

  function summary(at = now()) {
    return `认识第 ${days(at)} 天 · 这次醒着 ${fmt(sessionMs(at))} · 累计 ${fmt(totalMs(at))}`;
  }

  return { load, start, stop, flush, summary, days, sessionMs, totalMs, firstSeenAt: () => state.firstSeenAt };
}
