import { readAppSource } from './_app-source.mjs';
// 游戏语音字幕窗契约：结构 + 链路 + 屏蔽 + 权限，静态断言锁死。
// 行为层（VAD 断句）在 test/vad.test.mjs 用真时钟跑，这里不重复。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => readFileSync(path.join(ROOT, p), 'utf8');
const main = read('shell/main.js');
const preload = read('shell/preload.cjs');
const capPreload = read('shell/captions-preload.cjs');
const html = read('shell/ui/captions.html');
const js = read('shell/ui/captions.js');
const app = readAppSource();

test('字幕窗：字号 / 行数 / 沉浸三项设置都在，且持久化到 localStorage', () => {
  // 控件：字号滑块、行数滑块、沉浸开关
  assert.ok(html.includes('id="fontSize"') && html.includes('id="fontSizeVal"'), '缺字号滑块');
  assert.ok(html.includes('id="maxLines"') && html.includes('id="maxLinesVal"'), '缺行数滑块');
  assert.ok(html.includes('id="immersiveBtn"'), '缺沉浸开关');
  // 字号用 CSS 变量驱动，line 不再写死 13px
  assert.ok(/--cap-font/.test(html), '缺 --cap-font 变量');
  assert.ok(/\.line\s*\{[^}]*font-size:\s*var\(--cap-font\)/.test(html), '.line 应用 CSS 变量字号');
  // 行数上限可调，不再硬编码 200
  assert.ok(/children\.length\s*>\s*maxLines/.test(js), '行数上限应用 maxLines');
  assert.ok(!/children\.length\s*>\s*200/.test(js), '不应再硬编码 200 行');
  // 三项都落盘
  for (const k of ['captionFontPx', 'captionMaxLines', 'captionImmersive']) {
    assert.ok(js.includes(`'${k}'`), `${k} 应持久化`);
  }
});

test('字幕窗：沉浸模式渐隐边栏，鼠标移入恢复，停止听恢复', () => {
  assert.ok(/body\.faded/.test(html), '缺 body.faded 渐隐样式');
  for (const sel of ['#head', '#bar', '#prefs', '#status', '#meter']) {
    assert.ok(new RegExp(`body\\.faded[^}]*${sel.replace('#', '\\#')}`, 's').test(html) || html.includes(`body.faded ${sel}`), `渐隐应覆盖 ${sel}`);
  }
  assert.ok(/scheduleFade\(\)/.test(js), '开始听后应排渐隐定时器');
  assert.ok(/cancelFade\(\)/.test(js), '停止听/鼠标移入应取消渐隐');
  assert.ok(/nudgeFade/.test(js) && /mousemove', nudgeFade/.test(js), '鼠标活动要重置倒计时，避免渐隐闪烁');
});

test('字幕窗：行数裁剪同步清理 partial 引用，不产生游离节点闪烁', () => {
  assert.ok(/function trimLines\(\)/.test(js), '缺统一裁剪函数');
  assert.ok(/old === partialEl\s*\) partialEl = null/.test(js), '裁掉 partial 行要清理 partialEl 引用');
  assert.ok(/children\.length > maxLines/.test(js), '裁剪应用 maxLines');
  assert.ok(/!partialEl\.isConnected\s*\) partialEl = null/.test(js), 'showPartial 要兜底游离节点');
});

test('字幕窗：HTML 引入 audio-source / pcm-wav / vad / captions', () => {
  for (const f of ['audio-source.js', 'pcm-wav.js', 'vad.js', 'captions.js']) {
    assert.ok(html.includes(`src="${f}"`), `captions.html 应引入 ${f}`);
  }
  assert.ok(html.includes('id="device"') && html.includes('id="toggle"'), '应有设备选择与开关');
});

