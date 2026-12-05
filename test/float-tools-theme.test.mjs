// 2026-12-03 23:46：悬浮小工具（划词工具条 / 翻译结果 / 圈选条）跟随五套主题。
// 之前它们的底色、按钮色写死成深蓝，雾蓝/薄荷主题下仍是一块黑板。
import { readFileSync } from 'node:fs';
import path from 'node:path';

const results = [];
const check = (name, fn) => {
  try { fn(); results.push({ ok: true, name }); }
  catch (err) { results.push({ ok: false, name, error: String(err?.message ?? err) }); }
};
const ok = (c, w) => { if (!c) throw new Error(w); };
const read = (p) => readFileSync(path.resolve(p), 'utf8');

const tokens = read('shell/ui/float-theme.css');
const mainJs = read('shell/main.js');
const tools = [
  ['划词工具条', read('shell/ui/seltool.html'), 'selToolApi', 'seltool.html', 'seltool-preload.cjs'],
  ['翻译结果', read('shell/ui/seltrans.html'), 'selTransApi', 'seltrans.html', 'seltrans-preload.cjs'],
  ['圈选条', read('shell/ui/lasso.html'), 'lassoApi', 'lasso.html', 'lasso-preload.cjs'],
];

check('浮窗共用令牌：赛博深底 + 四套浅底深字', () => {
  for (const t of ['mist', 'mint', 'slate', 'blush']) {
    const block = tokens.match(new RegExp(`html\\[data-theme="${t}"\\] \\{[\\s\\S]*?\\n\\}`))?.[0] ?? '';
    ok(block.length > 200, `${t} 令牌块缺失`);
    ok(/--float-bg:\s*rgba\(255, 255, 255/.test(block), `${t} 不是浅底`);
    ok(/--float-ink:\s*#[0-9a-f]{6}/i.test(block), `${t} 缺深字色`);
  }
  ok(/color-scheme: dark/.test(tokens), '赛博默认仍应是深色');
});

for (const [name, html, api, file, preloadFile] of tools) {
  check(`${name}：引入主题令牌并写死色已清掉`, () => {
    ok(/<link rel="stylesheet" href="float-theme\.css">/.test(html), `${name}没引入共用令牌`);
    const style = html.match(/<style>([\s\S]*?)<\/style>/)?.[1] ?? '';
    ok(!/#111823|#2f3d4f|#2a3442|#33465c|#e8eef4|#9fb0c3|#7f8fa3|#1b2634|#2f6b4f|#3f8a66|#6aa9ff/.test(style),
      `${name}样式里还有写死的深色/浅蓝字`);
    ok(/var\(--float-/.test(style), `${name}没用主题令牌`);
  });

  check(`${name}：按当前主题加载，换肤时实时更新`, () => {
    ok(/const FLOAT_THEMES = \['cyber', 'mist', 'mint', 'slate', 'blush'\]/.test(html), `${name}主题白名单没扩到五套`);
    ok(/applyFloatTheme\(/.test(html) && /dataset\.theme/.test(html), `${name}没把主题写到 DOM`);
    ok(/new URLSearchParams\(location\.search\)/.test(html), `${name}没读 query.theme`);
    ok(new RegExp(`window\\.${api}\\?\\.onTheme\\?\\.\\(applyFloatTheme\\)`).test(html), `${name}没接换肤广播`);
    ok(new RegExp(`loadFile\\(path\\.join\\(__dirname, 'ui', '${file}'\\)[\\s\\S]{0,220}theme: currentTheme`).test(mainJs),
      `${name}打开时没带当前主题`);
  });

  check(`${name} preload：暴露 onTheme 监听`, () => {
    const preload = read(`shell/${preloadFile}`);
    ok(/onTheme:/.test(preload) && /ipcRenderer\.on\('float:theme', fn\)/.test(preload), `${name} preload 没接 float:theme`);
  });
}

check('主进程：换肤时广播给三个浮窗', () => {
  const seg = mainJs.slice(mainJs.indexOf("ipcMain.handle('appearance:set-theme'"), mainJs.indexOf("ipcMain.handle('appearance:set-theme'") + 1800);
  ok(/\[selToolWin, selTransWin, lassoWin\]/.test(seg), '换肤广播没覆盖三个浮窗');
  ok(/send\('float:theme', theme\)/.test(seg), '没发 float:theme');
});

const pass = results.filter((r) => r.ok).length;
for (const r of results) if (!r.ok) console.error(`FAIL ${r.name}\n${r.error}`);
console.log(`float-tools-theme: ${pass}/${results.length} 通过`);
process.exit(pass === results.length ? 0 : 1);
