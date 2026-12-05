import { readAppSource } from './_app-source.mjs';
// 2026-11-25：信息卡重排后的设置测试
//   状态网格 5 项（桌面权限/今日会话移走）；输入框下方 3 个切换按钮（播放/陪玩/大脑模型）；
//   设置区 2 行（队友音量 + 其他；面板字号 / 列表行高已收进「其他」一级清单）；跟她说按钮居中。
import { readFileSync } from 'node:fs';
import path from 'node:path';

const results = [];
async function check(name, fn) {
  try { await fn(); results.push({ ok: true, name }); }
  catch (err) { results.push({ ok: false, name, error: String(err?.stack ?? err) }); }
}
const ok = (c, w) => { if (!c) throw new Error(w); };

const html = readFileSync(path.resolve('shell/ui/index.html'), 'utf8');
const app = readAppSource();
const css = readFileSync(path.resolve('shell/ui/style.css'), 'utf8');

await check('HTML：状态网格只留 6 项，桌面权限/今日会话不再占状态行', () => {
  const block = html.slice(html.indexOf('id="cardGrid"'), html.indexOf('<!-- 便笺栏'));
  ok((block.match(/class="cell"/g) ?? []).length === 6, '状态网格应是 6 项');
  ok(!/data-k="desktop"/.test(block) && !/data-k="replies"/.test(block), '桌面权限/今日会话还在状态网格');
  for (const id of ['brain.model', 'voice.impl', 'voice.model', 'qq', 'wallet', 'last']) {
    ok(block.includes(`data-k="${id}"`), `状态网格缺 ${id}`);
  }
});

await check('HTML：输入框下方四个切换按钮（播放/陪玩/解说/权限），大脑模型按钮已删', () => {
  ok(/id="cardToggles"/.test(html), '缺切换按钮容器');
  const block = html.slice(html.indexOf('id="cardToggles"'), html.indexOf('<!-- 设置行'));
  for (const id of ['mediaBtn', 'raidCompanionBtn', 'playCompanionBtn', 'fullAccessBtn']) {
    ok(new RegExp(`id="${id}"[^>]*class="tgl"`).test(block), `${id} 不是 .tgl 切换按钮`);
  }
  ok(!/id="brainPresetBtn"/.test(html), '大脑模型按钮还在（应移到信息卡格子里点）');
  ok(html.indexOf('id="cardChatRow"') < html.indexOf('id="cardToggles"'), '切换按钮不在输入框下方');
});

await check('2026-12-06：模型/音色两格可点切换，显示内容不动', () => {
  // 显示文案仍是 brain.model / voice.impl 的指标渲染，不在此处改写
  ok(/data-k="brain.model"/.test(html) && /data-k="voice.impl"/.test(html), '两格 HTML 不在');
  ok(/\.cell\[data-k="brain\.model"\], \.cell\[data-k="voice\.impl"\] \{ cursor: pointer; \}/.test(css), '两格没给可点手型');
  const seg = app.slice(app.indexOf('cardGrid?.addEventListener'), app.indexOf('const cell = e.target.closest(\'.cell.fixable\')'));
  ok(/dataset\.k === 'brain\.model'/.test(seg) && /dataset\.k === 'voice\.impl'/.test(seg), '点击委托没认两格');
  ok(/openSetOpt\('brain', '大脑模型'\)/.test(seg) && /openSetOpt\('voiceTone', '音色'\)/.test(seg), '两格没映射到对应列表');
  ok(!/setTextIfChanged\([^)]*brain.model/.test(app), '渲染里不应改写 brain.model 格子');
});

await check('HTML：设置区两行（队友音量 + 其他），字号/行高收进「其他」清单', () => {
  const block = html.slice(html.indexOf('id="cardSettings"'), html.indexOf('id="setOptEditor"'));
  ok((block.match(/class="cell setting"/g) ?? []).length === 2, '设置区该是 2 行');
  ok(!/data-setting="audioOut"/.test(block), '语音输出不该还在设置行');
  ok(/data-setting="teamVol"/.test(block) && /data-setting="other"/.test(block), '缺队友音量 / 其他行');
  ok(!/id="panelFontRange"|id="rowHeightRange"/.test(block), '字号/行高滑块还在信息卡里');
  ok(/id="otherBtn"[^>]*title="[^"]*面板字号 \/ 列表行高/.test(block), '「其他」入口没提字号/行高');
  ok(!/data-setting="(theme|files|brain|media|raid|qqRoute|voiceTone)"/.test(block), '六项不该还留在设置区');
});

