// 灵溪工作台（自包含逻辑模块）
// 两种用法：
//   1) 将来被灵溪花瓣/中枢 import：import { collectStatus, runAction } from '<此目录>/index.mjs'
//   2) 独立 CLI：node cli.mjs status / game-on / game-off / ...
//
// 2026-11-26 起不再重启中枢、不再外部杀进程：游戏态在灵溪中枢里落盘，
// 由 tts-gsvi.js 的 ensure() 统一拦截；本模块只通过 8763 /game 发一条带 token 的请求。
import { collectStatus as probeStatus, portOpen } from './lib/probe.mjs';
import { unloadVoice, reloadVoice, gameStatus } from './lib/hubctl.mjs';
import { installHook, removeHook, hookExists, installAutostart } from './lib/hook.mjs';
import { readJson, HUB_GAME_FILE, log } from './lib/paths.mjs';

export const ACTIONS = [
  { id: 'status', label: '看状态', danger: false },
  { id: 'game-on', label: '打游戏模式（卸语音显存）', danger: true },
  { id: 'game-off', label: '打完了（装回语音）', danger: false },
  { id: 'voice-stop', label: '卸语音', danger: true },
  { id: 'voice-start', label: '装回语音', danger: false },
  { id: 'autostart-fix', label: '补开机自启', danger: false },
  { id: 'diag', label: '诊断信息', danger: false },
];

export async function collectStatus(opts) { return probeStatus(opts); }

// 游戏态的权威文件由中枢写，本模块只是读。
export function gameState() { return readJson(HUB_GAME_FILE, {}) || {}; }

export async function runAction(name, opts = {}) {
  log(`动作 ${name}${opts.boot ? ' --boot' : ''}`);
  switch (name) {
    case 'status':
      return { ok: true, status: await probeStatus() };

    case 'game-on':
    case 'voice-stop': {
      const r = await unloadVoice();
      if (r.ok) installHook();
      return {
        ok: r.ok,
        message: r.ok
          ? '打游戏模式已开：灵溪语音（约 1.5GB 显存）已卸下，她照常打字回话。中枢重启也不会自动拉回来。打完说「打完了」或点恢复。'
          : (r.error || '语音没卸干净，看一下中枢日志。'),
        detail: r,
        game: gameState(),
      };
    }

    case 'game-off':
    case 'voice-start': {
      const r = await reloadVoice({ boot: !!opts.boot });
      // 只有真恢复成功才删开机钩子；失败要留着，开机还有一次兜底机会。
      if (r.ok) removeHook();
      return {
        ok: r.ok,
        message: r.ok ? '语音装回来了，又能出声了。' : (r.error || '恢复失败，先把灵溪桌面打开再试。'),
        detail: r,
        game: gameState(),
      };
    }

    case 'autostart-fix': {
      const r = installAutostart();
      return { ok: r.ok, message: '已补开机自启（启动桌面.cmd）。', detail: r };
    }

    case 'diag': {
      const status = await probeStatus();
      const lines = status.items.map((i) => `${i.state}\t${i.label}\t${i.text}`);
      const text = `灵溪工作台诊断 ${new Date().toLocaleString()}\n${lines.join('\n')}\n游戏模式：${status.game.on ? '开' : '关'}`;
      return { ok: true, message: text, text, status };
    }

    default:
      return { ok: false, error: `不认识的 Action：${name}` };
  }
}

export { unloadVoice, reloadVoice, gameStatus, portOpen,
  installHook, removeHook, hookExists };
