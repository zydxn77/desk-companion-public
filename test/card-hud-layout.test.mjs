import { readAppSource } from './_app-source.mjs';
// 2026-12-02：信息卡按 code_artifact.html 重做成 HUD 分层（保留全部既有 id 与功能）。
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
const mainJs = readFileSync(path.resolve('shell/main.js'), 'utf8');

check('HUD 骨架：头像身份栏 + 遥测分区 + 提醒横幅 + 代说面板', () => {
  ok(/id="cardAvatar"[\s\S]{0,320}id="cardAvatarImg"/.test(html), '头像里没放桌面图标缩略图');
  ok(/id="cardAvatar"[\s\S]{0,420}class="av-dot"/.test(html), '头像右下状态点没按截图恢复');
  ok(/id="cardAvatar"[\s\S]{0,420}av-glyph/.test(html), '头像缺「灵」字');
  ok(/id="telemetryPanel"[^>]*class="hud-panel corner-ticks tech-grid-bg"/.test(html), '遥测区没做成 HUD 子面板');
  ok(/id="memoBar"[^>]*class="hud-panel"/.test(html) && /class="memo-chev"/.test(html), '提醒横幅没做成可展开样式');
  ok(/id="relayPanel"[^>]*class="hud-panel"/.test(html), '代说区没做成 HUD 子面板');
  ok(/id="cardChatLine"/.test(html), '输入+发送没单独成行');
  ok(/id="cardChatRow"[\s\S]{0,2000}id="cardToggles"/.test(html), '胶囊按钮顺序不对');
});

