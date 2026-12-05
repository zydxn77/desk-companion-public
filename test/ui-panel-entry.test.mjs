import { readAppSource } from './_app-source.mjs';
// 9 项诉求第 5 项（2026-11-28 最终落点）：
// 七行状态面板 + 径向盘花瓣都做成同款行 → 塞进信息卡「其他」浮层；右键圆标只开卡；绿泡只显示中枢状态。
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const html = readFileSync(path.join(ROOT, 'shell/ui/index.html'), 'utf8');
const css = readFileSync(path.join(ROOT, 'shell/ui/style.css'), 'utf8');
const app = readAppSource();
const preload = readFileSync(path.join(ROOT, 'shell/preload.cjs'), 'utf8');
const mainJs = readFileSync(path.join(ROOT, 'shell/main.js'), 'utf8');

const results = [];
async function check(name, fn) {
  try { await fn(); results.push({ ok: true, name }); }
  catch (err) { results.push({ ok: false, name, error: String(err?.stack ?? err) }); }
}
const ok = (c, w) => { if (!c) throw new Error(w); };

await check('状态面板落在信息卡「其他」浮层：同类合并后三行状态、紧凑两列', () => {
  ok(/<div id="otherEditor">/.test(html), '信息卡缺「其他」浮层');
  ok(/<div id="otherList"><\/div>/.test(html), '「其他」浮层缺列表容器');
  for (const label of ['权限', '今日会话', '主题']) {
    ok(new RegExp(`label: '${label}'`).test(app), `OTHER_ROWS 缺 ${label}`);
  }
  ok(/QQ通路→QQ/.test(app) && /TTS 音色 2026-12-03 提到「其他」一级/.test(app), '同类合并说明丢了');
  ok(/权限合一/.test(app) && /label: '文件权限'/.test(app), '权限行没与信息卡合一，或文件权限没拆成独立行');
  ok(/15 项 ›/.test(html), '「其他」入口项数没算上名字行');
  const otherCss = css.slice(css.indexOf('#otherEditor {'), css.indexOf('#otherEditor.on'));
  // 2026-12-02：为了跟随雾蓝/薄荷浅主题，底色改成面板令牌；赛博下仍是深色半透明观感。
  ok(/background: linear-gradient\(160deg, var\(--panel-solid-a\), var\(--panel-solid-b\)\)/.test(otherCss),
    '浮层底色没走主题令牌');
  ok(/backdrop-filter: blur/.test(otherCss), '浮层缺毛玻璃');
  const rowCss = css.slice(css.indexOf('#otherList button, #petalActionList button'), css.indexOf('#otherList button:hover'));
  ok(/justify-content: space-between/.test(rowCss) && /flex: 0 0 var\(--list-row-h\)/.test(rowCss), '行不是紧凑左标签右值');
  ok(/#otherList button \.v, #petalActionList button \.v \{[\s\S]{0,220}text-align: right/.test(css), '右侧值没右对齐');
  ok(!/id="ringStatus"/.test(html), '桌面中央的独立状态面板还没撤掉');
  ok(!/renderRingStatus/.test(app), '独立面板的渲染逻辑还留着');
});

await check('状态与菜单花瓣合并成一张连续清单：取消分组标题、按功能交错排序', () => {
  ok(/<div id="petalActionList" hidden><\/div>/.test(html), '「其他」浮层缺动作列表容器');
  ok(!/id="petalList"/.test(html), '花瓣还单独成组，没并进同一张清单');
  ok(!/other-section|菜单<\/div>/.test(html), '「菜单」分组标题还在');
  ok(/id="otherTitle"/.test(html), '缺切花瓣时改标题的元素');
  ok(/const OTHER_ROW_ORDER = \[/.test(app) && /'status:permission'/.test(app) && /'petal:QQ'/.test(app) && /'petal:声音'/.test(app),
    '没有统一交错排序表');
  ok(/function buildOtherRows\(\)/.test(app) && /PETALS\.map\(\(p\) =>/.test(app), '花瓣行没从 PETALS 生成');
  ok(/function updateOtherEditor\(\) \{\s*buildOtherRows\(\);/.test(app), '改菜单时没有原地重建统一清单');
  ok(/mergedItems\(btn\.dataset\.petal\)/.test(app), '花瓣行的项数没接 mergedItems');
  ok(/btn\.dataset\.petal = entry\.key/.test(app) && /other-petal/.test(app), '花瓣行没打上同款清单标记');
  // 统一无「·」前缀：截图里花瓣行有点、状态行没有，混排不齐。左标签一律不加任何前缀。
  ok(!/#otherList button\.other-petal \.k::before/.test(css) && !/content:\s*["']·\s*["']/.test(css),
    '清单左标签还有「·」前缀，状态行/花瓣行不齐');
  ok(/k\.textContent = entry\.label/.test(app) && !/k\.textContent = ['"]·/.test(app), 'JS 也没在左标签前补前缀');
  ok(/function openPetalActions\(petalId\)/.test(app), '缺点花瓣展开动作的函数');
  ok(/function showOtherMainView\(\)/.test(app) && /function otherBack\(\)/.test(app), '缺返回/回主视图导航');
  ok(/if \(item\.kind === 'S'\)/.test(app), '状态项没单独处理（会误当动作发出去）');
  ok(/selectItem\(item\)/.test(app), '动作项没复用原菜单执行链');
  ok(/activePetalId/.test(app) && /petalItemsKey/.test(app), '菜单变化时没有重建已展开的动作列表');
  ok(/flex: 0 0 40%/.test(css), '右侧值列宽没统一');
});

await check('数据接现成指标：桌面权限=fullAccess、今日会话=qq.today，实时刷新', () => {
  const seg = app.slice(app.indexOf('function otherValue'), app.indexOf('function updateOtherEditor'));
  ok(seg.includes("'fullAccess'"), '桌面权限没读 fullAccess');
  ok(seg.includes("'qq.today'"), '今日会话没读 qq.today');
  ok(seg.includes("'voice.engine'") && seg.includes("'voice.tone'"), '语音引擎/TTS 音色没接指标');
  ok(seg.includes("'qq.route'") && seg.includes("'files.mode'"), 'QQ 通路/文件权限没接指标');
  ok(/THEME_NAME\[document\.body\.dataset\.theme\]/.test(seg), '主题没跟着 data-theme 走');
  ok(/api\.onShowOther\?\.\(\(\) =>[\s\S]{0,260}updateOtherEditor\(\)/.test(app), '展开时没刷新七行值');
});

await check('右键：收起态右键圆标本体 → 只开信息卡，不展开「其他」', () => {
  const from = app.indexOf("window.addEventListener('contextmenu'");
  const cm = app.slice(from, app.indexOf("window.addEventListener('pointerdown'", from));
  const tail = cm.slice(cm.indexOf('收起态：右键'));
  ok(/api\.panelToggle\?\.\('card'\)/.test(tail), '右键圆标没切换独立卡片窗');
  ok(!tail.includes('api.panelOpenOther?.()'), '右键还在自动展开「其他」');
  ok(!/openRing\(\)/.test(tail), '右键圆标还在开径向盘');
  ok(/inRect\(rect, e\.clientX, e\.clientY, 3\)/.test(tail), '右键丢了圆标本体命中约束');
  ok(/closeRing\(\)/.test(tail), '右键出面板前没收旧盘');
  const toggle = cm.slice(cm.indexOf('// 独立卡片窗里右键'), cm.indexOf('// 聊天 / 记忆 / 备忘编辑器'));
  ok(/if \(cardOpen\) \{[\s\S]{0,180}api\.panelClose\?\.\('card'\);[\s\S]{0,40}return;/.test(toggle),
    '卡片窗里右键没有关掉整个卡片窗');
  ok(!/openRing\(\)/.test(toggle), '卡片开着右键还在开径向盘');
  ok(/ipcMain\.on\('panel:close', \(event, kindArg\)/.test(mainJs) && /PANEL_SIZES\[asked\]/.test(mainJs),
    '主进程 panel:close 没支持按 kind 关指定面板（聊天窗会叠在卡片上）');
});

await check('信息卡常亮 + 卡头 ×：不做透明度显隐，关闭只走按钮/右键', () => {
  const cardCss = css.slice(css.indexOf('#card.on {'), css.indexOf('#cardHead {'));
  ok(/#card\.on \{ opacity: 1;/.test(cardCss), '信息卡开出后不是常亮');
  ok(/pointer-events: auto/.test(cardCss), '卡片丢了命中');
  ok(!/card-hovered/.test(css) && !/card-hovered/.test(app), '还留着 hover 显隐类');
  ok(!/function setCardHover/.test(app) && !/refreshCardHover/.test(app) && !/lastCursorPoint/.test(app),
    '悬停显隐逻辑没清干净');
  const cursor = app.slice(app.indexOf('api.onCursorPoint?.('), app.indexOf('function beginDrag'));
  ok(/setInteractive\(inside\)/.test(cursor) && !/refreshCardHover/.test(cursor), '光标轮询只该管穿透');
  // 卡头 ×：只收卡、不退出
  ok(/<button id="cardClose"/.test(html) && /关闭信息卡/.test(html), '卡头缺关闭按钮');
  ok(/getElementById\('cardClose'\)/.test(app) && /api\.panelClose\?\.\('card'\)/.test(app), '× 没接关闭逻辑');
  const closeBtn = app.slice(app.indexOf('// 卡头 ×'), app.indexOf("document.getElementById('cardExit')"));
  ok(/VIEW === 'card'/.test(closeBtn) && /closeCard\(\)/.test(closeBtn), '× 没区分独立窗/主窗');
  ok(!/api\.quit\(\)/.test(closeBtn), '× 误接到退出程序');
  const cardCtx = app.slice(app.indexOf("window.addEventListener('contextmenu'"), app.indexOf("window.addEventListener('contextmenu'") + 1800);
  ok(/VIEW !== 'main' && hasTextSelection\(\)/.test(cardCtx), '划词右键保护丢了');
  ok(/VIEW === 'card'\) \{\s*api\.panelClose\?\.\('card'\)/.test(cardCtx),
    '信息卡右键没恢复收起（22:57 用户要求：输入栏例外，其余区域右键收回）');
  // 卡片窗仍是透明窗：避免任何淡入/切换瞬间露出窗口底板
  const panelWin = mainJs.slice(mainJs.indexOf('function createPanelWindow'), mainJs.indexOf('// 2026-11-20：面板被拉成全屏'));
  ok(/transparent: kind === 'card'/.test(panelWin), '卡片窗不是透明窗');
  ok(/backgroundColor: kind === 'card' \? '#00000000'/ .test(panelWin), '卡片窗底板不是全透明');
});

await check('兼容通道保留：主窗 → 主进程 → 卡片窗展开「其他」（自检用，右键不走）', () => {
  ok(/panelOpenOther: \(\) => ipcRenderer\.send\('panel:open-other'\)/.test(preload), 'preload 没暴露展开通道');
  ok(/onShowOther: \(cb\) =>/.test(preload) && /ipcRenderer\.on\('card:show-other'/.test(preload), 'preload 没暴露接收端');
  ok(/ipcMain\.on\('panel:open-other'/.test(mainJs), '主进程没转这条信号');
  ok(/showPanel\('card'\)/.test(mainJs), '没开信息卡窗');
  ok(/w\.webContents\.send\('card:show-other'\)/.test(mainJs), '没把信号送到卡片窗');
  ok(/once\('did-finish-load'/.test(mainJs), '没等卡片窗加载完就发信号');
});

await check('径向盘不再另画状态面板（保留花瓣盘渲染供自检）', () => {
  ok(/function drawRing\(\)/.test(app) && /ringSectors\.textContent = ''/.test(app), '花瓣盘渲染没了');
  ok(/function openRing\(\)/.test(app), 'openRing 不该再带视图参数');
  ok(!/ringView/.test(app), '双视图状态机还没撤干净');
  ok(!/ringStatusMenu|ringStatusCard/.test(html), '桌面中央面板的按钮没撤干净');
});

await check('绿泡：缩到 10px，随中枢状态变色，点击打开星图', () => {
  ok(/<span id="hubBadge" hidden>/.test(html), '缺状态徽标元素');
  // 真机走查发现：title="中枢状态" 会让鼠标悬停弹出原生白底 tooltip，
  // 和「只变色不弹提示」冲突 —— 绿泡按钮不能有 title。
  const bubbleTag = html.slice(html.indexOf('<button id="cardBubble"'), html.indexOf('<span id="hubBadge"'));
  ok(!/\stitle=/.test(bubbleTag), '绿泡还带 title，悬停会弹原生提示');
  const bubbleCss = css.slice(css.indexOf('#cardBubble {'), css.indexOf('#cardBubble:hover'));
  ok(/width:\s*10px/.test(bubbleCss) && /height:\s*10px/.test(bubbleCss), '状态泡没缩到 10px');
  ok(!/#cardBubble \{ display: none !important/.test(css), '桌面圆标右下绿泡被误藏');
  ok(/body\.hub-offline #cardBubble/.test(css) && /body\.hub-connecting #cardBubble/.test(css), '断开/连接中没有换色');
  const status = app.slice(app.indexOf('function renderStatus'), app.indexOf('function setMode'));
  ok(/classList\.toggle\('hub-offline'/.test(status), 'renderStatus 没挂离线状态');
  ok(/setTextIfChanged\(document\.getElementById\('hubBadge'\)/.test(status), '状态徽标没跟着 hubState 更新');
  const bubbleJs = app.slice(app.indexOf('// 圆标右下小泡'), app.indexOf('// —— 径向盘 ——'));
  ok(!/badge\.hidden = !badge\.hidden/.test(bubbleJs), '绿泡点击还在弹徽标提示');
  ok(!/flash\(/.test(bubbleJs) && !/api\.panelToggle\?\.\('card'\)/.test(bubbleJs), '绿泡点击还在弹提示或开信息卡');
  ok(/api\.panelToggle\?\.\('brain'\)/.test(bubbleJs), '绿泡点击没有切换运行状态星图（再点一次要能关）');
  ok(/hub-offline/.test(app) && /hub-connecting/.test(app), '绿泡没随中枢状态变色');
  const badgeCss = css.slice(css.indexOf('#hubBadge {'), css.indexOf('@keyframes spin'));
  ok(!/animation\s*:/.test(badgeCss), '状态徽标不能做循环动画');
});

await check('高频 metric 按 id 过滤「其他」刷新，不再每条事件都重建', () => {
  const seg = app.slice(app.indexOf('function applyEvent'), app.indexOf('api.onSnapshot'));
  ok(/if \(e\.type !== 'metric' \|\| otherMetricTouched\(e\.payload\?\.id\)\) updateOtherEditor\(\)/.test(seg),
    'applyEvent 仍在每条 metric 上都刷「其他」浮层');
  ok(/const OTHER_METRIC_KEYS = new Set\(\[/.test(app) && /'qq\.today'/.test(app) && /'files\.mode'/.test(app),
    '缺少七行指标白名单');
  ok(/item\.metricId\) otherItemMetricIds\.add\(item\.metricId\)/.test(app),
    '菜单状态项的 metricId 没并入过滤集合');
});

await check('花瓣动作里的「退出」必须过主题化确认，不静默退出', () => {
  const sel = app.slice(app.indexOf('async function selectItem'), app.indexOf("if (item.id === 'local.editor')"));
  ok(/if \(item\.id === 'local\.quit'\)/.test(sel), 'selectItem 里没有 local.quit 分支');
  ok(/askConfirm\([^)]*退出桌面灵溪[\s\S]{0,180}api\.quit\(\)/.test(sel),
    '退出必须先 askConfirm 再 quit，不能一条 api.quit() 直接走');
  ok(/danger:\s*true/.test(sel), '退出确认要按危险动作样式渲染');
});

await check('盖住整张卡的二级浮层必须抬层级，否则底下信息面板会透上来', () => {
  for (const id of ['memoEditor', 'audioOutEditor', 'setOptEditor', 'otherEditor']) {
    const start = css.indexOf(`#${id} {`);
    ok(start >= 0, `CSS 缺 #${id}`);
    const block = css.slice(start, css.indexOf('}', start));
    ok(/z-index:\s*5\b/.test(block), `#${id} 缺 z-index:5，DOM 中排在后面的行会画到它上面`);
  }
  // 这两个浮层在 index.html 里排在 cardSettings 之前，尤其依赖 z-index
  ok(html.indexOf('id="audioOutEditor"') < html.indexOf('id="cardSettings"'),
    'audioOutEditor 与 cardSettings 的 DOM 顺序变了，需重新核对层级');
});

await check('「其他」常用项常驻 + 其余分类收起、点击进二级新面板（2026-12-04 三次反馈）', () => {
  ok(/const OTHER_FREQUENT = \[/.test(app) && /'voiceTone'/.test(app) && /'panelFont'/.test(app) && /'rowHeight'/.test(app),
    '常用组没把音色/字号/行高常驻');
  ok(/const OTHER_GROUPS = \[/.test(app), '缺分类归纳配置');
  for (const g of ['外观与名字', '声音与对话', '小工具', '系统与 QQ', '她的菜单']) {
    ok(new RegExp(`label: '${g}'`).test(app), `缺分类「${g}」`);
  }
  ok(!/otherOpenGroups/.test(app) && !/other-group-body/.test(app), '还留着就地抽屉的折叠状态/容器');
  // 常用行直接进主视图 list
  const seg = app.slice(app.indexOf('function buildOtherRows()'), app.indexOf('// 2026-12-04：点分类头进二级面板'));
  ok(/OTHER_FREQUENT\.includes\(entry\.key\)\) list\.appendChild\(makeOtherRow\(entry\)\)/.test(seg), '常用行没平铺');
  // 分类只留一行 button + 项数，点开走 openOtherGroup（新面板）
  ok(/head\.className = 'other-group-head'/.test(seg) && /head\.dataset\.group = g\.id/.test(seg), '分类没做成收起行');
  ok(/head\.addEventListener\('click'[\s\S]{0,120}openOtherGroup\(g\.id\)/.test(seg), '分类头没挂点击进新面板');
  ok(/cnt\.textContent = `\$\{members\.length\} ›`/.test(seg), '分类行没显示项数和进入箭头');
  // 二级面板函数：复用 petalActionList + makeOtherRow 渲染每项。
  // 2026-12-05：列表里的「‹ 返回」按钮已去掉（头部有「右键返回」提示，那行纯占位置）。
  ok(/function openOtherGroup\(groupId\)/.test(app), '缺点分类进二级面板的函数');
  const sub = app.slice(app.indexOf('function openOtherGroup'), app.indexOf('function showOtherMainView'));
  ok(/petalActionList/.test(sub) && !/petal-back/.test(sub), '新面板没复用二级容器 / 返回行没去掉');
  ok(/makeOtherRow\(entry\)/.test(sub), '新面板没复用标准行渲染');
  ok(/activeOtherGroup = g\.id/.test(sub), '没记住当前打开的分组');
  ok(/activeOtherGroup = ''/.test(app.slice(app.indexOf('function showOtherMainView'), app.indexOf('function otherBack'))),
    '返回主视图没清掉分组状态');
  ok(/#otherList button\.other-group-head/.test(css), '分类收起行缺样式');
  ok(!/other-group-head:hover/.test(css), '分类头还留着旧的可点外观钩子');
});

const failed = results.filter((r) => !r.ok);
for (const r of results) console.log(`${r.ok ? '✓' : '✗'} ${r.name}${r.error ? `\n    ${r.error.split('\n')[0]}` : ''}`);
console.log(`\n${results.length - failed.length}/${results.length} 通过`);
process.exit(failed.length ? 1 : 0);
