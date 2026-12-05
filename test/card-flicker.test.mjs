import { readAppSource } from './_app-source.mjs';
// 2026-12-03 17:27：信息卡悬停时「闪一下」的回归测试。
// 根因：中枢快照约 1.5s 推一次 → renderCard() 无条件给 60+ 个 .cell .v 赋 textContent，
//       值没变也删旧文本节点再建新的，鼠标停在卡片上正好撞上重建 → 视觉闪烁。
// 契约：renderCard / renderStatus / renderMemos 的所有文本写入必须走 setTextIfChanged。
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const app = readAppSource();
const css = readFileSync(path.join(ROOT, 'shell/ui/style.css'), 'utf8');
const results = [];
const check = (name, fn) => {
  try { fn(); results.push({ ok: true, name }); }
  catch (err) { results.push({ ok: false, name, error: String(err?.message ?? err) }); }
};
const ok = (c, w) => { if (!c) throw new Error(w); };

const seg = (from, to) => app.slice(app.indexOf(from), app.indexOf(to) > app.indexOf(from) ? app.indexOf(to) : app.length);

check('幂等 DOM 工具：值没变就不写 textContent / 属性', () => {
  ok(/function setTextIfChanged\(el, text\)/.test(app), '缺 setTextIfChanged');
  ok(/if \(el\.textContent !== v\) el\.textContent = v/.test(app), 'textContent 没做相等判断');
  ok(/function setAttrIfChanged\(el, name, value\)/.test(app), '缺 setAttrIfChanged');
  ok(/if \(el\.getAttribute\(name\) !== v\)/.test(app), '属性没做相等判断');
});

check('renderCard：所有格子文本走幂等写入', () => {
  const s = seg('function renderCard()', 'function updateCardClock()');
  ok(/setTextIfChanged\(cell\.querySelector\('\.v'\), valueText\)/.test(s), '格子值还在无条件写 textContent');
  ok(/!\/cell\.querySelector\('\.v'\)\.textContent =/.test(s) || !/cell\.querySelector\('\.v'\)\.textContent =/.test(s), '格子值仍有直接赋值');
  ok(/setAttrIfChanged\(cell, 'title'/.test(s), '格子 title 还在无条件写');
  ok(/if \(cell\.className !== wantClass\) cell\.className = wantClass/.test(s), 'className 还在无条件写');
  ok(/setTextIfChanged\(cardSummary/.test(s) && /setTextIfChanged\(footText/.test(s), '摘要/页脚还在无条件写');
});

check('renderStatus / renderMemos：徽章与待办也幂等', () => {
  const s = seg('function renderStatus()', 'function setMode(next)');
  ok(!/hubChipEl/.test(s) && /document\.body\.classList\.toggle\('hub-offline'/.test(s)
    && /document\.body\.classList\.toggle\('hub-connecting'/.test(s),
    '「中枢：在线」胶囊撤了，但小绿点的三态 class 没同步');
  ok(/setTextIfChanged\(/.test(s), '状态徽章还在无条件写');
  ok(/setTextIfChanged\(document\.getElementById\('hubBadge'\)/.test(s), 'hubBadge 还在无条件写');
  const m = seg('function renderMemos()', 'function sendMemo(');
  ok(/setTextIfChanged\(memoText/.test(m), '待办摘要还在无条件写');
  ok(/memoList\.dataset\.key === memoKey\) return/.test(m), '待办列表还在每拍重建（× 按钮会闪）');
});

check('卡片按钮：快照每次刷新的文字/属性也都幂等', () => {
  const btn = (from, to) => seg(from, to);
  const game = btn('function refreshGameModeBtn()', 'for (const [id, delta]');
  ok(/setTextIfChanged\(b, on \?/.test(game), '显存按钮文字还在无条件写');
  ok(/setAttrIfChanged\(b, 'title'/.test(game), '显存按钮 title 还在无条件写');
  ok(/setAttrIfChanged\(b, 'data-state'/.test(game), '显存按钮 data-state 还在无条件写');
  const raid = btn('function updateRaidCompanionBtn()', '// 点按钮 = 发 hub');
  ok(/setTextIfChanged\(btn,/.test(raid) && /setAttrIfChanged\(btn, 'title'/.test(raid), '陪玩按钮还在无条件写');
  const full = btn('function updateFullAccessBtn()', 'function toggleFullAccess');
  ok(/setTextIfChanged\(btn,/.test(full) && /setAttrIfChanged\(btn, 'title'/.test(full), '权限按钮还在无条件写');
  const toggle = btn('function updateToggleRow()', '// 2026-11-28');
  ok(/setTextIfChanged\(b, '大脑·'/.test(toggle), '大脑按钮还在无条件写');
  ok(/setTextIfChanged\(media,/.test(toggle), '播放按钮还在无条件写');
  const team = btn('function refreshTeamVolBtn()', 'async function openTeamVolEditor');
  ok(/setTextIfChanged\(document\.getElementById\(id\), fmtTeamDb\(v\)\)/.test(team), '队友音量读数还在无条件写');
});

check('光标：按钮/格子一律默认箭头，不再进出切手形重绘', () => {
  ok(!/cursor:\s*(pointer|help)/.test(css), '还有手形/帮助光标，透明窗上切换会闪');
  ok(/cursor:\s*grab/.test(css) && /cursor:\s*crosshair/.test(readFileSync(path.join(ROOT, 'shell/ui/lasso.html'), 'utf8')),
    '拖拽与框选的手势光标要保留');
});

for (const r of results) console.log(`${r.ok ? 'ok' : 'not ok'} - ${r.name}${r.ok ? '' : '\n  ' + r.error}`);
const failed = results.filter((r) => !r.ok).length;
console.log(`\n# tests ${results.length}\n# pass ${results.length - failed}\n# fail ${failed}`);
process.exitCode = failed ? 1 : 0;