check('23:16 截图布局：圆头像两行身份 / 竖分隔 / 图钉置顶+三按钮 / 说明行', () => {
  ok(/id="cardIdent"[\s\S]{0,600}id="cardTitleLine"[\s\S]{0,360}id="cardTimeBox"/.test(html),
    '左侧身份区不是「名字 → 时间」两行');
  ok(!/id="hubChip"/.test(html) && !/getElementById\('hubChip'\)/.test(app), '「中枢：在线」胶囊还没按用户要求撤掉');
  ok(/class="card-role">桌面伴侣<\/span>/.test(html), '名字后缺「桌面伴侣」身份');
  ok(/class="card-head-sep"/.test(html), '身份区和按钮组之间缺竖分隔');
  ok(/id="cardHeadActions"[\s\S]{0,200}id="cardHeadBtns"/.test(html), '按钮组和说明行没成一组');
  ok(/id="cardHeadBtns"[\s\S]{0,1400}id="cardTopBtn"[\s\S]{0,800}id="soundToggle"[\s\S]{0,800}id="cardClose"[\s\S]{0,600}id="cardExit"/.test(html),
    '右上角顺序不是 图钉置顶 → 静音 → 关闭 → 退出');
  ok(/置顶 · 音效 · 关闭 · 退出/.test(html), '浅色说明行缺置顶说明');
  ok(/body\[data-view="card"\] #card #cardAvatar \{[^}]*border-radius:\s*50%/.test(css), '头像没做成圆形');
  ok(/body\[data-view="card"\] #card \.card-head-caption/.test(css), '说明行没有样式');
  ok(/body\[data-view="card"\] #card \.card-head-sep/.test(css), '竖分隔没有样式');
  ok(/id="cardTopBtn" class="panel-top-btn pin-only"/.test(html)
    && !/class="top-label"/.test(html.slice(html.indexOf('id="cardTopBtn"'), html.indexOf('id="soundToggle"'))),
    '置顶按钮不是单独图钉（还带文字）');
  ok(/getElementById\('cardTopBtn'\)/.test(app) && /togglePanelTop\(\)/.test(app), '图钉没接回置顶切换');
  ok(/pin-only/.test(app) && /aria-pressed/.test(app), '纯图钉按钮没按开关状态刷新');
});

check('23:16 微调：绿点更小、头像略大、日期时间更大、关闭退出同风格', () => {
  const dot = css.slice(css.indexOf('body[data-view="card"] #card #cardAvatar .av-dot {'),
    css.indexOf('body[data-view="card"] #card #cardAvatar .av-dot {') + 280);
  const w = dot.match(/width:\s*(\d+(?:\.\d+)?)px/);
  ok(w && Number(w[1]) <= 6, '头像右下绿点还是太大（要缩小到 6px 以内）');
  const av = css.slice(css.indexOf('body[data-view="card"] #card #cardAvatar {'),
    css.indexOf('body[data-view="card"] #card #cardAvatar {') + 200);
  const aw = av.match(/width:\s*(\d+)px/);
  ok(aw && Number(aw[1]) >= 64, '头像没按 23:42 反馈再放大到 64px');
  const narrowAv = css.slice(css.indexOf('body[data-view="card"] #card #cardAvatar {', css.indexOf('@media (max-width: 430px)')),
    css.indexOf('body[data-view="card"] #card #cardAvatar {', css.indexOf('@media (max-width: 430px)')) + 200);
  const nw = narrowAv.match(/width:\s*(\d+)px/);
  ok(nw && Number(nw[1]) >= 42, '默认 340px 窄窗的头像框没放大到 42px');
  // 头像左留白只卡下限，方便用户自己在 CSS 里继续微调而不必改测试
  const headAt = css.indexOf('body[data-view="card"] #card #cardHead {');
  const hp = css.slice(headAt, headAt + 300).match(/padding:\s*\d+px\s+\d+px\s+\d+px\s+(\d+)px/);
  ok(hp && Number(hp[1]) >= 30, '卡头左侧留白不足 30px（头像没右移到位）');
  const narrowHeadAt = css.indexOf('body[data-view="card"] #card #cardHead {', css.indexOf('@media (max-width: 430px)'));
  const nhp = css.slice(narrowHeadAt, narrowHeadAt + 200).match(/padding:\s*\d+px\s+\d+px\s+\d+px\s+(\d+)px/);
  ok(nhp && Number(nhp[1]) >= 26, '窄窗卡头左侧留白不足 26px');
  ok(/body\.hub-offline\[data-view="card"\] #card #cardAvatar \.av-dot/.test(css)
    && /body\.hub-connecting\[data-view="card"\] #card #cardAvatar \.av-dot/.test(css),
    '小绿点没保留在线/连接中/离线三态');
  ok(/body\[data-view="card"\] #card #cardTimeBox \{[^}]*font-size: calc\(14px \* var\(--panel-font-scale/.test(css)
    && /body\[data-view="card"\] #card #cardTime \{[^}]*font-size: calc\(15px \* var\(--panel-font-scale/.test(css),
    '宽窗日期时间没放大');
  ok(/body\[data-view="card"\] #card #cardTimeBox \{ font-size: calc\(12px \* var\(--panel-font-scale/.test(css),
    '340px 默认窄窗的日期时间没放大');
  // × 与退出不再一个蓝方块、一个粉胶囊：同一套淡底 + 主题描边。
  ok(/body\[data-view="card"\] #card #cardHeadBtns #cardClose,\s*body\[data-view="card"\] #card #cardHeadBtns #cardExit \{/.test(css)
    && /rgba\(var\(--accent-rgb\), \.08\)/.test(css.slice(css.indexOf('#cardHeadBtns #cardClose,'), css.indexOf('#cardHeadBtns #cardClose,') + 460)),
    '关闭/退出按钮没统一成面板同款淡底');
  ok(!/body\[data-view="card"\] #card #cardExit \{[\s\S]{0,120}var\(--bad/.test(css),
    '退出按钮还在用粉色危险块');
});

check('23:29 微调：× / 退出不加粗，「灵溪」居中于日期时间上方', () => {
  const common = css.indexOf('body[data-view="card"] #card #cardHeadBtns #cardClose,');
  ok(common > -1 && /font-weight:\s*400/.test(css.slice(common, common + 560)),
    '× / 退出还在用加粗字体');
  const ident = css.indexOf('body[data-view="card"] #card #cardIdentText {');
  ok(/align-items:\s*center/.test(css.slice(ident, ident + 300))
    && /text-align:\s*center/.test(css.slice(ident, ident + 300)),
    '身份两行没有在列内居中');
  const title = css.indexOf('body[data-view="card"] #card #cardTitleLine {');
  ok(/width:\s*100%/.test(css.slice(title, title + 260))
    && /justify-content:\s*center/.test(css.slice(title, title + 260)),
    '「灵溪」名字行没有水平居中');
  const time = css.indexOf('body[data-view="card"] #card #cardTimeBox {');
  ok(/width:\s*100%/.test(css.slice(time, time + 300))
    && /justify-content:\s*center/.test(css.slice(time, time + 300)),
    '日期时间行没有水平居中');
});

check('23:29 头像点击只换图标，不被主窗圆标点击逻辑误伤', () => {
  const downAt = app.indexOf('downAt = { x: e.clientX');
  ok(downAt > -1 && /if \(VIEW !== 'main'\) return;/.test(app.slice(downAt - 420, downAt + 40)),
    '面板窗按下时还会误进主窗圆标拖动判定');
  const at = app.indexOf("window.addEventListener('pointerup', (e) => {");
  ok(at > -1, '全局 pointerup 点击处理找不到了');
  const up = app.slice(at, at + 1800);
  const guard = up.indexOf("if (VIEW !== 'main') return;");
  ok(guard > -1, '面板窗没拦住主窗圆标点击逻辑，隐藏圆标 (0,0) 会被误点');
  ok(guard < up.indexOf('if (ringOpen)'), 'VIEW 守卫放在圆标分支之后，仍然会误触');
  ok(guard < up.indexOf("api.panelToggle?.('chat')"), '守卫晚于「跟他说」面板切换');
  for (const id of ['cardAvatar', 'chatPeerAvatar']) {
    const click = app.indexOf(`getElementById('${id}')?.addEventListener('click'`);
    const key = app.indexOf(`getElementById('${id}')?.addEventListener('keydown'`);
    ok(click > -1 && key > click, `${id} 的点击处理找不到了`);
    const seg = app.slice(click, key);
    ok(/pickIcon\(\)/.test(seg) && !/panelToggle|panelClose/.test(seg),
      `${id} 点击不该弹/关「跟他说」面板，只能走换图标`);
  }
});

check('00:07 卡头与遥测区收紧：分割线下方不留大块空白网格', () => {
  const m = css.match(/#telemetryPanel \{ margin-top:\s*(\d+)px; \}/);
  ok(m && Number(m[1]) <= 4, '卡头分割线到遥测卡片顶部空白没收紧（应 ≤4px）');
});

check('卡头喇叭 = 灵溪静音开关（音量 0，不打断播放）', () => {
  ok(/id="soundToggle"[^>]*class="head-icon-btn"/.test(html), '静音开关没挪到卡头按钮组');
  ok(/class="btn-icon sound-on"/.test(html) && /class="btn-icon sound-off"/.test(html), '静音开关缺开/关两只喇叭 SVG');
  ok(/#soundToggle\.off \.sound-on \{ display: none/.test(css), '静音态没切到静音喇叭图标');
  ok(/aria-pressed="false"/.test(html), '静音开关缺 aria-pressed 状态');
  ok(!/#soundToggle \{ display: none !important/.test(css), '静音按钮还被隐藏，点了没反应');
  const at = css.indexOf('body[data-view="card"] #card #cardHeadBtns button {');
  ok(at > -1 && /cursor:\s*default/.test(css.slice(at, at + 360)), '卡头按钮不该变手形（用户偏好默认光标）');
});

check('头像显示桌面图标缩略图：同源换图标 + 主进程广播到卡片窗', () => {
  ok(/body\.has-dotimg #cardAvatarImg \{ display: block/.test(css), '有图标时头像没显示缩略图');
  ok(/body\.has-dotimg #cardAvatar \.av-glyph \{ display: none/.test(css), '有图标时「灵」字没让位');
  ok(/class="av-dot"/.test(html) && /#cardAvatar \.av-dot/.test(css), '截图要求的头像右下状态点没加回来');
  ok(/body\.hub-offline\[data-view="card"\] #card #cardAvatar \.av-dot/.test(css), '状态点没跟随中枢离线换色');
  ok(/for \(const id of \['dotImg', 'cardAvatarImg'(?:, 'chatPeerAvatarImg')?\]\)/.test(app), '图标事件没同步到头像');
  ok(/getElementById\('cardAvatar'\)\?\.addEventListener\('click'[\s\S]{0,120}pickIcon\(\)/.test(app), '点头像没接换图标');
  ok(/function pickIcon\(\)/.test(app) && /if \(item\.id === 'local\.pickIcon'\) \{ pickIcon\(\); return; \}/.test(app),
    '头像和「其他 → 桌面 → 换图标」没共用入口');
  ok(/sendBoth\('dot-image'/.test(mainJs), '主进程没把图标广播给独立卡片窗');
  ok(/w\.webContents\.on\('did-finish-load', \(\) => \{ sendDotImage\(\)/.test(mainJs), '晚开的面板窗没补发图标');
});

check('设置区两行：队友音量 + 其他；字号/行高滑块的数值由「其他」清单提供', () => {
  const block = html.slice(html.indexOf('id="cardSettings"'), html.indexOf('id="setOptEditor"'));
  ok((block.match(/class="cell setting"/g) ?? []).length === 2, '设置区应是两行');
  ok(/id="teamVolBtn"[^>]*class="cell setting"[\s\S]{0,400}id="cardVolRange"/.test(block),
    '队友音量行里没有内联滑块');
  ok(/id="cardVolValue"[^>]*class="v"/.test(block), '音量滑块缺数值读数');
  ok(/type="range"[^>]*min="-12"[^>]*max="12"[^>]*step="0\.5"/.test(block), '音量滑块范围/步进不对');
  ok(!/id="panelFontRange"|id="rowHeightRange"/.test(block), '字号/行高滑块没从信息卡移走');
  // 「其他」清单里两条 range-row 的规格（DOM 由 buildOtherRows 动态生成）
  ok(/mountOtherRange\(btn, v, entry\.key\)/.test(app), '其他清单没内嵌滑块');
  ok(/range\.min = isFont \? '100' : '24'/.test(app) && /range\.max = isFont \? '150' : '56'/.test(app)
    && /range\.step = isFont \? '5' : '2'/.test(app), '字号/行高滑块的范围或步进不对');
});

check('滑块接线：与详细浮层共用音量真源，且不误开详细设置', () => {
  ok(/\['teamVolRange', 'cardVolRange'\]/.test(app), '刷新时没同步两个滑块');
  ok(/\['teamVolValue', 'cardVolValue'\]/.test(app), '刷新时没同步两个读数');
  ok(/cardVolRange\?\.addEventListener\('input'/.test(app) && /cardVolRange\?\.addEventListener\('change'/.test(app),
    '内联滑块没接输入/提交');
  ok(/\['pointerdown', 'mousedown', 'click', 'wheel'\]/.test(app) &&
    /cardVolRange\?\.addEventListener\(type, \(e\) => e\.stopPropagation\(\)\)/.test(app),
    '滑块点一下会误开详细设置');
  ok(/const v = setTeamVolDb\(teamVolDb\(\)\)/.test(app), '提交音量还在依赖某一个滑块 DOM 值');
});

check('队友音量整行都能滚轮调（含标签/读数/空白）', () => {
  ok(/function stepTeamVolByWheel\(e, r\)/.test(app), '滚轮步进没抽成共用函数');
  ok(/teamVolRange'\)[^;]{0,160}stepTeamVolByWheel/.test(app), '详细浮层滑块没接滚轮');
  ok(/cardVolRange\?\.addEventListener\('wheel'[^;]{0,120}stepTeamVolByWheel/.test(app), '卡片滑块没接滚轮');
  ok(/getElementById\('teamVolBtn'\)\?\.addEventListener\('wheel'[^;]{0,120}stepTeamVolByWheel/.test(app),
    '整行没接滚轮：指针落在文字/读数上滚轮会无效');
  ok(/title="队友音量：滑块或整行滚轮都能调/.test(html), '整行滚轮没有提示文案');
});

check('子面板里不显示「跟他说」，提醒面板删掉条件按钮', () => {
  ok(!/id="memoCond"/.test(html), '提醒面板的「+ 条件」按钮没删');
  ok(!/getElementById\('memoCond'\)/.test(app), '条件按钮的点击监听没一起删');
  ok(/id="memoInput"[^>]*placeholder="[^"]*#条件/.test(html),
    '删按钮不该顺手删掉 #条件 输入语法（中枢仍能解析）');
  ok(/#card:has\([\s\S]{0,600}#memoEditor\.on[\s\S]{0,600}>\s*\.chat-fab[^}]*display:\s*none/.test(css),
    '子面板打开时「跟他说」还从半透明盖层底下透出来');
});

check('视觉走主题令牌，主按钮带脉冲', () => {
  ok(/#card \{\s*width: 340px[\s\S]{0,300}border-radius: 18px/.test(css), '卡片没换成设计稿圆角');
  ok(/\.corner-ticks::before[\s\S]{0,200}border-color: var\(--glow\)/.test(css), '四角准星没走令牌');
  ok(/\.tech-grid-bg \{[\s\S]{0,300}rgba\(var\(--accent-rgb\)/.test(css), '网格底纹写死了颜色');
  ok(/#cardVolRange::-webkit-slider-thumb[\s\S]{0,300}var\(--glow\)/.test(css), '音量滑块拇指没走主题色');
  ok(/#otherList \.range-input::-webkit-slider-thumb[\s\S]{0,300}var\(--glow\)/.test(css), '字号滑块拇指没走主题色');
  ok(/@keyframes hudPulse/.test(css) && /#card \.chat-fab \{[\s\S]{0,400}animation: hudPulse/.test(css),
    '底部主按钮没有设计稿那种脉冲');
  ok(/#card \.chat-fab \{[\s\S]{0,500}rgba\(var\(--ok-rgb/.test(css), '主按钮没走成功色令牌');
});

const failed = results.filter((r) => !r.ok);
for (const r of results) console.log(`${r.ok ? 'ok  ' : 'FAIL'} ${r.name}${r.error ? `\n  ${r.error}` : ''}`);
console.log(`card-hud-layout: ${results.length - failed.length}/${results.length} 通过`);
if (failed.length) process.exitCode = 1;
