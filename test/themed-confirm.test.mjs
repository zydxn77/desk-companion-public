import { readAppSource } from './_app-source.mjs';
// 主题化确认框（2026-11-26）：替代原生 window.confirm，跟随 body[data-theme]。
// 覆盖：HTML 结构、CSS 用主题令牌、两处调用已替换、弹框期间放穿透、键盘 Esc/Enter。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const html = readFileSync(new URL('../shell/ui/index.html', import.meta.url), 'utf8');
const css = readFileSync(new URL('../shell/ui/style.css', import.meta.url), 'utf8');
const app = readAppSource();

test('HTML：确认框结构齐全（遮罩/标题/正文/两按钮）', () => {
  assert.match(html, /id="confirmMask"/, '缺确认框遮罩');
  assert.match(html, /id="confirmTitle"/, '缺标题');
  assert.match(html, /id="confirmText"/, '缺正文');
  assert.match(html, /id="confirmOk"/, '缺确定按钮');
  assert.match(html, /id="confirmNo"/, '缺取消按钮');
  assert.match(html, /role="dialog"/, '缺 dialog 语义');
});

test('CSS：确认框用主题令牌，不用原生白底黑字', () => {
  const at = css.indexOf('#confirmMask');
  assert.ok(at >= 0, '缺 #confirmMask 样式');
  const seg = css.slice(at, css.indexOf('/* —— 信息卡 —— */'));
  assert.match(seg, /var\(--panel-solid-a\)/, '没跟主题面板底色');
  assert.match(seg, /var\(--accent-rgb\)/, '没跟主题强调色');
  assert.match(seg, /var\(--ink\)/, '没跟主题正文色');
  assert.match(seg, /#confirmMask\.hidden \{ display: none; \}/, '隐藏态没生效');
  assert.match(seg, /pointer-events: auto/, '弹框没放行鼠标');
});

test('app.js：两处 window.confirm 已换成主题化 askConfirm', () => {
  assert.doesNotMatch(app, /window\.confirm/, '还留着原生 confirm');
  assert.match(app, /function askConfirm\(/, '缺 askConfirm 函数');
  assert.match(app, /askConfirm\('退出桌面灵溪？中枢会一起停。'/, '退出确认没换主题化');
  assert.match(app, /askConfirm\('重启中枢？正在执行的动作会中断。'/, '重启中枢确认没换主题化');
});

test('app.js：弹框期间关穿透、放行 hitTest，结束恢复', () => {
  assert.match(app, /if \(confirmOpen\) return true;/, 'hitTest 没放行确认框');
  const seg = app.slice(app.indexOf('let confirmOpen = false;'), app.indexOf('// 卡片头部的红色'));
  assert.match(seg, /setInteractive\(true\)/, '弹框时没关穿透');
  assert.match(seg, /setInteractive\(false\)/, '关闭后没恢复穿透');
  assert.match(seg, /Escape/, 'Esc 没取消');
  assert.match(seg, /Enter/, 'Enter 没确定');
});
