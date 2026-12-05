// 灵溪对话框悬浮窗接线测试（2026-12-01）
// 验证：5 款气泡模板 / 全透明无工具条 / 设置收进「其他」/ 逐句克隆与淡出 / IPC 转发 / UI 开关。
// 真机渲染需在 Electron 里目视确认（本测试不启动 GUI）。
import { readFile } from 'node:fs/promises';
import path from 'node:path';

const results = [];
async function check(name, fn) {
  try { await fn(); results.push({ ok: true, name }); console.log(`OK   ${name}`); }
  catch (err) { results.push({ ok: false, name, error: String(err?.stack ?? err) }); console.log(`FAIL ${name}\n   ${err?.message ?? err}`); }
}
const ok = (c, w) => { if (!c) throw new Error(w ?? '应成立'); };

const ROOT = path.resolve('shell');
const html = await readFile(path.join(ROOT, 'ui/dialogue.html'), 'utf8');
const js = await readFile(path.join(ROOT, 'ui/dialogue.js'), 'utf8');
const preload = await readFile(path.join(ROOT, 'dialogue-preload.cjs'), 'utf8');
const mainPreload = await readFile(path.join(ROOT, 'preload.cjs'), 'utf8');
const main = await readFile(path.join(ROOT, 'main.js'), 'utf8');
const appjs = await readFile(path.join(ROOT, 'ui/app.js'), 'utf8');
const index = await readFile(path.join(ROOT, 'ui/index.html'), 'utf8');
const styleCss = await readFile(path.join(ROOT, 'ui/style.css'), 'utf8');

