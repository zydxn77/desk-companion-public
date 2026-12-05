import { readAppSource } from './_app-source.mjs';
// 圆标眨眼 + 四态切换：借鉴 NagaAgent 悬浮球的 5 帧序列帧眨眼与形态循环。
// 静态源码断言守住四条线：序列帧只动内容不动缩放、随机间隔不打扰、回话脉冲、四态循环入口。
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => readFileSync(path.join(ROOT, p), 'utf8');
const css = read('shell/ui/style.css');
const app = readAppSource();
const html = read('shell/ui/index.html');

const results = [];
function check(name, fn) {
  try { fn(); results.push({ ok: true, name }); }
  catch (err) { results.push({ ok: false, name, error: String(err?.stack ?? err) }); }
}
const ok = (c, w) => { if (!c) throw new Error(w); };

check('眨眼是 5 帧序列帧，只作用在内层内容不碰圆标缩放', () => {
  ok(/@keyframes dotBlink/.test(css), '缺眨眼关键帧');
  ok(/scaleY\(0\.08\)/.test(css) && /scaleY\(0\.5\)/.test(css), '不是 5 帧（睁→半闭→闭→半闭→睁）');
  ok(/dotBlink 350ms steps\(5, end\)/.test(css), '序列帧时长/步数不对');
  ok(/#dot\.blinking #glyph/.test(css) && /#dot\.blinking #dotImg/.test(css), '眨眼没作用到字和头像');
  ok(/\/#dot\.blinking\s*\{/.test(css) === false, '不能给 #dot 本身加动画（会覆盖 --dot-scale）');
  ok(/#dot \{[\s\S]{0,800}transform: scale\(var\(--dot-scale/.test(css) || /transform: scale\(var\(--dot-scale/.test(css),
    '圆标缩放变换不该被移除');
});

check('随机间隔 + 不打扰：隐藏/环态/胶囊/拖拽时不眨', () => {
  // 2026-12-02：间隔放宽到 15~30s（打游戏更不打扰），测试断言同步跟上
  ok(/const BLINK_MIN_MS = 15000/.test(app) && /const BLINK_MAX_MS = 30000/.test(app), '缺随机间隔区间');
  ok(/BLINK_MIN_MS \+ Math\.random\(\) \* \(BLINK_MAX_MS - BLINK_MIN_MS\)/.test(app), '间隔不是随机的');
  ok(/!document\.hidden/.test(app) && /mode !== 'ring'/.test(app), '隐藏或环态时仍在眨');
  ok(/classList\.contains\('dock-pill'\)/.test(app) && /!dragging/.test(app), '胶囊态或拖拽时仍在眨');
  ok(/body\.dock-pill #dot\.blinking/.test(css) && /animation: none/.test(css), 'CSS 没屏蔽胶囊态眨眼');
  ok(/body:not\(\.dot-no-blink\)/.test(css), '缺可关闭开关');
});

check('她回话时圆标光晕脉冲一次（不循环）', () => {
  ok(/@keyframes dotPulse/.test(css) && /#dot\.replying \{ animation: dotPulse 420ms ease-out 1/.test(css),
    '缺一次性光晕脉冲');
  ok(/function pulseDotReply/.test(app), '缺脉冲触发函数');
  // 2026-12-04：pulseDotReply 与 settleChat 之间插入了 isTeamAsk/teamAskCid 两行（HEAD 7af0481），
  // 窗口从 120 放宽到 200；仍是「桌面回话先脉冲再填面板」的同一意图。
  ok(/pulseDotReply\(\);[\s\S]{0,200}settleChat/.test(app), '桌面回话没接脉冲');
  ok(/const ch = String\(e\.payload\.channel\)[\s\S]{0,160}pulseDotReply\(\)/.test(app), '渠道来话没接脉冲');
  ok(/dotPulse[\s\S]{0,400}0 0 34px/.test(css), '脉冲没有放大光晕');
});

check('四态循环入口：复用现有 collapsed/card/chat/ring，不新造形态', () => {
  ok(/id: 'local\.cycleMode'/.test(app) && /label: '切换形态'/.test(app), '菜单缺循环形态入口');
  ok(/const CYCLE = \['collapsed', 'card', 'chat', 'ring'\]/.test(app), '循环队列不是现有四态');
  ok(/CYCLE\[\(i \+ 1\) % CYCLE\.length\]/.test(app) && /setMode\(next\)/.test(app), '没复用 setMode 循环');
});

check('DOM 结构：字与头像仍在圆标内，眨眼有目标', () => {
  ok(/id="dot"><span id="dotAvatarFrame"[\s\S]{0,160}?id="dotImg"/.test(html) && /id="glyph">溪</.test(html),
    '圆标内层结构变了（头像需包在头像框里）');
});

const failed = results.filter((r) => !r.ok);
for (const r of results) console.log(`${r.ok ? '✓' : '✗'} ${r.name}${r.error ? `\n    ${r.error.split('\n')[0]}` : ''}`);
console.log(`\n${results.length - failed.length}/${results.length} 通过`);
process.exit(failed.length ? 1 : 0);