test('字幕窗：preload 暴露 5 个具名函数，不漏 ipcRenderer', () => {
  for (const k of ['onSpeak', 'dragMove', 'close', 'ready', 'transcribeAudio']) {
    assert.ok(capPreload.includes(`${k}:`), `preload 应暴露 ${k}`);
  }
  assert.ok(!/exposeInMainWorld\([^,]+,\s*ipcRenderer/.test(capPreload), '不能把 ipcRenderer 整个漏出去');
});

test('字幕窗：preload 的 transcribeAudio 走 asr:transcribe', () => {
  assert.ok(/transcribeAudio:.*ipcRenderer\.invoke\('asr:transcribe'/.test(capPreload));
  assert.ok(/exposeInMainWorld\('captions'/.test(capPreload));
});

test('主进程：字幕窗创建 + 拖动/关闭/toggle IPC 都在', () => {
  assert.ok(/function createCaptionsWindow\(\)/.test(main), '缺窗口创建');
  assert.ok(/captions-preload\.cjs/.test(main), '窗口要用专属 preload');
  assert.ok(/captions\.html/.test(main), '窗口要加载 captions.html');
  for (const ch of ['caption:drag-move', 'caption:close', 'caption:toggle']) {
    assert.ok(main.includes(`'${ch}'`), `缺 IPC ${ch}`);
  }
});

test('主进程：她说话时广播 caption:speak，tts.stop 时解除', () => {
  assert.ok(/captionsBroadcast\(true\)/.test(main), 'voice:true 时应屏蔽');
  assert.ok(/captionsBroadcast\(false\)/.test(main), '说完 / tts.stop 应解除');
  assert.ok(/\.send\('caption:speak'/.test(main), '广播频道正确');
});

test('主进程：asr:transcribe 放行字幕窗 sender', () => {
  assert.ok(/fromCaptions/.test(main), 'asr:transcribe 应识别字幕窗来源');
  assert.ok(/!fromAnyUi\(event\) && !fromCaptions/.test(main), '字幕窗放行条件正确');
});

test('壳入口：菜单项 + preload 开关都在', () => {
  assert.ok(/id: 'local\.captions'/.test(app), '菜单项缺失');
  assert.ok(/local\.captions.*captionsToggle/.test(app), '菜单点击要触发开关');
  assert.ok(/captionsToggle:.*ipcRenderer\.send\('caption:toggle'/.test(preload), 'preload 开关缺失');
});

test('字幕窗 JS：不限总时长 + 屏蔽 + 断句转写链路', () => {
  assert.ok(/vad\.setMuted\(muted\)/.test(js) && /ducked \|\| teamPaused/.test(js), 'speak 广播要驱动 VAD 屏蔽（含队友模式暂停）');
  assert.ok(/api\.onSpeak\?\./.test(js), '要订阅 onSpeak');
  assert.ok(/PW\.encodeWav\(frames\)/.test(js), '断句帧要编 WAV');
  assert.ok(/api\.transcribeAudio\?\.\(audio, 'wav'\)/.test(js), '要送本机转写');
  assert.ok(/addLine\(text\)/.test(js), '转写结果要出字幕');
  assert.ok(!/setTimeout[\s\S]{0,80}(60000|60\s*\*\s*1000)/.test(js), '不能有 60s 总时长上限');
});

test('字幕窗 JS：设备选择走 VoiceMeeter 虚拟声卡，跳过 Default 别名', () => {
  assert.ok(/deviceId:\s*\{\s*exact:\s*deviceId\s*\}/.test(js), 'getUserMedia 要指定精确设备');
  assert.ok(/voicemeeter|cable|stereo mix/i.test(js), '设备推荐要认虚拟声卡');
  assert.ok(/echoCancellation:\s*false/.test(js), '关掉回声消除，要原始 PCM');
});

test('信息卡：字幕入口就在「代说」按钮边上', () => {
  const cardHtml = read('shell/ui/index.html');
  assert.ok(/id="cardChatSpeak"[\s\S]{0,400}id="cardCaptionsBtn"/.test(cardHtml), '字幕按钮要紧跟代说');
  assert.ok(/cardCaptionsBtn[^\n]{0,200}captionsToggle/.test(app.replace(/\n/g, ' ')), '信息卡点击要开关字幕窗');
});

test('信息卡：字幕窗开着时按钮高亮成代说同款激活态（2026-12-04）', () => {
  const css = read('shell/ui/style.css');
  assert.match(css, /#cardChatRow #cardCaptionsBtn\.on/, '字幕按钮要有 .on 激活态');
  assert.match(css, /#cardChatRow #cardCaptionsBtn\.on::before/, '字幕激活态要有左侧竖条');
  // 主进程广播真窗口可见性，字幕窗自己 × 关闭也能同步灭灯
  assert.match(main, /function broadcastCaptionState\(\)/, '缺字幕窗状态广播');
  assert.match(main, /w\.on\('show',\s*\(\)\s*=>\s*broadcastCaptionState\(\)\)/, '开窗要点亮');
  assert.match(main, /w\.on\('hide',\s*\(\)\s*=>\s*broadcastCaptionState\(\)\)/, '关窗要灭灯');
  assert.match(main, /ipcMain\.handle\('caption:get-state'/, '缺字幕窗状态查询');
  assert.match(preload, /captionState:.*invoke\('caption:get-state'/, 'preload 缺状态查询');
  assert.match(preload, /ipcRenderer\.on\('caption:state', fn\)/, 'preload 缺状态订阅');
  assert.match(app, /api\.onCaptionState\?\.\(\(on\) => applyCaptionBtn\(on\)\)/, '信息卡要订阅状态');
  assert.match(app, /api\.captionState\?\.\(\)\.then\(applyCaptionBtn\)/, '信息卡初次加载要查状态');
});

test('字幕窗：一键切到现实麦克风（听身边真人说话）', () => {
  assert.ok(html.includes('id="realMic"'), '字幕窗要有「现实麦」按钮');
  assert.ok(/micDeviceId\s*=/.test(js), '要识别现实麦克风设备');
  assert.ok(/realMicBtn\.addEventListener\('click'/.test(js), '现实麦按钮要有点击处理');
  assert.ok(/pickDevice\(micDeviceId\)/.test(js), '要点一下就切设备');
  assert.ok(/没找到独立麦克风/.test(js), '没有物理麦时要给出 VoiceMeeter 接法指引，不能静默失败');
});

test('字幕窗：VM 重启 deviceId 变，按稳定 label 找回通道，不采静音', () => {
  // 2026-12-01：存 ID 会过期（VM 重启 Chromium 重生成 hash）→ getUserMedia 采静音。
  assert.match(js, /captionDeviceLabel/, '要同时持久化设备 label（稳定）');
  assert.match(js, /localStorage\.setItem\('captionDeviceLabel'/, '选设备时回写 label');
  assert.match(js, /hasId\(want\)/, '要校验保存的 ID 还在不在当前设备列表');
  assert.match(js, /optionList\.find\(\(o\) => o\.textContent === deviceLabel/, 'ID 失效时按 label 找回同一条线');
  assert.match(js, /localStorage\.setItem\('captionDeviceId', want\)/, '找回后把新 ID 写回，避免下次再失效');
  assert.match(js, /rememberLabel\(deviceId\)/, '手动改下拉框也要更新 label');
});

test('字幕窗：首选明确指向 Out B2，不随便取第一个 VM 通道', () => {
  // A1~A5/B1/B3 全静音，取错通道字幕全哑；字幕专用总线是 B2。
  assert.match(js, /const isB2 = \(d\) => \/out\\s\*b2\\b\/i\.test\(d\.label/, '要识别 Out B2');
  assert.match(js, /inputs\.find\(isB2\)/, 'preferred 必须优先 B2');
  assert.match(js, /Default\/Communications 别名.*指向 B1/, '注释要点明别名指向 B1 静音');
});

test('字幕窗：设备下拉弹出层显式给主题底 + 主题字，不落系统白底', () => {
  assert.match(html, /color-scheme:\s*dark/, '赛博默认要声明深色，原生控件才不会走系统白底');
  assert.match(html, /#device\s+option\s*\{[^}]*background:\s*var\(--field\)[^}]*color:\s*var\(--ink\)/,
    'option 要显式主题底 + 主题字，浅色主题也不能白底浅字');
  assert.match(html, /#device\s+option:checked\s*\{[^}]*background:/, '选中项要有高亮，方便辨认');
});

test('字幕窗：跟随主程序五套主题（2026-12-05）', () => {
  // 五套令牌块：赛博深底 + 四套浅底深字，色值对齐 style.css
  for (const t of ['mist', 'mint', 'slate', 'blush']) {
    const block = html.match(new RegExp(`body\\[data-theme="${t}"\\][\\s\\S]*?\\n\\s*\\}`))?.[0] ?? '';
    assert.ok(block.length > 150, `${t} 令牌块缺失`);
    assert.match(block, /--panel-a:\s*rgba\(\s*\d{2,3}/, `${t} 不是浅底（slate 是蓝灰底）`);
    assert.match(block, /--ink:\s*#[0-9a-f]{6}/i, `${t} 缺深字色`);
    assert.match(block, /color-scheme:\s*light/, `${t} 原生控件应走浅色`);
  }
  assert.match(html, /color-scheme:\s*dark/, '赛博默认仍应是深色');
  // 渲染层：开窗 query 带主题，换肤走 IPC，写进 body.dataset.theme
  assert.match(js, /THEME_NAMES = \['cyber', 'mist', 'mint', 'slate', 'blush'\]/, '主题白名单要对齐五套');
  assert.match(js, /new URLSearchParams\(location\.search\)\.get\('theme'\)/, '首帧要读 query.theme');
  assert.match(js, /api\.onTheme\?\.\(applyTheme\)/, '运行期要订阅换肤');
  assert.match(js, /document\.body\.dataset\.theme = name/, '主题要写到 body 上驱动令牌');
  // preload + 主进程：开窗补推 + 换肤广播
  assert.match(capPreload, /onTheme:[\s\S]{0,120}ipcRenderer\.on\('caption:theme', fn\)/, '字幕 preload 没接主题广播');
  assert.match(main, /captions\.html'\), \{ query: \{ theme: currentTheme \} \}/, '开窗 query 没带当前主题');
  assert.match(main, /\.send\('caption:theme', currentTheme\)/, 'did-finish-load 没补推主题');
  const seg = main.slice(main.indexOf("ipcMain.handle('appearance:set-theme'"), main.indexOf("ipcMain.handle('appearance:set-theme'") + 2000);
  assert.match(seg, /captionsWin[\s\S]{0,160}send\('caption:theme', theme\)/, '换肤时没广播给字幕窗');
});

test('字幕窗：位置记忆与独立 userData 文件', () => {
  assert.ok(/captions-pos\.json/.test(main), '位置要持久化');
  assert.ok(/w\.on\('closed',\s*\(\)\s*=>\s*\{\s*captionsWin\s*=\s*null/.test(main), '关窗清引用');
});

test('字幕窗：显示但不抢焦点，避免游戏失焦静音导致字幕收不到声', () => {
  // 冒险岛等游戏失焦就静音；字幕窗 show() 抢焦点会把游戏切到后台 → B2 无信号。
  assert.match(main, /captionsWin && !captionsWin\.isDestroyed\(\)\) \{ captionsWin\.showInactive\(\)/,
    '已存在的字幕窗重新显示时必须 showInactive，不能 show 抢焦点');
  assert.match(main, /captions\.html[\s\S]{0,400}?w\.once\('ready-to-show',\s*\(\)\s*=>\s*w\.showInactive\(\)\)/,
    '首次开窗也不能抢焦点');
  assert.doesNotMatch(main, /captionsWin\.focus\(\)/, '不能主动 focus 字幕窗');
});

test('字幕窗：真流式边说边出字，失败保留整句回退', () => {
  for (const k of ['asrStreamStart', 'asrStreamFeed', 'asrStreamReset', 'asrStreamCommit', 'onAsrPartial']) {
    assert.ok(capPreload.includes(`${k}:`), `preload 应暴露 ${k}`);
  }
  assert.match(main, /makeAsrStreamDaemon/, '主进程要拉起真流式引擎');
  assert.match(main, /ipcMain\.on\('asr:stream-commit'/, '断句定稿走 send，和 feed/reset 保序');
  assert.match(capPreload, /asrStreamFeed:[^\n]*return true/, 'send 返回 void，不能拿它当失败');
  assert.doesNotMatch(js, /if\s*\(!api\.asrStreamFeed/, '第一帧不能因为 send 返回 undefined 关掉流式');
  assert.match(js, /api\.asrStreamFeed\?\.\(PW\.toPcmBase64\(pcm\)\)/, 'PCM 帧要逐帧喂流式引擎');
  assert.match(js, /function showPartial\(/, 'partial 要原地刷新不刷屏');
  assert.match(js, /function commitStream\(/, '断句要 commit 定稿');
  assert.match(js, /function resetStream\(/, '她说话/暂停要清半句');
  assert.match(js, /pending\.push\(frames\)/, '流式失败整句不能丢');
  assert.match(html, /\.line\.live/, '实时行要有样式');
});

test('字幕源默认走系统声：用新 key，老 vm 残留值被绕过，不依赖迁移是否执行', () => {
  assert.match(js, /const SOURCE_KEY = 'captionSourceModeV2'/, '应改用新 key 绕开历史残留值');
  assert.match(js, /localStorage\.getItem\(SOURCE_KEY\) === 'vm' \? 'vm' : 'loopback'/,
    '新 key 不存在时默认 loopback，显式存 vm 才用 vm');
  assert.doesNotMatch(js, /captionSourceMigratedLoopback/, '不应再依赖一次性迁移标记（字幕窗没打开时不会执行）');
  assert.match(js, /localStorage\.setItem\(SOURCE_KEY, 'vm'\)/, '用户手动切回 vm 要写新 key 并被记住');
  assert.match(js, /localStorage\.setItem\(SOURCE_KEY, 'loopback'\)/, '切回系统声要写新 key');
  assert.equal((js.match(/localStorage\.setItem\('captionSourceMode'/g) || []).length, 0,
    '不应再有写旧 key 的地方');
});
