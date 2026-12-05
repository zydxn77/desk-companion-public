// 游戏模式控制：只通过中枢 8763 的 /game 端点，不碰中枢进程、不杀任何进程。
//
// 为什么这样改（2026-11-26 复核后）：
//   老方案外部 kill 9882 + taskkill 中枢，有三个硬伤：
//     1) 中枢壳把非自己发起的中枢退出记成崩溃，10 分钟 5 次就熔断；
//     2) 新中枢启动会预热语音，把刚卸掉的 9882 又拉回来，显存白腾；
//     3) PID 盲杀 + /T 杀整棵进程树，可能误伤无关进程。
//   新方案：游戏态落盘在 hub/game-state.js，ensure() 层统一拦截所有拉起路径；
//   本模块只发一条带 token 的 HTTP 请求，中枢自己收语音进程、自己装回。
import path from 'node:path';
import { HUB_CONFIG, VOICE_PORT, hubToken, readJson, log } from './paths.mjs';
import { portOpen } from './probe.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function notifyPort() {
  const cfg = readJson(HUB_CONFIG, {}) || {};
  return Number(cfg.notify?.port) || 8763;
}

// 开机自启时中枢可能还没起来：先等 token 文件和 8763 端口都到位。
async function waitHub(timeoutMs = 120000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    const token = hubToken();
    if (token && await portOpen(notifyPort())) return token;
    await sleep(1000);
  }
  return null;
}

export async function gameRequest(action, { boot = false } = {}) {
  const token = boot ? await waitHub(120000) : hubToken();
  if (!token) return { ok: false, error: '读不到中枢 token；确认灵溪桌面已经打开' };
  try {
    const res = await fetch(`http://127.0.0.1:${notifyPort()}/game`, {
      method: 'POST',
      signal: AbortSignal.timeout(5000),
      headers: { 'content-type': 'application/json', 'x-desk-token': token },
      body: JSON.stringify({ action }),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) return { ok: false, error: `/game 拒绝了请求：HTTP ${res.status} ${body.error || ''}`.trim() };
    return { ok: true, game: body.game ?? null, queued: body.queued ?? null };
  } catch (e) {
    return { ok: false, error: `通知中枢失败：${String(e?.message ?? e)}` };
  }
}

export async function voiceReady() {
  try {
    const res = await fetch(`http://127.0.0.1:${VOICE_PORT}/api`, { signal: AbortSignal.timeout(1200) });
    const b = await res.json();
    return res.ok && b.ready === true;
  } catch { return false; }
}

export async function waitVoice(readyMs = 120000) {
  const t0 = Date.now();
  while (Date.now() - t0 < readyMs) {
    if (await voiceReady()) return true;
    await sleep(1000);
  }
  return false;
}

// 打游戏模式：中枢置游戏态并卸掉语音进程，我们只等端口真的下去。
export async function unloadVoice() {
  const wasUp = await portOpen(VOICE_PORT);
  const r = await gameRequest('on');
  if (!r.ok) return r;
  let stillUp = false;
  for (let i = 0; i < 12; i++) {
    await sleep(500);
    stillUp = await portOpen(VOICE_PORT);
    if (!stillUp) break;
  }
  const ok = !stillUp;
  log(`卸语音 ${ok ? '成功' : '端口仍在监听'}（经中枢 /game on，未动中枢进程）`);
  return {
    ok,
    stillUp,
    wasUp,
    game: r.game,
    error: ok ? null : '中枢已收到请求，但 9882 还在监听；看 hub 日志里的 stopService',
  };
}

// 打完了：中枢清游戏态并后台预热语音，我们只负责等 /api ready。
export async function reloadVoice({ boot = false } = {}) {
  const r = await gameRequest('off', { boot });
  if (!r.ok) return r;
  const ready = await waitVoice(boot ? 180000 : 120000);
  log(`装回语音 ${ready ? '成功' : '超时未就绪'}（boot=${boot}，经中枢 /game off）`);
  return {
    ok: ready,
    game: r.game,
    error: ready ? null : '中枢已收到装回请求，但超时未就绪；看 gsv-lite-server.log',
  };
}

// 调试用：读中枢里的游戏态。
export async function gameStatus() { return gameRequest('status'); }
