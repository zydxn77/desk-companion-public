import { readAppSource } from './_app-source.mjs';
// 2026-11-25：赛博 HUD 主题（新默认、全应用换肤、退出按钮可点、CSS 图标）
import { readFileSync } from 'node:fs';
import path from 'node:path';

const results = [];
async function check(name, fn) {
  try { await fn(); results.push({ ok: true, name }); }
  catch (err) { results.push({ ok: false, name, error: String(err?.stack ?? err) }); }
}
const ok = (c, w) => { if (!c) throw new Error(w); };

const read = (p) => readFileSync(path.resolve(p), 'utf8');
const app = readAppSource();
const main = read('shell/main.js');
const html = read('shell/ui/index.html');
const css = read('shell/ui/style.css');
const mediaJs = read('shell/ui/media.js');
const mediaHtml = read('shell/ui/media.html');
const quick = read('shell/ui/quick-input.html');

await check('主题注册：前端与主进程都有赛博，且设为默认', () => {
  ok(/const THEMES = \['cyber',/.test(app), '前端 THEMES 缺 cyber');
  ok(/cyber: '赛博'/.test(app), '前端主题名缺「赛博」');
  ok(/const DEFAULT_THEME = 'cyber'/.test(app), '前端没设赛博默认');
  ok(/applyTheme\(DEFAULT_THEME\)/.test(app), 'initTheme 没用新默认');
  ok(/const THEMES = \['cyber',/.test(main), '主进程 THEMES 缺 cyber');
  ok(/const DEFAULT_THEME = 'cyber'/.test(main), '主进程没设赛博默认');
  ok(/cyberMigrated/.test(main), '老存档没有一次性迁移');
  ok(/THEMES\.includes\(ap\?\.theme\) \? ap\.theme : DEFAULT_THEME/.test(main), '播放面板主题没跟着新默认走');
});

await check('红色退出按钮：存在且直接退出程序', () => {
  ok(/id="cardExit"[\s\S]{0,900}>退出<\/span>/.test(html), '卡片头部缺退出按钮');
  ok(/getElementById\('cardExit'\)\?\.addEventListener\('click'/.test(app), '退出按钮没接点击');
  const seg = app.slice(app.indexOf("getElementById('cardExit')"), app.indexOf('// —— 径向盘 ——'));
  ok(/api\.quit\(\)/.test(seg), '红色退出没调 api.quit');
  ok(!/closeCard\(\)/.test(seg), '红色退出还在收卡片而不是退出程序');
  // 2026-11-25 复核修：退出按钮改成所有主题都可见（以前只有赛博放它出来，切皮肤就找不到出口）
  ok(/body\[data-view="card"\] #card #cardHeadBtns button \{[^}]*display: inline-flex/.test(css), '非赛博主题没显示退出按钮');
  ok(/body\[data-theme="cyber"\] #cardExit/.test(css), '赛博主题没给退出按钮配色');
});

await check('赛博令牌与信息卡圆角（2026-12-02 用户截图定：去掉四角括号）', () => {
  ok(/body\[data-theme="cyber"\] \{/.test(css), '缺赛博令牌块');
  ok(/--accent-rgb: 53, 224, 240/.test(css), '主色不是设计稿青色');
  ok(/--ok: #46f2a8/.test(css) && /--bad: #ff6a4d/.test(css), '状态色没对齐设计稿');
  // 卡片本体改成圆角 + 青描边，不再有直角括号。
  ok(/body\[data-theme="cyber"\] #card \{[\s\S]{0,200}border-radius: 10px/.test(css), '卡片没改成圆角');
  ok(!/body\[data-theme="cyber"\] #card::before/.test(css) && !/body\[data-theme="cyber"\] #card::after/.test(css),
    '卡片还留着四角括号（直角感来源）');
  // 状态网格仍有角标。
  ok(/#cardGrid::before/.test(css) && /#cardGrid::after/.test(css), '状态网格没角标');
});

await check('CSS 画的图标 / 箭头 / 底部按钮（波形已按用户要求删掉）', () => {
  for (const k of ['brain.model', 'qq', 'last']) {
    ok(new RegExp(`\\[data-k="${k}"\\] \\.v::before`).test(css), `状态 ${k} 缺 CSS 图标`);
  }
  ok(!/data-k="voice\.impl"[^\n]*::before/.test(css), '语音状态行还有波形图标');
  ok(!/#memoBar::after/.test(css), '提醒条右侧还有波形');
  // 2026-12-02：底部主按钮改成「单个前置圆点」（设计稿同款），只有 ::before；
  // 旧断言防的是「两侧波形」（必须 before+after 成对），故只禁 ::after 即可。
  ok(!/#card \.chat-fab::after/.test(css), '底部按钮两侧还有波形');
  ok(/#card \.chat-fab::before \{[\s\S]*?width: 7px; height: 7px; border-radius: 50%/.test(css),
    '底部主按钮缺设计稿同款的前置圆点');
  ok(/\.cell\.setting \.v::before \{ content: "»»» "/.test(css), '设置行缺 >>> 箭头');
  ok(/radial-gradient\(circle at 50% 0%, rgba\(70,242,168/.test(css), '底部按钮不是绿色发光胶囊');
});

await check('卡片头部只有一个红色退出按钮', () => {
  ok((html.match(/>退出<\/span>/g) ?? []).length === 1, 'HTML 里有多个「退出」按钮');
  ok(!/className = 'quitbtn'/.test(app) && !/textContent = '退出'/.test(app), 'renderCard 还在动态塞灰色退出');
  ok(/body\[data-view="card"\] #card #cardHeadBtns button \{[^}]*display: inline-flex/.test(css)
    && /body\[data-theme="cyber"\] #cardExit/.test(css), '红色退出按钮应在所有主题可见');
});

await check('绿泡显示中枢状态并点开星图 / 左键开输入框 / 贴边每步复核', () => {
  ok(/<div id="dot">[\s\S]{0,400}id="cardBubble"/.test(html), '圆标里缺右下状态泡');
  ok(/#cardBubble \{[\s\S]{0,260}70,242,168/.test(css), '绿泡不是绿色发光样式');
  ok(/body\.mode-ring #cardBubble, body\.dock-pill #cardBubble,[\s\S]{0,80}display: none;/.test(css), '径向盘/胶囊态没藏起状态泡');
  const bubbleSeg = app.slice(app.indexOf('// 圆标右下小泡'), app.indexOf('// —— 径向盘 ——'));
  ok(/onBubbleAt\(e\.clientX, e\.clientY\)/.test(app), '绿泡没纳入命中判定（会被窗口穿透吃掉）');
  ok(!/badge\.hidden = !badge\.hidden/.test(bubbleSeg) && !/flash\(/.test(bubbleSeg), '绿泡点击还在弹提示/徽标');
  ok(!/api\.panelToggle\?\.\('card'\)/.test(bubbleSeg), '绿泡还在开信息卡（已改到盘入口/右键）');
  ok(/api\.panelToggle\?\.\('brain'\)/.test(bubbleSeg), '绿泡没接上星图开关（再点一次要能关）');
  ok(/handle\.addEventListener\('pointerup', finishChipDrag\)/.test(app) &&
    /const finishChipDrag[\s\S]{0,240}e\.stopPropagation\(\)/.test(app),
    '绿泡没拦住 pointerup，会误触发圆标左键');
  const clickSeg = app.slice(app.indexOf('// 2026-12-03：左键点圆标头像'), app.indexOf('// 2026-12-03：左键点圆标头像') + 900);
  ok(/api\.panelToggle\?\.\('chat'\)/.test(clickSeg) && !/pickIcon\(\);/.test(clickSeg),
    '左键圆标没改成只切换「跟他说」独立子面板');
  ok(!/api\.quickInput\?\.\('show'\)/.test(clickSeg), '左键还在无条件 show 输入框');
  // 2026-12-04：点圆标不再主动关信息卡 —— 否则用户点桌面图标时信息面板会凭空消失。
  ok(!/api\.panelClose\?\.\('card'\)/.test(clickSeg), '左键还在主动关信息卡');
  const dragSeg = app.slice(app.indexOf('function endDrag'), app.indexOf('function restartIdleTimer'));
  ok(/cancelAnimationFrame\(dragRaf\)/.test(dragSeg), '松手前没冲掉未发送的位移');
  // 2026-11-25 二次修：mousemove 的 dragging 分支必须置位 moved，否则 endDrag 里
  // `reason === 'pointerup' && moved` 永远为假 —— 拖到边缘也不发 drag-end，图标就不吸附了。
  const moveSeg = app.slice(app.indexOf("window.addEventListener('mousemove'"), app.indexOf("document.addEventListener('mouseleave'"));
  ok(/if \(dragging\) \{[\s\S]{0,400}moved = true/.test(moveSeg), '拖动分支没置位 moved，真拖放不会上报 drag-end');
  ok(/Math\.hypot\(e\.screenX - downAt\.sx, e\.screenY - downAt\.sy\)/.test(moveSeg), '拖动位移应按屏幕坐标算（clientX 相对窗口不动）');
  ok(/downAt = \{ x: e\.clientX, y: e\.clientY, sx: e\.screenX, sy: e\.screenY \}/.test(app), 'pointerdown 没记下按下的屏幕坐标');
  // 2026-11-25 复核修：贴边阈值与「未吸附中心」一起挪进 edge-dock.js（可单测），
  // 主进程只调用 dragStep —— 旧的「每帧用已吸附位置重算」会粘住，别再回去。
  // 2026-12-04：源码里 dragStep 的参数是换行写的，原来的单行正则永远匹配不到。
  ok(/dragStep\(\{\s*free: dragFree/.test(main), '拖动没走 dragStep（未吸附中心累加），贴边会粘住');
  ok(/dragSnapSide = step\.side/.test(main), '拖动中没每步核对最近边');
  const endSeg = main.slice(main.indexOf("ipcMain.on('drag-end'"), main.indexOf("ipcMain.on('dock:expand'"));
  ok(/resolveDockSideOnDragEnd\(/.test(endSeg) && /snappedSide: dragSnapSide/.test(endSeg), '松手没用最后复核的贴边方向');
});

await check('径向盘收回不跳：环态与折叠态圆标定位一致', () => {
  // 精确匹配 #dot 本体，别把后来加的 #dotQuick 规则误当成圆标定位
  const ringRule = css.match(/body\.mode-ring #dot(?=[ ,{])[^\n]*/)?.[0] ?? '';
  ok(/left: 50%/.test(ringRule) && /margin-left: -32px/.test(ringRule), '环态圆标没用居中定位');
  const folded = css.match(/body\.mode-collapsed #dot, body\.mode-collapsed #hint \{[\s\S]*?\}/)?.[0] ?? '';
  ok(/left: 50%/.test(folded) && /margin-left: -32px/.test(folded), '折叠态圆心不是 50% + -32');
  ok(!/mode-ring #dot[^\n]*left: 318px/.test(css), '环态还在写死 left:318px（会导致收盘横跳）');
});

await check('子窗口同步换肤：播放面板 + 快捷栏', () => {
  ok(/\['cyber', 'mist', 'mint', 'slate', 'blush'\]\.includes/.test(mediaJs), '播放面板不认五套主题');
  ok(/body\[data-theme="cyber"\]/.test(mediaHtml), '播放面板缺赛博样式');
  ok(/#021019/.test(quick) && /rgba\(var\(--qi-accent\)/.test(quick), '快捷栏没走主题变量（赛博色应为默认）');
  ok(/body\[data-theme="mist"\]/.test(quick) && /body\[data-theme="mint"\]/.test(quick)
    && /body\[data-theme="slate"\]/.test(quick) && /body\[data-theme="blush"\]/.test(quick),
    '快捷栏没覆盖四套浅色主题');
  ok(/api\.getTheme\?\.\(\)\.then\(applyTheme\)/.test(quick) && /api\.onTheme\?\.\(applyTheme\)/.test(quick), '快捷栏没跟主壳同步换肤');
});

await check('卡片不再重复显示回复预览（底部状态栏已有）', () => {
  ok(!/id="cardChatReply"/.test(html), 'index.html 里还有 #cardChatReply');
  ok(!/cardChatReply/.test(css), 'CSS 里还有 #cardChatReply 样式');
  ok(!/getElementById\('cardChatReply'\)/.test(app), 'app.js 还在往回复预览里写内容');
});

await check('面板位置重启不丢：同步落盘 + 关窗/退出兜底保存', () => {
  const saveSeg = main.slice(main.indexOf('function savePanelPos'), main.indexOf('function saveAllPanelPosSoon'));
  ok(/writeFileSync\(path\.join\(app\.getPath\('userData'\), 'panel-pos\.json'\)/.test(saveSeg), '面板位置还在异步写，退出会丢');
  const createSeg = main.slice(main.indexOf('function createPanelWindow'), main.indexOf('// 2026-11-20：面板被拉成全屏'));
  ok(/w\.on\('close', \(\) => savePanelPos\(kind\)\)/.test(createSeg), '关窗时没兜底保存位置');
  ok(/savePanelPos\(key\);/.test(main.slice(main.indexOf('function showPanel'), main.indexOf('function panelKindOf'))), 'showPanel 夹完位置没写回去');
  ok(/before-quit[\s\S]{0,200}saveAllPanelPosNow\(\)/.test(main), '退出前没兜底保存所有面板位置');
});

await check('开关启用态统一：两排同款发光描边，权限·全走黄光（2026-12-02）', () => {
  // 下排开关 + 上排 tgl 必须共用一套发光描边；2026-12-02 对话框入口已撤掉
  const at = css.indexOf('#cardChatRow #cardChatSpeak.on,');
  const lower = at < 0 ? '' : css.slice(at, css.indexOf('\n}', at) + 2);
  for (const sel of ['#cardChatSpeak.on', '#cardTeamBtn.on']) {
    ok(lower.includes(sel), `下排启用态漏了 ${sel}`);
  }
  ok(!/#cardChatRow #cardDialogueBtn/.test(css), '信息卡对话框按钮的样式没清干净');
  ok(/font-weight: 700/.test(lower) && /text-shadow: 0 0 10px rgba\(var\(--accent-rgb\)/.test(lower)
    && /box-shadow: 0 0 0 1px rgba\(var\(--accent-rgb\)/.test(lower), '下排启用态不是同款发光描边');
  ok(!/background: rgba\(var\(--accent-rgb\), \.9\)/.test(css), '还有旧实心填充样式没清掉');

  const tgl = css.match(/#cardToggles \.tgl\.on \{[\s\S]*?\n\}/)?.[0] ?? '';
  ok(/font-weight: 700/.test(tgl) && /text-shadow: 0 0 10px rgba\(var\(--accent-rgb\)/.test(tgl), '上排 tgl 启用态没跟上同款发光');

  // 权限·全：黄字 + 黄光，且 .warn 必须排在 .on 之后才不被青色盖掉
  const warn = css.match(/#cardToggles \.tgl\.on\.warn \{[\s\S]*?\n\}/)?.[0] ?? '';
  ok(/color: var\(--warn\)/.test(warn), '权限·全文字不是黄色');
  ok(/text-shadow: 0 0 10px rgba\(var\(--warn-rgb\)/.test(warn)
    && /box-shadow: 0 0 0 1px rgba\(var\(--warn-rgb\)/.test(warn), '权限·全发光不是黄色系');
  ok(css.indexOf('#cardToggles .tgl.on.warn') > css.indexOf('#cardToggles .tgl.on {'), '.warn 排在 .on 前面会被青色盖掉');

  // cyber 覆盖块也必须跟着统一，且权限·全在 cyber 下仍是黄光
  const cyber = css.match(/body\[data-theme="cyber"\] #cardToggles \.tgl\.on \{[\s\S]*?\n\}/)?.[0] ?? '';
  ok(/text-shadow: 0 0 10px rgba\(53,224,240/.test(cyber), 'cyber 下上排没同步发光描边');
  const cyberWarn = css.match(/body\[data-theme="cyber"\] #cardToggles \.tgl\.on\.warn \{[\s\S]*?\n\}/)?.[0] ?? '';
  ok(/rgba\(var\(--warn-rgb\)/.test(cyberWarn), 'cyber 下权限·全没走黄光');
});

// 2026-12-02：从设计稿搬来的两条「不靠颜色」改进，且必须跟随主题换色
await check('开启态非颜色标识：竖条用 currentColor，覆盖两排开关', () => {
  const before = css.match(/#cardChatRow #cardChatSpeak\.on::before[\s\S]*?\n\}/)?.[0] ?? '';
  ok(/content:\s*''/.test(before), '下排开关没有 ::before 竖条');
  ok(/background:\s*currentColor/.test(before), '竖条没用 currentColor，切主题会串色');
  ok(/#cardChatRow #cardTeamBtn\.on::before/.test(before), '下排开关没都挂上竖条');
  ok(/#cardToggles \.tgl\.on::before/.test(before), '上排 tgl 没挂竖条');
});

await check('退出按钮常驻红框：灰底红字红边框，走 bad 令牌跟随换色', () => {
  const base = css.match(/#cardExit \{[\s\S]*?\n\}/)?.[0] ?? '';
  ok(/color:\s*var\(--bad\)/.test(base), '退出按钮文字不是危险色');
  ok(/background:\s*transparent/.test(base) && /border:\s*1px solid rgba\(var\(--bad-rgb\)/.test(base),
    '退出按钮没有常驻红框');
  const hover = css.match(/#cardExit:hover \{[\s\S]*?\n\}/)?.[0] ?? '';
  ok(/color:\s*var\(--bad\)/.test(hover) && /rgba\(var\(--bad-rgb\)/.test(hover),
    '退出悬停没走 bad 令牌，七主题换色会失效');
  const cyber = css.match(/body\[data-theme="cyber"\] #cardExit \{[\s\S]*?\n\}/)?.[0] ?? '';
  ok(/color:\s*var\(--bad\)/.test(cyber) && /border:\s*1px solid rgba\(var\(--bad-rgb\)/.test(cyber)
    && !/box-shadow:\s*0 0 10px rgba\(255/.test(cyber),
    'cyber 覆盖没跟其他主题一样常驻红框');
});

// 2026-12-02：从设计稿搬来的「发送降描边 + 输入框 focus ring」，必须走令牌跟随换肤
await check('输入行精修：发送低调态 + focus ring 都走 accent 令牌', () => {
  const focus = css.match(/#cardChatRow input:focus \{[\s\S]*?\n\}/)?.[0] ?? '';
  ok(/box-shadow: 0 0 0 2px rgba\(var\(--accent-rgb\)/.test(focus),
    '输入框 focus 没加主题色 ring，焦点不够明显');
  const send = css.match(/#cardChatRow #cardChatSend \{[\s\S]*?\n\}/)?.[0] ?? '';
  ok(/background: transparent/.test(send) && /border-color: rgba\(var\(--accent-rgb\)/.test(send),
    '发送按钮没降到低调透明态');
  ok(/#cardChatRow #cardChatSend:active \{[\s\S]*?transform: scale\(0\.97\)/.test(css),
    '发送按钮缺按下缩放反馈');
  // cyber 覆盖块也必须令牌化，不能写死青绿
  const cyberSend = css.match(/body\[data-theme="cyber"\] #cardChatRow #cardChatSend \{[\s\S]*?\n\}/)?.[0] ?? '';
  ok(/rgba\(var\(--accent-rgb\)/.test(cyberSend) && !/53,224,240/.test(cyberSend),
    'cyber 下发送按钮写死了青绿，换肤会串色');
});

// 2026-12-02：整体贴近设计稿的结构（头像/徽章/分区标题/网格卡片），全部走令牌可换肤
await check('设计稿贴合结构：头像+小绿点+分区标题+网格卡片（卡头喇叭保留为静音开关）', () => {
  ok(/id="cardAvatar"/.test(html), '设计稿头像没加回来');
  ok(/id="soundToggle"[^>]*class="head-icon-btn"[^>]*type="button"/.test(html), '卡头静音喇叭没恢复成开关');
  ok(!/id="hubChip"/.test(html) && /body\.hub-offline\[data-view="card"\] #card #cardAvatar \.av-dot/.test(css),
    '「中枢：在线」胶囊没撤掉，或小绿点没接离线状态');
  ok(!/#soundToggle \{ display: none !important/.test(css), '静音开关还被 CSS 隐藏');
  ok(/body\[data-view="card"\] #card #cardTimeBox \{[^}]*font-size: calc\(14px \* var\(--panel-font-scale/.test(css)
    && /body\[data-view="card"\] #card #cardHeadBtns #cardClose \{[^}]*font-size: calc\(23px \* var\(--panel-font-scale/.test(css)
    && /body\[data-view="card"\] #card #cardExit \{[\s\S]{0,120}font-size: calc\(14px \* var\(--panel-font-scale/.test(css),
    '时间/×/退出按钮没按截图重排后的字号');
  ok(/id="telemetryHead"/.test(html) && /id="relayHead"/.test(html), '缺遥测/代说两个分区标题');
  ok(!/relayBadge|代说通道已激活/.test(html + app), '代说角标按用户要求已撤，不该还在');
  ok(/\.csh-title/.test(css) && /\.csh-meta/.test(css), '分区标题缺样式');
  // 网格卡片化必须走令牌，不能写死青绿
  const grid = css.slice(css.indexOf('#cardGrid { grid-template-columns: 1fr 1fr;'));
  const gridBlock = grid.slice(0, grid.indexOf('/* —— 底部'));
  ok(/rgba\(var\(--accent-rgb\)/.test(gridBlock), '网格卡片底色没走 accent 令牌');
  ok(!/53,224,240/.test(gridBlock), '网格卡片写死了赛博青绿，换肤会串色');
  // 主按钮走 ok 绿令牌（设计稿同款），14 套主题都有 --ok-rgb
  const fab = css.slice(css.lastIndexOf('#card .chat-fab {'));
  ok(/rgba\(var\(--ok-rgb/.test(fab) && /color: var\(--ok/.test(fab), '底部主按钮没走 ok 绿令牌');
});

const pass = results.filter((r) => r.ok).length;
for (const r of results) if (!r.ok) console.error(`FAIL ${r.name}\n${r.error}`);
console.log(`cyber-theme: ${pass}/${results.length} 通过`);
process.exit(pass === results.length ? 0 : 1);
