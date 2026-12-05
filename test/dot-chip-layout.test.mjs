import { readAppSource } from './_app-source.mjs';
// 2026-12-02：圆标旁三个小控件（绿泡 / 蓝泡 / 对话栏缩略）独立移动 + 缩放。
// 约定：拖动移动、滚轮缩放、右键复位；位置与缩放存 localStorage；点击仍走原开关。
import { readFileSync } from 'node:fs';
import path from 'node:path';

const results = [];
const check = (name, fn) => {
  try { fn(); results.push({ ok: true, name }); }
  catch (err) { results.push({ ok: false, name, error: String(err?.message ?? err) }); }
};
const ok = (c, w) => { if (!c) throw new Error(w); };

const html = readFileSync(path.resolve('shell/ui/index.html'), 'utf8');
const css = readFileSync(path.resolve('shell/ui/style.css'), 'utf8');
const app = readAppSource();

check('三个小控件都在 DOM 里，并标了操作手势', () => {
  for (const id of ['cardBubble', 'selToolBubble', 'quickBarMini', 'dotQuick']) {
    ok(html.includes(`id="${id}"`), `缺元素 ${id}`);
  }
  const hint = html.slice(html.indexOf('id="dot"'));
  ok(/拖动移动 · 滚轮缩放 · 右键复位/.test(hint), '三个控件没标出移动/缩放手势');
  ok(!/划词工具条：开 \/ 关（选中文字后弹搜索/.test(hint), '蓝泡旧 title 没更新');
});

check('默认位置 = 绿泡(62,62) / 蓝泡(47,69) / 缩略(32,76.5)', () => {
  ok(/green: \{ x: 30, y: 30, s: 1 \}/.test(app), '绿泡默认偏移不对');
  ok(/blue: \{ x: 15, y: 37, s: 1 \}/.test(app), '蓝泡默认偏移不对');
  ok(/quick: \{ x: 0, y: 44\.5, s: 1 \}/.test(app), '缩略条默认偏移不对');
  ok(/el\.style\.left = `calc\(50% \+ \$\{c\.x\.toFixed\(2\)\}px\)`/.test(app), '位置没按圆标中心偏移写入');
  ok(/el\.style\.transform = `translate\(-50%, -50%\) scale\(\$\{c\.s\.toFixed\(3\)\}\)`/.test(app),
    '缩放没写进 transform');
});

check('拖动移动 / 滚轮缩放 / 右键复位都接上了', () => {
  ok(/handle\.addEventListener\('pointermove'/.test(app) && /Math\.hypot\(dx, dy\) < 3/.test(app),
    '拖动缺位移阈值，会把点击当移动');
  ok(/drag\.x \+ dx \/ s/.test(app) && /drag\.y \+ dy \/ s/.test(app), '拖动位移没按圆标缩放换算');
  ok(/clampChipToWindow\(key\)/.test(app), '拖动没限制在窗口内，会拖出透明窗点不回来');
  ok(/handle\.addEventListener\('wheel'/.test(app) && /passive: false/.test(app), '滚轮缩放没接上');
  ok(/const f = e\.deltaY < 0 \? 1\.08 : 1 \/ 1\.08/.test(app), '滚轮缩放步进不对');
  ok(/Math\.max\(0\.5, Math\.min\(3, chipLayout\[key\]\.s \* f\)\)/.test(app), '缩放没限制在 50%–300%');
  ok(/handle\.addEventListener\('contextmenu'/.test(app) && /chipLayout\[key\] = \{ \.\.\.CHIP_DEFAULTS\[key\] \}/.test(app),
    '右键复位没接上');
  ok(/e\.preventDefault\(\); e\.stopPropagation\(\);\s*\/\/ 别触发全局滚轮缩放圆标/.test(app), '滚轮缩放会误触圆标缩放');
  ok(/e\.stopPropagation\(\);\s*\/\/ 不走窗体「右键返回上一步」/.test(app), '右键复位会误触返回上一步');
});

check('位置持久化，重启后保留', () => {
  ok(/CHIP_STORE_KEY = 'dotChipLayout\.v1'/.test(app), '缺存储 key');
  ok(/localStorage\.getItem\(CHIP_STORE_KEY\)/.test(app) && /localStorage\.setItem\(CHIP_STORE_KEY/.test(app),
    '布局没读/写本地存储');
  ok(/function saveChipLayout\(\)/.test(app) && /saveChipLayout\(\);/.test(app), '拖动/缩放后没保存');
  ok(/applyAllChips\(\);/.test(app) && /scale\.ready\(\)/.test(app), '启动时没恢复已存布局');
});

check('点击开关没被手势破坏', () => {
  ok(/key === 'green'[\s\S]{0,120}greenChipToggle\(\)/.test(app), '绿泡点击不再开星图');
  ok(/key === 'blue'[\s\S]{0,120}api\.selToolToggle\?\.\(\)/.test(app), '蓝泡点击不再切划词工具条');
  ok(/api\.quickBarToggle\?\.\(\)/.test(app), '缩略条点击不再切快捷对话栏');
  ok(/if \(suppressClick\) \{ suppressClick = false; return; \}/.test(app), '拖动后仍会误触一次开关');
  ok(/touch-action: none/.test(css), '触控/触摸板拖动会被浏览器手势抢走');
});

const failed = results.filter((r) => !r.ok);
for (const r of results) console.log(`${r.ok ? 'ok  ' : 'FAIL'} ${r.name}${r.error ? `\n  ${r.error}` : ''}`);
console.log(`dot-chip-layout: ${results.length - failed.length}/${results.length} 通过`);
if (failed.length) process.exitCode = 1;
