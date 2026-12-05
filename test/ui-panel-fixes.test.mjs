import { readAppSource } from './_app-source.mjs';
// 2026-12-02：用户 UI 反馈的静态断言
// 1) 状态提示全量进气泡（system 标记 + 分级配色，不走打字机/口型）
// 2) 独立信息卡窗可手动拉长：卡片填满窗口，内容分区吸收多余高度，不再按内容缩回；滚动条隐藏
// 3) 运行状态星图子面板右键/Esc 关闭（划词留给复制）
// 4) 左键点圆标弹出的快捷输入栏可拖动（把手 + IPC + 记住位置）
// 5) UI toast（flash）全量转发到气泡
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => readFileSync(path.join(ROOT, p), 'utf8');
const mainJs = read('shell/main.js');
const preload = read('shell/preload.cjs');
const app = readAppSource();
const style = read('shell/ui/style.css');
const index = read('shell/ui/index.html');
const brain = read('shell/ui/brain.html');
const quickHtml = read('shell/ui/quick-input.html');
const quickPreload = read('shell/quick-input-preload.cjs');
const dlgJs = read('shell/ui/dialogue.js');
const dlgHtml = read('shell/ui/dialogue.html');

const results = [];
function check(name, fn) {
  try { fn(); results.push({ ok: true, name }); }
  catch (err) { results.push({ ok: false, name, error: String(err?.message ?? err) }); }
}
const ok = (c, w) => { if (!c) throw new Error(w); };

