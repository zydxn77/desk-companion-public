import { readAppSource } from './_app-source.mjs';
// 2026-12-03 23:46：主题扩为「赛博 + 雾蓝清新 + 薄荷清新 + 蓝灰 + 粉樱」五套。
// 后两套是浅色系（浅底深字），配色取自用户新提供的两张截图。
import { readFileSync } from 'node:fs';
import path from 'node:path';

const results = [];
const check = (name, fn) => {
  try { fn(); results.push({ ok: true, name }); }
  catch (err) { results.push({ ok: false, name, error: String(err?.message ?? err) }); }
};
const ok = (c, w) => { if (!c) throw new Error(w); };
const read = (p) => readFileSync(path.resolve(p), 'utf8');

const app = readAppSource();
const mainJs = read('shell/main.js');
const css = read('shell/ui/style.css');
const index = read('shell/ui/index.html');
const quick = read('shell/ui/quick-input.html');
const mediaHtml = read('shell/ui/media.html');
const mediaJs = read('shell/ui/media.js');
const dlg = read('shell/ui/dialogue.html');

check('主题清单五套：赛博 + 雾蓝清新 + 薄荷清新 + 蓝灰 + 粉樱', () => {
  const five = "['cyber', 'mist', 'mint', 'slate', 'blush']";
  ok(app.includes(`const THEMES = ${five}`), '前端主题清单不是五套');
  ok(/cyber: '赛博', mist: '雾蓝清新', mint: '薄荷清新', slate: '蓝灰', blush: '粉樱'/.test(app), '前端主题名不对');
  ok(mainJs.includes(`const THEMES = ${five}`), '主进程主题清单不是五套');
  ok(/const DEFAULT_THEME = 'cyber'/.test(app) && /const DEFAULT_THEME = 'cyber'/.test(mainJs), '默认主题不是赛博');
  for (const t of ['linear', 'warm', 'jade', 'ocean', 'sakura', 'mono']) {
    ok(!new RegExp(`const THEMES = \\[[^\\]]*'${t}'`).test(app + mainJs), `${t} 没从主题清单移除`);
  }
});

check('各窗口主题白名单跟随五套', () => {
  const five = "['cyber', 'mist', 'mint', 'slate', 'blush']";
  const wl = `${five}.includes(String(t))`;
  ok(quick.includes(wl), '快捷栏白名单没更新');
  ok(mediaJs.includes(wl), '播放面板白名单没更新');
  for (const f of ['lasso.html', 'seltool.html', 'seltrans.html']) {
    ok(read(`shell/ui/${f}`).includes(`const FLOAT_THEMES = ${five}`), `${f} 悬浮白名单没更新`);
  }
  ok(!/'linear'/.test(mediaJs), '播放面板还在回退到 linear');
});

check('style.css 四套浅色令牌块齐全（浅底深字）', () => {
  const tokens = (t) => css.match(new RegExp(`body\\[data-theme="${t}"\\] \\{[\\s\\S]*?\\n\\}`))?.[0] ?? '';
  const mist = tokens('mist'), mint = tokens('mint'), slate = tokens('slate'), blush = tokens('blush');
  for (const [name, block] of [['雾蓝', mist], ['薄荷', mint], ['蓝灰', slate], ['粉樱', blush]]) {
    ok(block.length > 200, `${name}主题令牌块缺失`);
    ok(/--ink:\s*#[0-9a-f]{6}/i.test(block) && /--panel-a:\s*rgba\(/.test(block), `${name}不是浅底深字令牌`);
  }
  ok(/--ink:\s*#34465d/.test(mist) && /--panel-a:\s*rgba\(255,255,255/.test(mist), '雾蓝不是浅底深字');
  ok(/--ink:\s*#30483a/.test(mint) && /--panel-a:\s*rgba\(255,255,255/.test(mint), '薄荷不是浅底深字');
  ok(/--ink:\s*#243b54/.test(slate) && /--accent-rgb:\s*91,143,188/.test(slate), '蓝灰配色不对');
  ok(/--ink:\s*#6b3543/.test(blush) && /--accent-rgb:\s*245,124,154/.test(blush), '粉樱配色不对');
  ok(/--ok-rgb:\s*79,169,111/.test(blush), '粉樱状态点没保留绿色');
  // 浅色面板层必须覆盖 HUD 块的黑阴影 / 黑底输入框
  for (const t of ['mist', 'mint', 'slate', 'blush']) {
    ok(new RegExp(`body\\[data-theme="${t}"\\] #cardChatRow input`).test(css), `${t}没覆盖黑底输入框`);
    ok(new RegExp(`body\\[data-theme="${t}"\\] #cardVolRange::-webkit-slider-thumb`).test(css), `${t}没覆盖黑边滑块`);
  }
});

check('信息卡子面板：其他浮层也跟着浅色主题走', () => {
  const at = css.indexOf('#otherEditor {');
  const seg = css.slice(at, css.indexOf('/* 跟她说：', at));
  ok(/background: linear-gradient\(160deg, var\(--panel-solid-a\), var\(--panel-solid-b\)\)/.test(seg),
    '「其他」浮层还在写死自己的底色');
  ok(/border: 1px solid var\(--line-2/.test(seg), '「其他」浮层描边没走主题令牌');
  ok(!/rgba\(10, 20, 28/.test(seg), '「其他」浮层还留着深蓝半透明底');
  ok(!/#dceaff|#e8f2ff|#93a9bd|#9fc8ee|rgba\(120, 180, 255/.test(seg),
    '「其他」浮层里还有写死的浅蓝字/边框');
});

check('子窗口色表：气泡 / 快捷栏 / 播放面板都接上四套浅色主题', () => {
  for (const [name, src] of [['气泡', dlg], ['快捷栏', quick], ['播放面板', mediaHtml]]) {
    for (const t of ['mist', 'mint', 'slate', 'blush']) {
      ok(new RegExp(`body\\[data-theme="${t}"\\]`).test(src), `${name}缺 ${t} 配色`);
    }
  }
  ok(/--theme-accent:\s*#8199bd/.test(dlg) && /--theme-accent:\s*#6f9f86/.test(dlg), '气泡主题色不对');
  ok(/--theme-accent:\s*#5b8fbc/.test(dlg) && /--theme-accent:\s*#f57c9a/.test(dlg), '气泡缺蓝灰/粉樱主题色');
  ok(/--bubble-bg:\s*#f7f9fc/.test(dlg) && /--bubble-bg:\s*#f7fbf8/.test(dlg), '气泡浅底不对');
});

check('旧换肤控件已下线：圆点/取色器/切主题按钮的死样式不再残留', () => {
  for (const dead of ['#themeRow', '#themeToggle', '#themeDots', '.theme-dot', '#themeCycle', '#accentDots', '#accentPick', '#cardBtns']) {
    ok(!css.includes(dead), `${dead} 的死样式还在`);
  }
  for (const t of ['linear', 'brass', 'botanical', 'ink', 'night', 'lacquer', 'lamp', 'bamboo', 'warm']) {
    ok(!new RegExp(`data-theme="${t}"`).test(css), `${t} 废弃主题样式残留`);
  }
  for (const t of ['cyber', 'mist', 'mint', 'slate', 'blush']) {
    ok(new RegExp(`data-theme="${t}"`).test(css), `${t} 启用主题样式缺失`);
  }
});

const pass = results.filter((r) => r.ok).length;
for (const r of results) if (!r.ok) console.error(`FAIL ${r.name}\n${r.error}`);
console.log(`light-themes: ${pass}/${results.length} 通过`);
process.exit(pass === results.length ? 0 : 1);
