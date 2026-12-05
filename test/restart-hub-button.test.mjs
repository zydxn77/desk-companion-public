import { readAppSource } from './_app-source.mjs';
// 「其他」里的「重启中枢」契约（2026-12-01）：
//   软重置入口收进「其他」一级清单：确认后走壳的 hub:restart，保留记忆/账本；
//   动作行不再常驻这个按钮，红灯格逐项修复照旧。
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const app = readAppSource();
const html = readFileSync(path.join(ROOT, 'shell/ui/index.html'), 'utf8');
const preload = readFileSync(path.join(ROOT, 'shell/preload.cjs'), 'utf8');
const mainJs = readFileSync(path.join(ROOT, 'shell/main.js'), 'utf8');

const results = [];
async function check(name, fn) {
  try { await fn(); results.push({ ok: true, name }); }
  catch (err) { results.push({ ok: false, name, error: String(err?.stack ?? err) }); }
}
const ok = (c, w) => { if (!c) throw new Error(w); };

try {
  await check('「重启中枢」在「其他」一级清单，动作行不再常驻', () => {
    ok(/\{ key: 'restartHub', label: '重启中枢', action: 'restartHub' \}/.test(app), '「其他」缺重启中枢行');
    ok(/'status:restartHub'/.test(app), '排序表缺重启中枢');
    ok(!/restart-hub-btn/.test(app) && !/restartBtn/.test(app), '动作行还留着常驻按钮');
    ok(/15 项 ›/.test(html), '「其他」项数没算上名字行');
  });

  await check('点击先过确认，再调 api.restartHub（软重置）', () => {
    const handler = app.match(/entry\.row\.action === 'restartHub'[\s\S]*?\n          return;/);
    ok(handler, '找不到重启中枢的点击分支');
    ok(/askConfirm\(/.test(handler[0]), '重启前没有确认');
    ok(/api\.restartHub\?\.\(\)/.test(handler[0]), '确认后没调 api.restartHub');
    ok(/记忆和账本保留/.test(handler[0]), '确认文案没说清是软重置');
  });

  await check('壳侧入口齐全：preload 暴露 restartHub、主进程处理 hub:restart', () => {
    ok(/restartHub: \(\) => ipcRenderer\.send\('hub:restart'\)/.test(preload), 'preload 没暴露 restartHub');
    ok(/ipcMain\.on\('hub:restart'/.test(mainJs), '主进程没接 hub:restart');
  });

  await check('设置行只剩队友音量+其他，逐项修复未误删', () => {
    const settings = html.slice(html.indexOf('<div id="cardSettings"'), html.indexOf('id="setOptEditor"'));
    ok(settings.includes('id="cardSettings"'), '找不到 cardSettings');
    ok(!/id="audioOutBtn"/.test(settings), '语音输出按钮还在设置行');
    ok(/id="teamVolBtn"/.test(settings) && /id="otherBtn"/.test(settings), '设置行缺队友音量/其他');
    ok(/function runFix\(actionId, label\)/.test(app), 'runFix 被删了');
    ok(/\.cell\.fixable/.test(app) && /runFix\(cell\.dataset\.fix/.test(app), '红灯格逐项修复被删了');
  });

  await check('模块作用域能收浮层（closeTeamVol 注入），语音输出右键退回「其他」', () => {
    ok(/let closeTeamVol = \(\) => \{\};/.test(app), 'closeTeamVol 没提到模块作用域');
    ok(/closeTeamVol = \(\) => \{/.test(app), 'initTheme 没注入 closeTeamVol 实现');
    ok(/\['audioOutEditor', \(\) => \{ closeSetOpt\(\); closeAudioOut\(\); updateOtherEditor\(\); otherEditor\?\.classList\.add\('on'\); \}\]/.test(app),
      '语音输出右键没退回「其他」');
  });
} finally {
  const failed = results.filter((r) => !r.ok);
  for (const r of results) console.log(`${r.ok ? '✅' : '❌'} ${r.name}`);
  for (const r of failed) console.log(`\n${r.name}\n${r.error}\n`);
  console.log(`\n${results.length - failed.length}/${results.length} 通过`);
  process.exit(failed.length ? 1 : 0);
}