check('① 状态提示全量转发到气泡（去白名单 + 统一出口 + 分级配色）', () => {
  const fn = mainJs.slice(mainJs.indexOf('function bubbleSystem'), mainJs.indexOf('function currentDisplay'));
  ok(/function bubbleSystem/.test(fn), '缺统一气泡出口');
  ok(/dialogueBroadcast\('dialogue:tts-text'/.test(fn) && /system: true/.test(fn), '没带 system 标记推气泡');
  ok(/level/.test(fn), '没传分级配色 level');
  ok(/withDialogueVisible/.test(fn) && /createDialogueWindow\(\)/.test(mainJs) && /setTimeout\(fn, 120\)/.test(mainJs),
    '首次开窗没等加载完就推');
  const push = fn.slice(fn.indexOf('function pushStatus'));
  ok(/if \(detail && sysBubbleEnabled\) bubbleSystem\(detail/.test(push), 'pushStatus 没全量转发（还有白名单门槛）');
  ok(!/if \(detail && HUB_BUBBLE_RE\.test/.test(push), '白名单门槛还在');
  ok(/HUB_BUBBLE_RE\.test\(detail\) \? 'bad' : 'info'/.test(push), '异常没用警示色分级');
  ok(/let sysBubbleEnabled = true/.test(mainJs) && /typeof p\.statusInBubble === 'boolean'/.test(mainJs),
    '系统提示气泡没有独立开关或没跟着偏好落盘');
});

check('⑤ UI toast（flash）转发到气泡，可用「操作提示」开关关掉', () => {
  ok(/toastBubble: \(text, kind\)/.test(read('shell/preload.cjs')), 'preload 没暴露 toastBubble');
  ok(/ipcMain\.on\('ui:toast-bubble'/.test(mainJs) && /bubbleSystem\(text/.test(mainJs), '主进程没接 UI toast 转发');
  const flashFn = app.slice(app.indexOf('function flash('), app.indexOf('function dotCenter('));
  ok(/api\.toastBubble\?\.\(text, kind\)/.test(flashFn), 'flash 没转发到气泡');
  ok(/dialoguePrefs\.toastInBubble !== false/.test(flashFn), 'flash 没读「操作提示」开关');
  ok(index.includes('id="dlgToastBtn"'), '设置面板缺「操作提示」开关');
  ok(/id="dlgToastBtn"[^>]*class="on"/.test(index), '开关默认不是开');
  ok(/pushDialoguePrefs\(\{ toastInBubble: on \}\)/.test(app), '开关没写进持久化的 dialoguePrefs');
});

check('① 气泡窗识别 system：分级样式 + 整段显示 + 不走打字机', () => {
  ok(/system = false/.test(dlgJs) && /payload\?\.system/.test(dlgJs), 'show 没接 system 参数');
  ok(/el\.classList\.add\('sys'\)/.test(dlgJs), '系统提示没打 sys 类');
  ok(/lvl-\$\{/.test(dlgJs) && /payload\?\.level/.test(dlgJs), 'level 没透传到气泡样式');
  ok(/preview \|\| system/.test(dlgJs), '系统提示没跳过打字机');
  ok(/entry\.sys > div/.test(dlgHtml) && /var\(--sys-ink/.test(dlgHtml), 'sys 样式没走警示色令牌');
  for (const lv of ['bad', 'warn', 'ok', 'info']) {
    ok(new RegExp(`lvl-${lv}`).test(dlgHtml), `缺 ${lv} 分级配色`);
  }
});

check('② 独立卡片窗：填满窗口 + 内容分区吸收多余高度 + 不自动缩回', () => {
  ok(/body\[data-view="card"\] #card \{[\s\S]*?bottom: 10px[\s\S]*?overflow-y: auto/.test(style),
    '卡片窗没设 bottom/overflow-y，拉长后仍底部空白');
  ok(!/body\[data-view="card"\] #card \.chat-fab \{ margin-top: auto/.test(style),
    '主按钮还在用 margin-top:auto，空白仍会挤在它上面');
  const cardBlock = style.slice(style.indexOf('body[data-view="card"] #card {'),
    style.indexOf('body[data-view="card"] #card::-webkit-scrollbar'));
  ok(/overflow-x: hidden/.test(cardBlock), '没禁横向溢出，仍有横向滚动条');
  ok(/scrollbar-width: none/.test(cardBlock) && /-ms-overflow-style: none/.test(cardBlock), '没隐藏滚动条');
  ok(/#card::-webkit-scrollbar \{ display: none/.test(style), 'webkit 滚动条没隐藏');
  const growAt = style.indexOf('body[data-view="card"] #card > #telemetryPanel,');
  const grow = style.slice(growAt, style.indexOf('body[data-view="card"] #card > .chat-fab', growAt));
  ok(/flex: 1 1 auto; min-height: 0;/.test(grow) && /justify-content: space-evenly/.test(grow),
    '遥测/交互分区没可伸可缩地自适应窗口高度');
  const report = app.slice(app.indexOf('function reportCardHeight'), app.indexOf('function settleChat'));
  // 2026-12-03 20:30 用户改主意：窗口尺寸不弹回，内容自己撑满。
  ok(/if \(VIEW === 'card'\) return;/.test(report), '独立卡片窗没早退，仍可能被自动改高');
  ok(!/panelResizeFit/.test(app) && !/panel:resize-fit/.test(mainJs) && !/panelResizeFit/.test(preload),
    '自动收回通道没删干净');
  ok(!/measureCardContentHeight/.test(app) && !/#card\.auto-fit/.test(style), '高度测量残留没删干净');
});

check('③ 星图子面板右键 / Esc 关闭（划词保留）', () => {
  ok(/addEventListener\('contextmenu'/.test(brain) && /panelClose\?\.\('brain'\)/.test(brain),
    '星图没接右键关闭');
  ok(/getSelection/.test(brain), '右键没排除划词');
  ok(/e\.key === 'Escape'/.test(brain) && /panelClose\?\.\('brain'\)/.test(brain), 'Esc 没接关闭');
});

check('④ 快捷输入栏可拖动：把手 + IPC + 记住位置', () => {
  ok(/id="grip"/.test(quickHtml) && /title="按住拖动/.test(quickHtml), '缺拖动把手');
  ok(/dragMove/.test(quickPreload) && /dragMove: \(dx, dy\)/.test(quickPreload), 'preload 没暴露 dragMove');
  ok(/ipcMain\.on\("quick:drag-move"/.test(mainJs) && /quickUserMoved = true/.test(mainJs),
    '主进程没接拖动或没记住位置');
  ok(/if \(!quickUserMoved\) quickWin\.setBounds/.test(mainJs), '每次 show 仍强制归位，拖动白费');
  ok(/setPointerCapture/.test(quickHtml) && /e\.target\.closest\('input, button'\)/.test(quickHtml),
    '拖动没排除输入框/按钮，会干扰打字');
  ok(/draggingBar/.test(quickHtml), '拖动期间没阻止自动收起');
});

check('⑥ 气泡窗消息驱动：不透明常驻，有消息才显示、淡出后隐藏', () => {
  const createDlg = mainJs.slice(mainJs.indexOf('async function createDialogueWindow'), mainJs.indexOf('function dialogueBroadcast'));
  ok(!/ready-to-show/.test(createDlg), '气泡窗创建后仍立即显示（透明常驻）');
  ok(/function withDialogueVisible/.test(mainJs), '缺「有消息才亮窗」统一出口');
  ok(/if \(!dialogueWin\.isVisible\(\)\) dialogueWin\.showInactive\(\)/.test(mainJs), '有消息时没显示窗口');
  ok(/ipcMain\.on\('dialogue:auto-hide'/.test(mainJs), '主进程没接自动隐藏');
  ok(/event\.sender !== dialogueWin\?\.webContents/.test(mainJs), 'auto-hide 没校验来源');
  ok(/if \(dialoguePreviewOn\) return/.test(mainJs), '预览期间被自动隐藏了');
  ok(/autoHide: \(\) => ipcRenderer\.send\('dialogue:auto-hide'\)/.test(read('shell/dialogue-preload.cjs')),
    'preload 没暴露 autoHide');
  ok(/!previewOn && !entries\.length\) api\.autoHide\?\.\(\)/.test(dlgJs), '气泡淡出后没请求隐藏');
  ok(/dialogueEnabled = !dialogueEnabled/.test(mainJs) && /sendBoth\('dialogue:state', dialogueEnabled\)/.test(mainJs),
    '「对话框」开关没改成启用态（仍是窗口可见性）');
});

check('⑦ 左键圆标只开「跟他说」子面板 + 选词/圈选/翻译送进代发送栏', () => {
  const clickSeg = app.slice(app.indexOf('// 2026-12-03：左键点圆标头像'), app.indexOf('// 2026-12-03：左键点圆标头像') + 900);
  ok(/api\.panelToggle\?\.\('chat'\)/.test(clickSeg) && !/pickIcon\(\);/.test(clickSeg), '左键圆标没改成只开跟他说子面板');
  ok(/function deliverToChat/.test(app), '缺统一投递函数');
  const deliver = app.slice(app.indexOf('function deliverToChat'), app.indexOf('api.onLassoDone'));
  ok(/openChat\(\)/.test(deliver) && /chatInput\.value/.test(deliver) && /chatInput\.focus\(\)/.test(deliver),
    '投递没打开面板/填输入栏/聚焦');
  ok(/addChatAttachment\(\{ kind: 'image', path: String\(imagePath\)/.test(deliver), '圈选图片没进附件条（会被当字念）');
  const tail = app.slice(app.indexOf('function deliverToChat'));
  ok(/api\.onLassoDone/.test(tail) && /api\.onSelectionTranslate/.test(tail) && /api\.onSelectionDone/.test(tail),
    '三处回调没统一走投递');
  ok(!/getElementById\('cardChatInput'\)/.test(tail.slice(0, 900)), '还在往信息卡输入栏填（应进对话面板）');
});

check('⑧ 列表行高可自定义（滑块 + CSS 变量，不再自动均分）', () => {
  // CSS 变量是唯一真源：默认 32px，渲染层按滑块值改写它
  ok(/--list-row-h:\s*32px/.test(style), 'CSS 缺 --list-row-h 默认值');
  const rowRule = (sel, end) => style.slice(style.indexOf(sel), style.indexOf(end));
  const btn = rowRule('#setOptList button {', '#setOptList button:hover');
  ok(/flex: 0 0 var\(--list-row-h\)/.test(btn) && /height: var\(--list-row-h\)/.test(btn), '选项按钮没用可调行高');
  ok(!/flex: 1 1 auto|min-height: 32px/.test(btn), '选项按钮还留着自动均分规则');
  const grp = rowRule('#setOptList .opt-group {', '#setOptList .opt-group:first-child');
  ok(/flex: 0 0 auto/.test(grp), '分组标题没锁定内容高度（会被行高设定挤压）');
  const row = rowRule('#setOptList .opt-row {', '#setOptList .opt-row > button');
  ok(/flex: 0 0 var\(--list-row-h\)/.test(row) && /height: var\(--list-row-h\)/.test(row), '可删音色行没用可调行高');
  const ao = rowRule('#audioOutList button {', '#audioOutList button:hover');
  ok(/flex: 0 0 var\(--list-row-h\)/.test(ao), '语音输出列表没用可调行高');
  ok(/#memoList li:not\(\.none\)\s*\{[^}]*height: var\(--list-row-h\)/.test(style),
    '备忘列表没用可调行高，或空状态没排除');
  // 2026-12-03 19:50：以前「其他」清单写死 27px，滑块拖了看着没反应 —— 这里必须也吃变量。
  const other = rowRule('#otherList button, #petalActionList button {', '#otherList button:hover');
  ok(/flex: 0 0 var\(--list-row-h\)/.test(other) && /height: var\(--list-row-h\)/.test(other),
    '「其他」清单没用可调行高（行高滑块在这看着没效果）');
  ok(!/min-height:\s*27px/.test(other), '「其他」清单还留着写死的最小行高');

  // 滑块入口：从信息卡搬进「其他」清单
  ok(!/id="rowHeightRange"|id="panelFontRange"/.test(index), '信息卡还留着字号/行高滑块');
  ok(/#otherList \.range-input/.test(style) && /#otherList \.range-input::-webkit-slider-thumb/.test(style),
    '「其他」清单的行内滑块没样式');
  ok(/function paintOtherRange/.test(app) && /function paintOtherRanges/.test(app), '渲染层没把读数写回「其他」滑块');

  // 渲染层：读档/广播/落盘/写 CSS 变量
  ok(/function clampRowHeight/.test(app) && /function applyRowHeightValue/.test(app), '渲染层缺行高计算/应用');
  ok(/setProperty\('--list-row-h'/.test(app), '渲染层没把行高写进 CSS 变量');
  // 2026-12-03 20:45：行高变化时字也跟着变，否则行变大只剩空行。
  ok(/--list-row-font:\s*12\.5px/.test(style), 'CSS 缺列表字号默认值');
  ok(/function rowFontForHeight/.test(app)
    && /setProperty\('--list-row-font', `\$\{rowFontForHeight\(listRowHeight\)\}px`\)/.test(app),
  '渲染层没让字体跟行高联动');
  for (const sel of ['#setOptList button {', '#memoList li {', '#audioOutList button {',
    '#otherList button, #petalActionList button {']) {
    const block = style.slice(style.indexOf(sel), style.indexOf(sel) + 600);
    ok(/font-size: calc\(var\(--list-row-font\) \* var\(--panel-font-scale/.test(block), `${sel} 没吃联动字号`);
  }
  ok(/#memoList li \.x \{[\s\S]{0,200}font-size: calc\(\(var\(--list-row-font\) \+ 2px\) \* var\(--panel-font-scale/.test(style),
    '备忘删除按钮没跟着字号走');
  ok(/api\.getRowHeight\?\./.test(app) && /api\.onRowHeight\?\./.test(app) && /api\.setRowHeight\?\./.test(app),
    '渲染层没接读档/广播/落盘');
  ok(/setting === 'rowHeight'/.test(app) && /key: 'rowHeight'/.test(app), '「其他」清单缺列表行高档位');

  // 主进程持久化 + preload 桥
  ok(/appearance:get-row-height/.test(mainJs) && /appearance:set-row-height/.test(mainJs)
    && /rowHeight: h/.test(mainJs), '主进程没持久化行高');
  ok(/getRowHeight:/.test(preload) && /setRowHeight:/.test(preload) && /onRowHeight:/.test(preload),
    'preload 没暴露行高 IPC');
});

check('⑨ 信息卡右键收回启用，输入栏右键弹「复制/粘贴/搜索」自定义菜单', () => {
  const at = app.indexOf("window.addEventListener('contextmenu'");
  const block = app.slice(at, at + 1600);
  ok(/id="cardChatInput"/.test(index), '信息卡输入栏不在了');
  // 2026-12-04 二次反馈：用户要的是 chatTextMenu 那种菜单，不是系统原生菜单。
  // 上轮改成早退给原生菜单方向反了 —— 现在输入栏优先弹自定义菜单。
  ok(/const onInput = e\.target instanceof Element && e\.target\.closest\('input, textarea'\)/.test(block),
    '没识别右键落在输入栏');
  ok(/if \(onInput\) \{[\s\S]{0,160}showChatTextMenu\(e\)/.test(block), '输入栏右键没弹自定义菜单');
  ok(/input, textarea \{ user-select: text !important/.test(style), '输入栏没放开选中文字，复制仍是灰的');
  // 菜单容器必须在 body 层，不能锁在 display:none 的 #chat section 里
  ok(/id="chatTextMenu"/.test(index) && index.indexOf('id="chatTextMenu"') > index.indexOf('</section>', index.indexOf('<section id="chat"')),
    '菜单还锁在 #chat 里，信息卡右键弹出也是隐形');
  ok(/VIEW === 'card'\) \{\s*api\.panelClose\?\.\('card'\)/.test(block), '卡片其它区域右键没有收起');
  ok(!/if \(VIEW === 'card'\) return;/.test(block), '「信息卡不右键收起」的旧早退还留着');
});

check('⑩ 选词点「发送给灵溪」会打开「跟他说」并填进输入框', () => {
  const seg = mainJs.slice(mainJs.indexOf('function deliverSelectionToChat'), mainJs.indexOf('function showPanel'));
  ok(/showPanel\('chat'\)/.test(seg), '没先把跟他说面板开出来');
  ok(/webContents\.send\('selection:done', \{ text: t \}\)/.test(seg), '没把选段送进面板');
  ok(/isLoading\(\)[\s\S]{0,120}did-finish-load/.test(seg), '没等面板加载完就送，文本会丢');
  ok(/kind === 'send'\) \{\s*deliverSelectionToChat\(text\)/.test(mainJs), '划词工具条「发送」没走这条链');
});

check('⑪ 群白名单添加走主题化输入框，不再用 window.prompt（Electron 下不弹）', () => {
  const seg = app.slice(app.indexOf("if (setting === 'qqGroup')"), app.indexOf("if (setting === 'media')"));
  ok(/askInput\(/.test(seg) && /加群白名单/.test(seg), '白名单项没走 askInput 输入框');
  ok(!/window\.prompt/.test(seg), '还在用 window.prompt（点了没反应）');
  ok(/sendDangerAction\('hub\/qqAllowGroup'/.test(seg), '输入后没走危险动作确认条');
  ok(/id="confirmInput"/.test(index), '确认框里没有输入框节点');
  ok(/function askInput\(/.test(app) && /input\.value\.trim\(\)/.test(app), 'askInput 没返回值或没去空格');
  ok(/#confirmInput:focus/.test(style) && /#confirmInput\[hidden\] \{ display: none; \}/.test(style), '输入框样式/隐藏态缺失');
});

check('⑫ 面板内右键按层级后退，且列表不再列「‹ 返回」', () => {
  const back = app.slice(app.indexOf('function otherBack()'), app.indexOf('function openPetalActions('));
  ok(/if \(activePetalId\)/.test(back) && /openOtherGroup\(from\)/.test(back), '三级花瓣右键没退回来源分类');
  ok(/if \(activeOtherGroup\) \{ showOtherMainView\(\); return; \}/.test(back), '二级分类右键没退回主视图');
  const group = app.slice(app.indexOf('function openOtherGroup('), app.indexOf('function showOtherMainView('));
  const petal = app.slice(app.indexOf('function openPetalActions('), app.indexOf('function updateOtherEditor('));
  ok(!/petal-back/.test(group) && !/petal-back/.test(petal), '二级面板列表还列着「‹ 返回」按钮');
  ok(!/textContent = '‹ 返回'/.test(group) && !/textContent = '‹ 返回'/.test(petal), '「‹ 返回」文字还在');
});

const pass = results.filter((r) => r.ok).length;
for (const r of results) if (!r.ok) console.error(`FAIL ${r.name}\n  ${r.error}`);
console.log(`${pass}/${results.length} 通过`);
process.exit(pass === results.length ? 0 : 1);
