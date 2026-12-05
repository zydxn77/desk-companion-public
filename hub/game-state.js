// 打游戏模式状态。
//
// 为什么必须落盘：中枢会被壳重启，而中枢启动时会预热语音（hub/index.js 的 setImmediate warm）。
// 状态只放内存里的话，重启一轮预热就把 9882 又拉回来，1.5GB 显存白腾一场。
// 所以游戏态要跨中枢重启存在，并且由 tts-gsvi.js 的 ensure() 统一拦截——
// 不是只在 synth() 前挡一下，启动预热、热切换、装回动作全都走 ensure() 这一层。
import fs from 'node:fs';
import path from 'node:path';

let state = { on: false, since: null };
let file = null;
let log = null;

export function initGameState(dataDir, logger) {
  file = path.join(dataDir, 'game-mode.json');
  log = logger;
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (raw && typeof raw.on === 'boolean') {
      state = { on: raw.on, since: raw.since ?? null };
    }
  } catch { /* 没文件、坏了都按关处理 */ }
  if (state.on) log?.info?.('game', '打游戏模式仍开着：语音不会被自动拉起');
  return { ...state };
}

export function isGameOn() { return state.on === true; }

export function gameState() { return { ...state }; }

export function setGameOn(on) {
  state = { on: !!on, since: on ? (state.since || Date.now()) : null };
  if (!file) return { ...state };
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(state, null, 2), 'utf8');
    fs.renameSync(tmp, file);
  } catch (err) {
    log?.warn?.('game', `状态没写盘：${String(err?.message ?? err)}`);
  }
  return { ...state };
}
