// 灵溪组件的路径与端口常量。独立于灵溪项目，靠 DESK_HOME 指向它。
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

// 项目内副本：从自身位置推导项目根，不写死盘符。外部开发副本仍可用 DESK_HOME 覆盖。
const _MODULE_ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url))); // <project>/game-mode
export const DESK_HOME = process.env.DESK_HOME || path.dirname(_MODULE_ROOT);
export const APP_NAME = '灵溪工作台';

// 本模块自己的状态/日志目录（不在灵溪项目里）
const HERE = path.dirname(fileURLToPath(import.meta.url)); // <root>/lib
export const SELF_DIR = path.resolve(process.env.GAMEMODE_HOME || path.dirname(HERE));
export const SELF_DATA = path.join(SELF_DIR, 'data');
export const GAME_FILE = path.join(SELF_DATA, 'game-mode.json');
export const LOG_FILE = path.join(SELF_DATA, 'workbench.log');

// 灵溪项目内的只读数据文件（中枢 data 目录可能被 HUB_DATA_DIR 改掉）
export const DATA_DIR = process.env.HUB_DATA_DIR || path.join(DESK_HOME, 'data');
export const RUNTIME = path.join(DATA_DIR, 'runtime.json');
export const HEALTH = path.join(DATA_DIR, 'health.json');
export const HUB_GAME_FILE = path.join(DATA_DIR, 'game-mode.json'); // 游戏态的权威来源（中枢写的）
export const HUB_CONFIG = path.join(DESK_HOME, 'config', 'hub.json');
export const MEMORY_DIR = path.join(DESK_HOME, 'data', 'brain');
export const START_SCRIPT = path.join(DESK_HOME, '启动桌面.cmd');

// 端口
export const HUB_PORT = 8790;   // 中枢 WS（动作入口）
export const QQ_BRIDGE_PORT = 8792; // QQ 适配器反向 WS（等 NapCat 连）
export const VOICE_PORT = 9882; // GSV-Lite 语音合成

export function ensureSelfData() {
  fs.mkdirSync(SELF_DATA, { recursive: true });
}

export function readJson(file, fallback = null) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch { return fallback; }
}

export function writeJsonAtomic(file, obj) {
  ensureSelfData();
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2), 'utf8');
  fs.renameSync(tmp, file);
}

export function hubToken() {
  const rt = readJson(RUNTIME, {});
  return rt.token || '';
}

export function log(line) {
  ensureSelfData();
  const ts = new Date().toISOString();
  try { fs.appendFileSync(LOG_FILE, `[${ts}] ${line}\n`, 'utf8'); } catch { /* 日志失败不影响功能 */ }
}

export function startupDir() {
  // CSIDL_STARTUP，回退到用户 Startup 目录
  const appdata = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
  return path.join(appdata, 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup');
}