try {
  await check('5 款气泡 slot 齐全，样式下拉在主程序里', () => {
    for (const s of ['b5', 'b1', 'b3', 'b03', 'b04']) {
      ok(html.includes(`data-slot="${s}"`), `缺气泡 slot ${s}`);
      ok(index.includes(`value="${s}"`), `主程序样式下拉缺 ${s}`);
    }
  });

  await check('01 款自带主题底 + 主题字色（透明窗上可读）', () => {
    ok(/\.b1 \s*\{[^}]*background:\s*var\(--bubble-bg\)/.test(html), '01 款缺自身主题底');
    ok(/\.b1 \.text\s*\{[^}]*color:\s*var\(--text\)/.test(html), '01 款文字未跟随主题字色');
  });

  await check('漫画泡：主题色底椭圆 + 右下尖角（保留可切换）', () => {
    ok(/\.b5\s*\{[^}]*background:var\(--bubble-bg\);[^}]*border:3px solid var\(--bubble-ink\)/.test(html), '漫画泡底色未跟随主题');
    ok(/border-radius:\s*46%/.test(html), '漫画泡缺椭圆圆角');
    ok(/\.b5::after\s*\{[^}]*border-top:22px solid var\(--bubble-ink\)/.test(html), '漫画泡缺尖角');
    ok(/\.b5::before\s*\{[^}]*border-top:17px solid var\(--bubble-bg\)/.test(html), '尖角内芯未跟随主题底');
  });

  await check('默认改为截图款：02 横向长条 + 双线主题色 + 白字角标引号', () => {
    ok(js.includes("style: 'b3'"), '长条泡未设为默认');
    ok(/\.b3\s*\{[^}]*border:3px solid var\(--ink\)/.test(html), '长条泡缺主题色外框');
    ok(/\.b3::before\s*\{[^}]*border:1\.5px solid var\(--ink\)/.test(html), '长条泡缺内线');
    ok(/\.b3 \.q1, \.b3 \.q2 \{ color: var\(--quote-ink\); background: var\(--ink\)/.test(html), '引号角标未跟随主题色');
  });

  await check('气泡颜色与底色都跟随当前主题，主题色表齐全', () => {
    ok(js.includes("color: 'auto'"), '默认颜色未设为跟随主题');
    ok(/--theme-accent:\s*#45e6f5/.test(html), 'cyber 主题色不对');
    ok(/--bubble-bg:\s*#04141c/.test(html), 'cyber 气泡底未对齐主面板底色');
    ok(/--text:\s*#d9f7ff/.test(html), 'cyber 气泡文字未对齐主面板亮字');
    ok(/--bubble-bg:/.test(html), '缺气泡底色变量');
    for (const t of ['mist', 'mint']) {
      ok(html.includes(`body[data-theme="${t}"]`), `缺主题 ${t} 的气泡色`);
      ok(new RegExp(`body\\[data-theme="${t}"\\][^}]*--bubble-bg:`).test(html), `主题 ${t} 缺气泡底色`);
      ok(new RegExp(`body\\[data-theme="${t}"\\][^}]*--text:`).test(html), `主题 ${t} 缺气泡字色`);
    }
    for (const t of ['linear', 'warm', 'jade', 'ocean', 'sakura', 'mono']) {
      ok(!html.includes(`body[data-theme="${t}"]`), `已下架主题 ${t} 的气泡色还在`);
    }
    ok(/\.b3\s*\{[^}]*background:\s*var\(--bubble-bg\)/.test(html), '长条泡底色未跟随主题');
    ok(/\.b5 \.text \{ color:var\(--text\)/.test(html), '漫画泡文字未跟随主题字色');
    ok(/quoteInk\(ink\)/.test(js), '缺引号色块明暗自适应');
    ok(html.includes('.bubble .shape path[fill="#fff"]'), 'SVG 气泡底色未跟随主题');
    ok(js.includes('prefs.color === AUTO ? themeColor()'), 'auto 未映射到主题色');
    ok(/getComputedStyle\(document\.body\)\.getPropertyValue\('--theme-accent'\)/.test(js), '主题色未从 body[data-theme] 读取');
    ok(index.includes('id="dlgThemeBtn"'), '设置浮层缺「跟随主题」按钮');
  });

  await check('空态不显示提示文字，窗口缩到最小', () => {
    ok(!html.includes('灵溪说话时'), '空态仍显示提示文字');
    ok(/#empty\s*\{\s*display:none/.test(html), '空态提示未隐藏');
    ok(js.includes('api.resize?.(40, 30)'), '空态未缩到最小窗口');
  });

  await check('全透明窗口，气泡上无工具条', () => {
    ok(/body\s*\{[\s\S]{0,240}background:\s*transparent;\s*border:\s*0/.test(html), '窗口底板未去掉');
    ok(!html.includes('id="tools"'), '气泡上仍残留工具条');
    ok(/-webkit-app-region:\s*drag/.test(html), '气泡区域未设可拖拽');
    ok(js.includes("e.key === 'Escape'"), '缺 Esc 关闭');
  });

  await check('样式选项带缩略预览卡片', () => {
    ok(index.includes('id="dlgStyleList"'), '缺样式预览卡片组');
    for (const s of ['b5', 'b1', 'b3', 'b03', 'b04']) {
      ok(index.includes(`data-style="${s}"`), `缺 ${s} 预览卡片`);
      ok(index.includes(`mini-${s}`), `缺 ${s} 缩略图样式`);
    }
    ok(/#dialogueEditor \.mini/.test(styleCss), '缩略预览缺 CSS');
    ok(appjs.includes("document.querySelectorAll('#dlgStyleList button')"), '预览卡片未接点击');
  });

  await check('对话框开启时设置面板开关高亮（信息卡入口已撤）', () => {
    ok(main.includes("sendBoth('dialogue:state', dialogueEnabled)"), '主进程未广播气泡开关(启用)状态');
    ok(main.includes("ipcMain.on('dialogue:toggle'") && /dialogue:toggle[\s\S]{0,240}broadcastDialogueState\(\)/.test(main), 'toggle 未同步状态');
    ok(mainPreload.includes('onDialogueState:'), '主窗 preload 未暴露状态订阅');
    ok(appjs.includes('api.onDialogueState?.('), '主窗未订阅状态');
    ok(appjs.includes("classList.toggle('on'"), '按钮未切换高亮 class');
    ok(/#dialogueEditor #dlgToggleBtn\.on/.test(styleCss), '设置面板开关高亮样式缺失');
    ok(!index.includes('id="cardDialogueBtn"'), '信息卡对话框按钮没去掉');
  });

  await check('样式/颜色/字号设置收进主程序「其他」浮层', () => {
    ok(index.includes('id="dialogueEditor"'), '「其他」缺对话框设置浮层');
    for (const id of ['dlgStyle', 'dlgColor', 'dlgFont']) {
      ok(index.includes(`id="${id}"`), `设置浮层缺 ${id}`);
    }
    ok(/key: 'dialogue', label: '(?:灵溪)?对话框'/.test(appjs), '「其他」一级清单缺入口');
    ok(/openDialogueEditor\(\)/.test(appjs), '设置浮层未接打开逻辑');
    ok(/#dialogueEditor\.on \{ display: flex; \}/.test(styleCss), '设置浮层缺样式');
  });

  await check('逐句气泡：5 款样式均为可克隆模板', () => {
    for (const s of ['b5', 'b1', 'b3', 'b03', 'b04']) {
      ok(html.includes(`id="tpl-${s}"`), `缺气泡模板 tpl-${s}`);
    }
    ok(js.includes('cloneNode(true)'), '每句未克隆模板生成独立气泡');
    ok(js.includes('stage.appendChild'), '新气泡未插入舞台');
  });

  await check('说完自动淡出并移除', () => {
    ok(js.includes("classList.add('fading')"), '未给说完的气泡加淡出 class');
    ok(/FADE_MS\s*=\s*\d+/.test(js), '缺淡出时长常量');
    ok(/HOLD_MS\s*=\s*3000/.test(js), '缺 3 秒停留缓冲');
    ok(/total \+ 200 \+ HOLD_MS/.test(js), '说完未先缓冲 3 秒就淡出');
    ok(/entry\.el\.remove\(\)/.test(js), '淡出后未从 DOM 移除气泡');
    ok(/\.entry\.fading\s*\{[^}]*opacity:0/.test(html), 'CSS 缺淡出样式');
  });

  await check('打字机脚本接 onTtsText / onTtsStop', () => {
    ok(js.includes('onTtsText?.('), '渲染层未订阅文字');
    ok(js.includes('onTtsStop?.('), '渲染层未订阅停止');
    ok(/turnId/.test(js), '缺 turnId 去重（流式重发会重复播动画）');
    ok(/setInterval/.test(js), '缺打字机定时器');
  });

  await check('专用 preload 监听通道与渲染层调用一致', () => {
    for (const ch of ['dialogue:tts-text', 'dialogue:tts-stop']) {
      ok(preload.includes(`ipcRenderer.on('${ch}'`), `preload 未监听 ${ch}`);
    }
    for (const fn of ['onTtsText', 'onTtsStop', 'close', 'resize', 'prefs', 'onPrefs', 'getTheme', 'onTheme']) {
      ok(preload.includes(`${fn}:`), `preload 未暴露 ${fn}`);
    }
  });

  await check('设置 IPC：主程序下发 → 气泡窗应用', () => {
    ok(mainPreload.includes("ipcRenderer.send('dialogue:prefs-set'"), '主窗 preload 未发设置');
    ok(mainPreload.includes('onDialoguePrefs:'), '主窗 preload 未订阅现状');
    ok(main.includes("ipcMain.on('dialogue:prefs-set'"), '主进程未处理设置');
    ok(main.includes("ipcMain.on('dialogue:prefs-report'"), '主进程未接收气泡窗上报');
    ok(js.includes('api.onPrefs?.('), '气泡窗未订阅设置');
    ok(js.includes('reportPrefs()'), '气泡窗未上报现状');
  });

  await check('换肤实时同步到气泡窗', () => {
    ok(main.includes("dialogueBroadcast('dialogue:theme', theme)"), '换肤时未广播给气泡窗');
    ok(/did-finish-load[\s\S]{0,160}dialogueBroadcast\('dialogue:theme'/.test(main), '新开气泡窗未补推当前主题');
    ok(preload.includes("ipcRenderer.on('dialogue:theme'"), '气泡窗 preload 未监听主题');
    ok(js.includes('api.onTheme?.('), '气泡窗未应用主题');
    ok(js.includes('body.dataset.theme ='), '气泡窗未切换 data-theme');
  });

  await check('窗口贴合气泡，周围不留空白矩形', () => {
    ok(js.includes('function fitWindow('), '渲染层未计算气泡尺寸');
    ok(/api\.resize\?\.\(w, h\)/.test(js), '渲染层未通知主进程改尺寸');
    ok(main.includes("ipcMain.on('dialogue:resize'"), '主进程未处理 resize');
    ok(/setBounds\(\{\s*x: Math\.round\(cx - w \/ 2\)/.test(main), 'resize 未保持窗口中心');
    ok(html.includes('width:max-content'), '气泡宽度仍被窗口宽度拉扯');
    ok(/quotePad = prefs\.style === 'b3' \? Math\.round\(22 \* scale\)/.test(js), '长条泡引号角标未预留空间，会被窗口裁掉');
  });

  await check('主进程转发完整文本 + 停止事件', () => {
    ok(main.includes("dialogueBroadcast('dialogue:tts-text'"), '主进程未转发文字');
    ok(main.includes('text: String(p.text)'), '未转发完整 p.text');
    ok(main.includes('turnId:'), '未转发 turnId');
    ok(/msg\.t === 'tts\.stop'[\s\S]{0,400}dialogueBroadcast\('dialogue:tts-stop'/.test(main), 'tts.stop 未通知对话框');
  });

  await check('主进程开/关窗口 IPC 与主窗 preload 一致', () => {
    ok(main.includes("ipcMain.on('dialogue:toggle'"), '主进程未处理 toggle');
    ok(main.includes("ipcMain.on('dialogue:close'"), '主进程未处理 close');
    ok(mainPreload.includes("ipcRenderer.send('dialogue:toggle'"), '主窗 preload 未发 toggle');
    ok(mainPreload.includes('dialogueToggle:'), '主窗 preload 未暴露 dialogueToggle');
  });

  await check('开关注入口齐全（其他设置面板 + 花瓣菜单）', () => {
    ok(index.includes('dlgToggleBtn'), '设置面板缺对话框开关');
    ok(appjs.includes('dialogueToggle?.()'), '开关未接 toggle');
    ok(appjs.includes("id: 'local.dialogue'"), '花瓣菜单缺对话框项');
  });

  await check('设置持久化：关闭状态下改的值下次开窗仍生效', () => {
    ok(main.includes('dialoguePrefsFile()'), '主进程未定义偏好存档路径');
    ok(main.includes("ipcMain.handle('dialogue:get-prefs'"), '面板拿不到主进程权威偏好');
    ok(main.includes("ipcMain.handle('dialogue:get-state'"), '面板拿不到气泡窗开关状态');
    ok(/did-finish-load[\s\S]{0,320}dialogueBroadcast\('dialogue:prefs'/.test(main), '新开气泡窗未补推偏好');
    ok(mainPreload.includes('dialoguePrefsGet:'), '主窗 preload 未暴露偏好读取');
    ok(mainPreload.includes('dialogueState:'), '主窗 preload 未暴露状态读取');
    ok(appjs.includes('dialoguePrefsGet?.()'), '面板未在初始化时同步权威偏好');
  });

  await check('设置面板弹出真实气泡预览 + 气泡大小 + 滚轮调节', () => {
    ok(index.includes('id="dlgScale"'), '设置浮层缺气泡大小滑块');
    ok(/id="dlgScale"[^>]*min="0"[^>]*max="200"/.test(index), '大小范围不是 0%~200%');
    ok(!/Number\(p\.scale\) \|\| 100/.test(js) && !/Number\(prefs\.scale\) \|\| 100/.test(js), '0% 下发被缺省值吞掉');
    ok(!/Number\(dialoguePrefs\.scale\) \|\| 100/.test(appjs), '预览里 0% 被缺省值吞掉');
    ok(/Math\.max\(0, Math\.min\(200,/.test(js), '气泡窗未把缩放夹在 0~200');
    // 真实预览：面板开 → 主进程弹气泡窗 → 渲染层显示示例，改设置走 prefs-set 实时重画
    ok(main.includes("ipcMain.on('dialogue:preview-start'"), '主进程未接预览开启');
    ok(main.includes("ipcMain.on('dialogue:preview-stop'"), '主进程未接预览收起');
    ok(main.includes("dialogueBroadcast('dialogue:preview', true)"), '预览未推给气泡窗');
    // 面板窗（index.html?view=kind）也能触发预览/改设置：不能用只认主窗的 fromOurWindow。
    const previewHandler = main.slice(main.indexOf("ipcMain.on('dialogue:preview-start'"), main.indexOf("ipcMain.on('dialogue:preview-start'") + 260);
    ok(previewHandler.includes('fromAnyUi(event)') && !previewHandler.includes('fromOurWindow(event)'), '面板窗预览请求被挡');
    const setHandler = main.slice(main.indexOf("ipcMain.on('dialogue:prefs-set'"), main.indexOf("ipcMain.on('dialogue:prefs-set'") + 120);
    ok(setHandler.includes('fromAnyUi(event)') && !setHandler.includes('fromOurWindow(event)'), '面板窗设置下发被挡');
    ok(mainPreload.includes('dialoguePreviewStart:') && mainPreload.includes('dialoguePreviewStop:'), '主窗 preload 未暴露预览开关');
    ok(preload.includes('onPreview:'), '气泡窗 preload 未暴露预览通道');
    ok(appjs.includes('api.dialoguePreviewStart?.()') && appjs.includes('api.dialoguePreviewStop?.()'), '面板未开关真实预览');
    // 信息卡按钮只切开关、不弹预览：预览只在「其他」设置面板里触发。
    const toggleBlock = main.slice(main.indexOf("ipcMain.on('dialogue:toggle'"), main.indexOf("ipcMain.on('dialogue:toggle'") + 300);
    ok(!toggleBlock.includes("dialogueBroadcast('dialogue:preview', true)"), '信息卡按钮误触发预览');
    ok(js.includes('api.onPreview?.(') && js.includes('showPreviewBubble()'), '气泡窗未显示示例气泡');
    ok(!index.includes('id="dlgPreview"'), '面板里还留着 iframe 小窗');
    ok(appjs.includes("['dlgFont', 'dlgScale']"), '字号/大小未接滚轮');
    ok(html.includes('--dlg-scale: 1'), '气泡窗缺整体缩放变量');
    ok(/\.entry > div \{ transform: scale\(var\(--dlg-scale\)\)/.test(html), '气泡本体未按缩放值变换');
    ok(js.includes('scale: 100'), '缩放偏好缺默认值');
    ok(js.includes('box.offsetWidth * scale'), '窗口尺寸未包含缩放后的气泡');
    // prefs-report 不能整个覆盖主进程权威缓存，否则气泡窗旧存档会把面板设置冲掉。
    const reportHandler = main.slice(main.indexOf("ipcMain.on('dialogue:prefs-report'"), main.indexOf("ipcMain.on('dialogue:prefs-report'") + 400);
    ok(!/dialoguePrefsCache\s*=\s*\{\s*\.\.\.\(p/.test(reportHandler), 'prefs-report 覆盖了权威偏好缓存');
    ok(reportHandler.includes('dialoguePrefsCache') && reportHandler.includes('...(p || {})'), '上报未与缓存合并');
    ok(/fitWindow\(\);\s*reportPrefs\(\)/.test(js), '收到权威偏好后未重新上报同步值');
  });

  await check('气泡开关状态在设置面板显式显示', () => {
    ok(appjs.includes('let dialogueOn = false'), '开关状态变量缺失');
    ok(/气泡：开 · 点击关闭/.test(appjs) && /气泡：关 · 点击打开/.test(appjs), '开关按钮未显示当前状态');
    ok(appjs.includes('btn.classList.toggle(\'on\', dialogueOn)'), '开关按钮未高亮');
    ok(/#dlgToggleBtn\.on/.test(styleCss), '开关按钮缺高亮样式');
  });

  await check('窗口不抢焦点（游戏失焦静音防护）', () => {
    ok(/createDialogueWindow[\s\S]{0,900}showInactive\(\)/.test(main), '对话框窗未用 showInactive');
  });

  await check('独立面板窗右键返回上一步 + 关闭时保存位置', () => {
    ok(main.includes("ipcMain.on('panel:back'"), '主进程未接面板返回');
    const backBlock = main.slice(main.indexOf("ipcMain.on('panel:back'"), main.indexOf("ipcMain.on('panel:back'") + 700);
    ok(backBlock.includes('savePanelPos(from)'), '返回时未保存当前面板位置');
    ok(backBlock.includes('panelWins.get(from)?.hide()'), '返回时未收起当前面板');
    ok(backBlock.includes("showPanel('card')"), '返回未打开信息卡');
    ok(backBlock.includes("send('card:show-other')"), '返回未展开「其他」浮层');
    ok(mainPreload.includes('panelBack:'), '主窗 preload 未暴露面板返回');
    ok(/VIEW !== 'main'[\s\S]{0,260}api\.panelBack\?\.\(\)/.test(appjs), '面板右键未走返回');
    const cardCtx = appjs.slice(appjs.indexOf("window.addEventListener('contextmenu'"), appjs.indexOf("window.addEventListener('contextmenu'") + 1800);
    ok(/VIEW === 'card'\) \{\s*api\.panelClose\?\.\('card'\)/.test(cardCtx),
      '信息卡右键没恢复收起（22:57 用户要求：输入栏例外，其余区域右键收回）');
    // 08: 位置保存仍覆盖「拖动防抖 + 关闭兜底」两条路径
    ok(/w\.on\('moved'[\s\S]{0,200}savePanelPos\(kind\)/.test(main), '拖动后未保存位置');
    const closeBlock = main.slice(main.indexOf("ipcMain.on('panel:close'"), main.indexOf("ipcMain.on('panel:close'") + 400);
    ok(closeBlock.includes('savePanelPos(kind)'), '关闭时未保存位置');
  });

  await check('系统提示气泡独立开关：设置面板有入口，主进程按偏好过滤', () => {
    ok(index.includes('id="dlgStatusBtn"'), '设置面板缺「系统提示」开关');
    ok(/statusInBubble: true/.test(appjs), '偏好默认不是开');
    ok(/pushDialoguePrefs\(\{ statusInBubble: on \}\)/.test(appjs), '开关没写进持久化的 dialoguePrefs');
    ok(/if \(detail && sysBubbleEnabled\) bubbleSystem/.test(main), 'pushStatus 没读开关（状态栏/日志仍照常）');
    ok(/typeof dialoguePrefsCache\?\.statusInBubble === 'boolean'/.test(main), '重启后没从偏好存档恢复开关');
    ok(/#dialogueEditor \.de-row > button\.on/.test(styleCss), '新开关按钮没接面板主题样式（退回浏览器默认灰底）');
  });

  await check('流式首块时长兜底：气泡停到语音播完，不提前退场', async () => {
    // 12-05：流式首块原来只带 c.ms（单块 ~0.4s），气泡按它倒计时，25s 语音播到 5s 就没字了。
    const show = js.slice(js.indexOf('function show('), js.indexOf('function onStop('));
    ok(/const total = Math\.max\(Number\(durationMs\) \|\| 0, Math\.max\(1200, str\.length \* 190\)\)/.test(show),
      '气泡时长没有按整段文本兜底');
    ok(/setTimeout\(\(\) => fadeOut\(entry\), total \+ 200 \+ HOLD_MS\)/.test(show), '退场计时没用兜底后的时长');
    const tts = await readFile(path.resolve(ROOT, '../hub/adapters/tts/index.js'), 'utf8');
    ok(/durationMs: c\.first \? Math\.max\(900, part\.length \* 190\)/.test(tts), 'TTS 长句首块没报整段估算时长');
    ok(/durationMs: streamed === 1 \? Math\.max\(900, text\.length \* 190\)/.test(tts), 'TTS 短句首块没报整段估算时长');
  });
} finally {
  const bad = results.filter((r) => !r.ok);
  console.log(`\n${results.length - bad.length}/${results.length} 通过`);
  process.exitCode = bad.length ? 1 : 0;
}
