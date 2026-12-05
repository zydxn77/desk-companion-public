// 2026-12-02：头像的投影/内描边必须挂在「头像框」上，不能挂在图片本身，
// 这样换任何一张自定义图片都保留立体感。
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

check('桌面圆标：图片包在独立头像框里', () => {
  ok(/id="dot"><span id="dotAvatarFrame"[^>]*><img id="dotImg"/.test(html), '头像框没包住圆标图片');
  ok(/#dotImg \{[\s\S]{0,220}?border-radius: inherit/.test(css), '图片圆角没继承头像框');
  ok(/body\.has-dotimg #dotImg \{ display: block; \}/.test(css), '有图标时头像图片没显示');
});

check('桌面圆标：外投影在框上，图片自身不带阴影', () => {
  const imgRule = css.match(/#dotImg \{([\s\S]*?)\}/)?.[1] ?? '';
  ok(!/box-shadow/.test(imgRule), '投影还挂在图片上，换图会丢');
  const frameRule = css.match(/body\.has-dotimg #dotAvatarFrame \{([\s\S]*?)\}/)?.[1] ?? '';
  ok(/box-shadow: 0 3px 10px rgba\(26, 44, 35, 0\.22\)/.test(frameRule), '头像框缺深绿灰外投影');
  ok(/#dotAvatarFrame::after \{[\s\S]{0,220}?inset 0 0 0 1px rgba\(255, 255, 255, 0\.34\)/.test(css),
    '头像框缺白色内描边');
});

check('胶囊态：头像框跟着图片一起收圆角', () => {
  ok(/body\.mode-collapsed #dotAvatarFrame,/.test(css), '头像框没进形变过渡队列');
  ok(/body\.mode-collapsed\.dock-pill #dotAvatarFrame,\s*\n\s*body\.mode-collapsed\.dock-pill #dotImg \{ border-radius: 7px; \}/.test(css),
    '胶囊态头像框圆角没同步');
});

check('信息卡与跟他说面板：头像框同样承担投影和内描边', () => {
  ok(/body\.has-dotimg #cardAvatar \{[\s\S]{0,200}?rgba\(26, 44, 35, \.22\)/.test(css), '信息卡头像框缺外投影');
  ok(/body\.has-dotimg #cardAvatar::after/.test(css), '信息卡头像框缺内描边');
  ok(/body\.has-dotimg #chatPeerAvatar \{ box-shadow: 0 3px 10px rgba\(26, 44, 35, \.22\)/.test(css),
    '跟他说面板头像框缺外投影');
  ok(/body\.has-dotimg #chatPeerAvatar::after,[\s\S]{0,200}?inset 0 0 0 1px rgba\(255, 255, 255, \.28\)/.test(css),
    '跟他说面板头像框缺内描边');
});

const failed = results.filter((r) => !r.ok);
for (const r of results) console.log(`${r.ok ? '✓' : '✗'} ${r.name}${r.error ? `\n    ${r.error.split('\n')[0]}` : ''}`);
console.log(`\n${results.length - failed.length}/${results.length} 通过`);
process.exit(failed.length ? 1 : 0);
