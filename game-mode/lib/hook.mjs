// 开机恢复钩子：打游戏模式开着时，在「启动」文件夹放一个 .cmd，
// 开机后自动调用本模块的 cli.mjs game-off --boot，把语音装回来。
// 用 .cmd 不用 .lnk：免 COM、免 PowerShell 编码坑，纯文件写入即可。
//
// 2026-11-26：加了归属标记。启动文件夹里可能有用户自己的同名文件，
// 不认标记就覆盖/删除是很危险的行为，这里一律拒绝。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startupDir, log } from './paths.mjs';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url))); // 模块根目录
const HOOK_NAME = '灵溪-打完游戏恢复.cmd';
const OWNER_TAG = '灵溪游戏模式恢复钩子';
const AUTOSTART_NAME = '灵溪-桌面.cmd';
const AUTOSTART_TAG = '灵溪开机自启';

function hookPath() { return path.join(startupDir(), HOOK_NAME); }

function isOwned(p, tag) {
  try { return fs.readFileSync(p, 'utf8').includes(tag); }
  catch { return false; }
}

export function installHook() {
  const dir = startupDir();
  fs.mkdirSync(dir, { recursive: true });
  const p = hookPath();
  if (fs.existsSync(p) && !isOwned(p, OWNER_TAG)) {
    const err = '启动文件夹里有同名文件但不是本模块生成的，拒绝覆盖';
    log(`装恢复钩子失败：${err}（${p}）`);
    return { ok: false, path: p, error: err };
  }
  const node = process.execPath; // CLI 场景是 node.exe
  const cli = path.join(ROOT, 'cli.mjs');
  // --boot 让恢复逻辑等中枢起来再装语音（中枢没起时不会直接放弃）
  const body = [
    '@echo off',
    `rem ${OWNER_TAG}`,
    `start "" /min "${node}" "${cli}" game-off --boot`,
  ].join('\r\n');
  fs.writeFileSync(p, body, 'utf8');
  log(`已装开机恢复钩子：${p}`);
  return { ok: true, path: p };
}

export function removeHook() {
  const p = hookPath();
  try {
    if (!fs.existsSync(p)) return { ok: true, path: p, absent: true };
    if (!isOwned(p, OWNER_TAG)) {
      const err = '同名文件不是本模块生成的，拒绝删除';
      log(`删恢复钩子失败：${err}（${p}）`);
      return { ok: false, path: p, error: err };
    }
    fs.unlinkSync(p);
    log(`已删开机恢复钩子：${p}`);
    return { ok: true, path: p };
  } catch (e) {
    log(`删恢复钩子失败：${e}`);
    return { ok: false, error: String(e) };
  }
}

export function hookExists() { return fs.existsSync(hookPath()); }

// 手写灵溪开机自启（自启项缺失时补）。目标就是项目自带的「启动桌面.cmd」。
export function installAutostart() {
  const dir = startupDir();
  fs.mkdirSync(dir, { recursive: true });
  const p = path.join(dir, AUTOSTART_NAME);
  if (fs.existsSync(p) && !isOwned(p, AUTOSTART_TAG)) {
    const err = '启动文件夹里有同名文件但不是本模块生成的，拒绝覆盖';
    log(`补开机自启失败：${err}（${p}）`);
    return { ok: false, path: p, error: err };
  }
  const desktopCmd = path.join(process.env.DESK_HOME || 'I:/desk-companion', '启动桌面.cmd');
  const body = [
    '@echo off',
    `rem ${AUTOSTART_TAG}`,
    `start "" cmd /c "${desktopCmd}"`,
  ].join('\r\n');
  fs.writeFileSync(p, body, 'utf8');
  log(`已补开机自启：${p}`);
  return { ok: true, path: p, note: '目标是启动桌面.cmd；如需 Electron 直启可手动改' };
}

export { hookPath, HOOK_NAME, ROOT };