await check('HTML：其他浮层 + 通用选项浮层都在', () => {
  for (const id of ['otherEditor', 'otherList', 'otherClose', 'setOptEditor', 'setOptTitle', 'setOptList', 'setOptClose']) {
    ok(html.includes(`id="${id}"`), `缺浮层元素 ${id}`);
  }
  ok(/#otherEditor\.on \{ display: flex; \}/.test(css), '其他浮层没有显示样式');
  ok(/#setOptEditor\.on \{ display: flex; \}/.test(css), '通用浮层没有显示样式');
});

await check('CSS：切换按钮排 + 跟她说居中', () => {
  ok(/#cardToggles \{/.test(css) && /#cardToggles \.tgl \{/.test(css), '缺切换按钮排样式');
  ok(/#cardToggles \.tgl\.on \{/.test(css), '切换按钮没有选中态');
  const fab = css.slice(css.indexOf('#card .chat-fab { left: 50%'));
  ok(/#card \.chat-fab \{ left: 50%; right: auto; transform: translateX\(-50%\)/.test(fab), '跟她说按钮没居中');
});

await check('接线：播放/陪玩/解说点一下切换（大脑模型已移到信息卡格子）', () => {
  const seg = app.slice(app.indexOf("getElementById('mediaBtn')"), app.indexOf('—— 语音输入'));
  ok(/mediaPanelOpen = !mediaPanelOpen/.test(seg), '播放按钮没做切换');
  ok(/getElementById\('raidCompanionBtn'\)/.test(seg) && /sendRaidMode\(on \? 'off' : 'on'\)/.test(seg), '陪玩按钮没做切换');
  ok(/getElementById\('playCompanionBtn'\)/.test(seg) && /sendPlayMode\(on \? 'off' : 'on'\)/.test(seg), '解说按钮没做切换');
  ok(!/brainPresetBtn.*addEventListener/.test(seg), '大脑模型按钮监听还在');
});

await check('其他浮层：六项定义齐全，四项可选两项纯展示', () => {
  const seg = app.slice(app.indexOf('const OTHER_ROWS'), app.indexOf('function updateOtherEditor'));
  for (const key of ['permission', 'replies', 'theme']) {
    ok(new RegExp(`key: '${key}'`).test(seg), `其他浮层缺 ${key}`);
  }
  for (const s of ['files', 'theme']) {
    ok(new RegExp(`setting: '${s}'`).test(seg), `${s} 该可点进子选项`);
  }
  ok(/petal\?\.label === '声音'/.test(app) && /openSetOpt\(opt\.setting, opt\.label, true\)/.test(app) &&
    /\{ label: '语音引擎', setting: 'ttsEngine' \}/.test(app),
    '语音引擎没在声音二级里补回设置入口');
  ok(/key: 'voiceTone', label: '音色', setting: 'voiceTone'/.test(app), 'TTS 音色没提到「其他」一级');
  ok(/buildOtherRows/.test(app) && /openSetOpt\(entry\.row\.setting, entry\.row\.label, true\)/.test(app), '其他浮层没接子选项');
  ok(/if \(!entry\.row\.setting\) return/.test(app), '纯展示项不该点开选项');
});

await check('动作：切换与选项都带指定参数，危险动作仍走确认', () => {
  ok(/'hub\/switchBrain', \{ preset \}/.test(app), '换模型没带 preset');
  ok(/'hub\/switchQqRoute', \{ route \}/.test(app), '切通路没带 route');
  ok(/'hub\/switchVoice', \{ voice \}/.test(app), '换音色没带 voice');
  ok(/api\.sendAction\?.\('hub\/raidCompanion', \{ mode \}/.test(app), '陪玩没带 mode');
  ok(/danger: true, run: \(\) => sendFilesMode\('machine'\)/.test(app), '整机档没标危险');
  // 2026-11-25 复核修：danger 动作必须登记 pendingAction —— 壳的确认条只认登记过的 cid，
  // 不登记的话中枢进了 confirming 也没人画条，60 秒后被取消（文件权限/QQ 通路就是这么坏的）。
  const dangerSeg = app.slice(app.indexOf('function sendDangerAction('), app.indexOf('function sendVoiceTone('));
  ok(/pendingAction = \{ cid, label \}/.test(dangerSeg), 'danger 动作没登记 pendingAction（确认条不会出现）');
  ok(/sendDangerAction\('hub\/filesMode'/.test(app), '文件权限没走 sendDangerAction');
  ok(/sendDangerAction\('hub\/switchQqRoute'/.test(app), 'QQ 通路没走 sendDangerAction');
});

await check('状态刷新：切换按钮写文字，六项写 .v', () => {
  // 从函数定义处往后找终点：文件更早也有「// 点按钮」注释，全局 indexOf 会切出空串。
  const raidFrom = app.indexOf('function updateRaidCompanionBtn(');
  const raid = app.slice(raidFrom, app.indexOf('// 点按钮', raidFrom));
  ok(/setTextIfChanged\(btn,/.test(raid), '陪玩按钮没写文字（.tgl 不是 cell）');
  const other = app.slice(app.indexOf('function updateOtherEditor('), app.indexOf('function renderCard('));
  ok(/querySelector\('\.v'\)/.test(other), '其他浮层没写进 .v');
  ok(/renderCard\(\)/.test(app) && /updateToggleRow\(\)/.test(app), 'renderCard 没刷切换按钮');
});

await check('输入行独立一行 + 按钮初始态深色胶囊（同「▶ 播放」）', () => {
  ok(/#cardChatRow \{ display: flex; flex-wrap: wrap;/.test(css), '输入行没换行');
  ok(/#cardChatRow input \{\s*flex: 1 1 100%; width: 100%;/.test(css), '输入框没独占一行');
  const btn = css.slice(css.indexOf('#cardChatRow button {'), css.indexOf('#cardChatRow button:hover'));
  ok(/background: var\(--tint-soft/.test(btn) && /rgba\(var\(--accent-rgb\), 0\.22\)/.test(btn), '按钮初始态不是深色描边胶囊');
  ok(/#cardChatRow #cardChatSpeak\.on/.test(css), '代说开启态高亮丢了');
});

await check('右键退回：卡片四个浮层 + 播放面板子窗口', () => {
  for (const id of ['setOptEditor', 'otherEditor', 'audioOutEditor', 'teamVolEditor']) {
    ok(new RegExp(`\\['${id}',`).test(app), `浮层 ${id} 没接右键退回`);
  }
  ok(/memoEditor\?\.addEventListener\('contextmenu'/.test(app), '便笺没接右键退回');
  ok(/setOptFromOther/.test(app) && /openSetOpt\(entry\.row\.setting, entry\.row\.label, true\)/.test(app), '选项浮层右键不会退回「其他」');
  // 队友音量入口在信息卡设置行（#teamVolBtn），右键必须收浮层回信息卡，不能跳「其他」
  const tvBack = app.slice(app.indexOf("['teamVolEditor'"), app.indexOf("['teamVolEditor'") + 160);
  ok(/closeTeamVol\(\)/.test(tvBack), '队友音量右键没关浮层');
  ok(!/otherEditor\?\.classList\.add\('on'\)/.test(tvBack), '队友音量右键错误地打开了「其他」');
  ok(/if \(hasTextSelection\(\)\) return/.test(app), '划词复制时右键会误收面板');
  ok(/class="back-hint">右键返回/.test(html), '浮层头没有右键返回提示');
  const mediaJs = readFileSync(path.resolve('shell/ui/media.js'), 'utf8');
  ok(/addEventListener\('contextmenu'/.test(mediaJs) && /mediaApi\?\.close\(\)/.test(mediaJs), '播放面板没接右键收起');
});

await check('作用域：其他浮层的子面板入口对顶层回调可用（2026-11-28）', () => {
  // openPetalActions/buildOtherRows 在模块顶层，openSetOpt/closeOther 原先关在 initTheme() 里，
  // 一点「语音引擎/TTS 音色/主题」就 ReferenceError，面板不弹。修法：顶层留名字，initTheme 注入实现。
  for (const name of ['openSetOpt', 'closeSetOpt', 'closeOther', 'backFromSetOpt']) {
    ok(new RegExp(`^let ${name} = \\(\\) => \\{\\};`, 'm').test(app), `顶层缺 ${name} 入口`);
    ok(new RegExp(`^  ${name} = `, 'm').test(app), `initTheme 没注入 ${name} 实现`);
  }
});

const pass = results.filter((r) => r.ok).length;
for (const r of results) {
  if (!r.ok) console.error(`FAIL ${r.name}\n${r.error}`);
}
console.log(`card-settings: ${pass}/${results.length} 通过`);
process.exit(pass === results.length ? 0 : 1);
