import { readAppSource } from './_app-source.mjs';
// 2026-12-03 12:27：信息卡显存/内存游戏模式按钮。
// 开=让出显存（tts.unloadModel，危险动作走确认条）；关=拉起程序恢复占用（tts.loadModel）。
// 2026-12-03 14:20：原 workbench.game_on/off 依赖大肥鱼工作台 + workbench 适配器，
// 本机两者都没开时动作根本不在白名单里（点了报「没有适配器声明动作」），改走语音适配器。
import { readFileSync } from 'node:fs';
import path from 'node:path';

const results = [];
const check = (name, fn) => {
  try { fn(); results.push({ ok: true, name }); }
  catch (err) { results.push({ ok: false, name, error: String(err?.message ?? err) }); }
};
const ok = (c, w) => { if (!c) throw new Error(w); };

const html = readFileSync(path.resolve('shell/ui/index.html'), 'utf8');
const app = readAppSource();
const css = readFileSync(path.resolve('shell/ui/style.css'), 'utf8');

check('信息卡有显存/内存按钮，2026-12-03 13:47 起并入第一排做窄胶囊', () => {
  const row = html.indexOf('id="cardChatRow"');
  const rowEnd = html.indexOf('id="cardToggles"');
  const btn = html.indexOf('id="gameModeBtn"');
  ok(btn > row && btn < rowEnd, '按钮没并进第一排 cardChatRow');
  ok(!/class="tgl game-mode-btn"/.test(html), '不该再用上排 tgl 样式');
  ok(/VRM清理/.test(html), '按钮没写「VRM清理」');
  ok(/aria-pressed="true"/.test(html) && /data-state="held"/.test(html), '按钮缺状态语义属性（占用中 held = pressed true）');
  ok(/#cardChatRow #gameModeBtn \{/.test(css) && /-webkit-app-region: no-drag/.test(css.slice(css.indexOf('#cardChatRow #gameModeBtn {'), css.indexOf('#cardChatRow #gameModeBtn {') + 300)), '缺按钮样式或没标 no-drag');
  // 2026-12-04 二次反馈：用户不要激活态，两种状态都用默认外观（跟「队友」未开时一样）。
  ok(!/#gameModeBtn\.on/.test(css) && !/#gameModeBtn\.warn/.test(css), '还留着 .on/.warn 激活态样式');
  ok(!/#gameModeBtn::before/.test(css), '还留着激活态的状态竖条');
  const gmCss = css.slice(css.indexOf('#cardChatRow #gameModeBtn {'), css.indexOf('#cardChatRow #gameModeBtn {') + 220);
  ok(!/color:|background:|border-color:|box-shadow:/.test(gmCss), '按钮还写着自己的颜色，应完全继承 #cardChatRow button 默认态');
});

check('接线：按语音适配器动作切换两种状态，不依赖工作台', () => {
  ok(/function gameModeOn/.test(app), '缺游戏态读取');
  ok(/view\.metrics\.get\('tts\.state'\)/.test(app), '没读语音适配器状态');
  ok(/view\.metrics\.get\('workbench\.game'\)/.test(app), '丢了工作台指标的兼容读取');
  ok(/function refreshGameModeBtn/.test(app), '缺按钮刷新函数');
  ok(/VRM·已让出/.test(app) && /VRM清理/.test(app), '两种窄文案不对');
  ok(!/classList\.toggle\('on'/.test(app.slice(app.indexOf('function refreshGameModeBtn'), app.indexOf('function refreshGameModeBtn') + 500)), '还在给按钮加 .on 激活态');
  ok(/setAttrIfChanged\(b, 'data-state', on \? 'free' : 'held'\)/.test(app) && /setAttrIfChanged\(b, 'aria-pressed'/.test(app), '切换时没同步状态语义');
  ok(/当前：语音占着显存/.test(app) && /当前：已让出显存/.test(app), '悬浮说明没写明当前状态与下一步');
  ok(/getElementById\('gameModeBtn'\)\?\.addEventListener\('click'/.test(app), '按钮没接点击');
  ok(/sendAction\?\.\('tts\.loadModel'/.test(app), '恢复时没调 tts.loadModel');
  ok(/sendDangerAction\('tts\.unloadModel'/.test(app), '让出显存没走危险确认链');
  ok(!/(?:sendAction\?\.\(|sendDangerAction\()'workbench\.game_(on|off)'/.test(app), '还在用工作台动作：本机没工作台会报「没有适配器声明动作」');
  ok(/e\.payload\.id === 'workbench\.game' \|\| e\.payload\.id === 'tts\.state'\) refreshGameModeBtn\(\)/.test(app), '指标变化没刷新按钮');
});

const failed = results.filter((r) => !r.ok);
for (const r of results) console.log(`${r.ok ? 'ok  ' : 'FAIL'} ${r.name}${r.error ? `\n  ${r.error}` : ''}`);
console.log(`game-mode-button: ${results.length - failed.length}/${results.length} 通过`);
if (failed.length) process.exitCode = 1;
