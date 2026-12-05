import { readAppSource } from './_app-source.mjs';
// 第 7 项第 7 项：运行状态星图只读 health.json，画布固定视口，带循环动画。
// 静态源码断言守住五条线：独立自包含、画布交互、循环动画、九步脑区映射、不新开 IPC。
// 2026-11-28：用户明确要求「增加循环动画」，覆盖 DESIGN.md:80 的默认无帧动画约束。
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => readFileSync(path.join(ROOT, p), 'utf8');
const brain = read('shell/ui/brain.html');
const mainJs = read('shell/main.js');
const app = readAppSource();

const results = [];
function check(name, fn) {
  try { fn(); results.push({ ok: true, name }); }
  catch (err) { results.push({ ok: false, name, error: String(err?.stack ?? err) }); }
}
const ok = (c, w) => { if (!c) throw new Error(w); };

check('brain.html 独立自包含：无外链脚本/样式、无网络请求、不碰 8790', () => {
  ok(!/<script[^>]+src=/.test(brain), '不该引外部脚本');
  ok(!/<link[^>]+href=/.test(brain), '不该引外部样式');
  ok(!/\bfetch\s*\(|XMLHttpRequest|WebSocket/.test(brain), '不能自己发网络请求');
  ok(!/8790|0\.0\.0\.0/.test(brain), '不能直连中枢 WS 或新开监听');
});

check('无限画布：拖空白平移、双击空白回原点、点击聚焦、Esc 取消（2026-11-30 19:16 用户要求恢复）', () => {
  ok(/<canvas id="sky"/.test(brain) && /#sky \{ position:absolute; inset:0/.test(brain), '星图不是全屏画布');
  ok(/function fit\(\)/.test(brain) && /resize\(\); fit\(\);/.test(brain), '缺视口适配');
  ok(/let view = \{ scale: 1, x: 0, y: 0, dx: 0, dy: 0 \}/.test(brain)
    && /view\.x = \(cw - W \* view\.scale\) \/ 2 \+ view\.dx/.test(brain), '无限画布平移偏移没叠进 fit');
  ok(/let canvasPan = null/.test(brain) && /canvasPan = \{ x: e\.clientX/.test(brain)
    && /view\.dx = canvasPan\.dx \+ dx/.test(brain), '拖空白处没接上平移');
  ok(/view\.dx = 0; view\.dy = 0; fit\(\);/.test(brain), '双击空白没回画布原点');
  ok(/addEventListener\('dblclick'/.test(brain) && /sel = \{ kind: hit\.kind/.test(brain), '双击选中元素没接上');
  ok(/addEventListener\('mousedown'/.test(brain) && /dragProgress = \{/.test(brain), '进度条拖动抓取没接上');
  ok(/addEventListener\('wheel'/.test(brain) && /passive: false/.test(brain)
    && /zoomMul \* step/.test(brain), '滚轮缩放没接上');
  ok(/addEventListener\('click'/.test(brain) && /function hitTest\(mx, my\)/.test(brain), '点击聚焦/命中测试缺失');
  ok(/e\.key !== 'Escape'/.test(brain), 'Esc 没取消聚焦');
  ok(/滚轮缩放 · 拖空白平移 · 双击选中 · Esc 取消 · 面板点选高亮/.test(brain), '页眉提示没更新为纯 2D 操作');
});

check('面板不再常驻置顶：呼出时提到普通层级最前（2026-12-03 用户要求）', () => {
  const smooth = mainJs.slice(mainJs.indexOf('function smoothResize'), mainJs.indexOf('function createPanelWindow'));
  const createSeg = mainJs.slice(mainJs.indexOf('function createPanelWindow'), mainJs.indexOf('// 2026-11-20：面板被拉成全屏'));
  const showSeg = mainJs.slice(mainJs.indexOf('function showPanel'), mainJs.indexOf('function panelKindOf'));
  ok(!/setAlwaysOnTop\(true/.test(smooth), '缩放兜底又把面板钉回置顶');
  // 2026-12-03 13:47 起：默认仍不置顶（空存档时 !!undefined=false），但右上角置顶按钮可单独开、存档恢复。
  ok(/alwaysOnTop: !!panelTop\[kind\]/.test(createSeg), '面板创建时没按存档恢复置顶（默认应是关）');
  ok(!/setAlwaysOnTop\(true/.test(createSeg), '面板创建后又设了置顶');
  ok(!/setAlwaysOnTop\(true/.test(showSeg), 'showPanel 呼出时仍设置顶（切程序盖不住）');
  ok(/if \(key === 'brain'\) \{[\s\S]{0,160}w\.show\(\);[\s\S]{0,80}w\.moveTop\(\);[\s\S]{0,80}w\.focus\(\);/.test(showSeg),
    '星图呼出时没 show + moveTop + focus');
  ok(/else \{[\s\S]{0,120}w\.showInactive\(\);[\s\S]{0,80}w\.moveTop\(\);/.test(showSeg),
    '其它面板呼出时没提到普通层级最前');
});

check('用户要求覆盖 DESIGN.md:80：循环帧动画 + 每秒取只读快照', () => {
  ok(/覆盖 DESIGN\.md:80/.test(brain), '没有记录用户要求对默认约束的覆盖');
  ok(/function frame\(ts\)/.test(brain) && /requestAnimationFrame\(frame\)/.test(brain), '没有循环动画帧');
  ok(/const FRAME_MS = 1000 \/ 30/.test(brain) && /ts - lastFrameTs < FRAME_MS/.test(brain), '动画帧率没有锁到 30fps');
  ok(/const spin = ts \* 0\.00003/.test(brain), '神经球自转没有放慢到星空节奏');
  ok(/ORBIT_TILTS\[[^\]]+\] \+ ts \* ORBIT_PRECESS/.test(brain), '共面星盘没有循环进动');
  ok(/Math\.sin\(ts \* p\.sp \+ p\.ph\)/.test(brain), '星尘没有循环闪烁');
  ok(/const FLOW_SPEED = 0\.00005/.test(brain) && /function flowFrame\(ts\)/.test(brain), '单一数据光没有循环流动');
  ok(/ctx\.translate\(pointerNx \* 4, pointerNy \* 4\)/.test(brain), '背景没有跟随鼠标的轻微视差');
  ok(/setInterval\(tick, 1000\)/.test(brain), '缺少每秒取快照的节奏');
});

check('星空化视觉：暗场星云 + 幂律星尘 + 稀疏星团 + 局部弧 + 弱化信息层', () => {
  ok(/createRadialGradient/.test(brain), '缺球体径向辉光');
  ok(/const clouds = \[/.test(brain) && /deg: -18, c: '26,44,87'/.test(brain), '缺三团低频星云');
  ok(/rgba\(0,0,0,0\.55\)/.test(brain), '缺四周暗角');
  ok(/R = 84, N = 140/.test(brain) && /2\.399963229728653/.test(brain), '神经球没有用确定性斐波那契球面点云');
  ok(/near\.sort\(\(a, b\) => a\[0\] - b\[0\]\)/.test(brain) && /k < 2/.test(brain) && /r\(\) < 0\.4/.test(brain), '核心边没有最近两邻并丢弃四成');
  ok(/for \(let i = 0; i < 420; i\+\+\)/.test(brain) && /0\.04 \+ Math\.pow\(r\(\), 5\) \* 0\.9/.test(brain), '星尘没有做 420 颗幂律亮度');
  ok(/flare: r\(\) < 0\.03/.test(brain) && /moveTo\(p\.x - 3\.2, p\.y\)/.test(brain), '亮星没有十字星芒');
  ok(/for \(let i = 0; i < 12; i\+\+\)/.test(brain) && /Math\.min\(2, near\.length\)/.test(brain), '星座没有锚星近邻连线');
  ok(/const SEG = 96/.test(brain) && !/segs\.sort\(/.test(brain),
    '轨道没有平面分段绘制/还留着深度排序');
  ok(/ctx\.setLineDash\(oi === orbits\.length - 1 \? \[4, 4\] : \[3, 4\]\)/.test(brain) && !/0\.28 \* dim/.test(brain), '轨道底没有改成可见虚线、固定亮弧没去掉');
  ok(/rx: 120, ry: 50/.test(brain) && /rx: 152, ry: 63/.test(brain) && /rx: 184, ry: 76/.test(brain), '轨道不是放宽后的共面同心椭圆');
  ok(/function stepStateOf\(id, activeId\)/.test(brain) && /const phase = stepStateOf\(s\.id, activeId\)/.test(brain), '三态没有显式分层');
  ok(/const nodeR = \(5 \+ 2\.5 \* emph \+ 3\.5 \* flash\) \* scale/.test(brain), '节点半径没改成 flash/hover 驱动（抵达才放大）');
  ok(/strokeText\(label/.test(brain) && /strokeStyle = '#05080c'/.test(brain), '流程文字没有深色描边，星空上不可读');
  ok(!/ctx\.arc\(x, y, r, 0, TAU\); ctx\.stroke\(\)/.test(brain) && !/const nodeRings = \(\(\) =>/.test(brain),
    '脑区不该有实线圆环或粒子星环');
});

check('单一数据光：一条路径、一颗光、单向箭头、步骤短标签常显（2026-11-30）', () => {
  ok(/单一数据光/.test(brain), '缺单一数据光说明');
  ok(/const FLOW_SPEED = 0\.00005/.test(brain) && /const fromIdx = Math\.floor\(x\)/.test(brain) && /toIdx: \(fromIdx \+ 1\) % STEPS\.length/.test(brain), '九步巡行进度没算出来');
  ok(/function ptAt\(pts, h\)/.test(brain) && /pts\[i \+ 1\]\[0\] - pts\[i\]\[0\]\) \* t/.test(brain), '星光位置没有在采样点间连续插值');
  ok(/const head = f\.phase \* \(pts\.length - 1\)/.test(brain) && /const at = ptAt\(pts, head\)/.test(brain), '星光本体没有连续滑行');
  ok(!/s\.id \* 0\.117/.test(brain), '还在给每一步各跑一颗光，主光点不唯一');
  ok(/ctx\.rotate\(ang\)/.test(brain) && /ctx\.lineTo\(-5 \* scale, -3 \* scale\); ctx\.lineTo\(-5 \* scale, 3 \* scale\)/.test(brain), '路径缺单向箭头');
  ok(/const short = s\.name\.split\('\/'\)\[0\]\.trim\(\)/.test(brain) && /ctx\.fillText\(short, tx, ty\)/.test(brain), '步骤短标签没有常显');
  ok(/const TAIL = 16, STEP = 1\.05/.test(brain) && /fade = ratio \* ratio/.test(brain), '拖尾没有二次衰减渐隐');
  ok(/ctx\.lineTo\(trail\[i\]\[0\], trail\[i\]\[1\]\)/.test(brain) && /ctx\.lineWidth = 0\.3 \+ fade \* 1\.8/.test(brain), '尾迹没有用连线渐变、线宽没随衰减变化');
  ok(/const halo = ctx\.createRadialGradient\(at\[0\], at\[1\], 0, at\[0\], at\[1\], 12\)/.test(brain), '星光没有径向光晕');
  ok(/ctx\.fillStyle = '#ffffff'; ctx\.beginPath\(\); ctx\.arc\(at\[0\], at\[1\], 2/.test(brain), '星光白核不对');
});

check('九步星之间的绿色虚线环：串成整体闭环（2026-11-30 用户要求）', () => {
  const flowFn = brain.match(/function drawFlows\(ts, adapters, step, realTs\) \{[\s\S]*?\n  \}/)?.[0] ?? '';
  ok(/九步星之间的绿色虚线环/.test(flowFn), '绿色虚线环说明没写入');
  ok(/ctx\.setLineDash\(\[4, 4\]\)/.test(flowFn) && /rgba\(127,216,168,/.test(flowFn),
    '九步连接线不是绿色虚线');
  ok(/const lineAlpha = \(isCurrent \? 0\.3 : phase === 'done' \? 0\.4 : phase === 'todo' \? 0\.34 : 0\.34\) \* quiet/.test(flowFn),
    '绿色虚线可见度没提高');
  ok(!/ctx\.strokeStyle = 'rgba\(' \+ tone \+ ',' \+ lineAlpha/.test(flowFn), '流程线还在按状态色上色，没统一成绿色');
  ok(/rgba\(127,216,168,' \+ \(\(0\.5 \+ \(isFocus \? 0\.4 : 0\)\)/.test(flowFn), '箭头没跟着转绿');
  // 数据语义没丢：节点星与脑区仍按 tone 上色（抵达瞬间），只有连接线统一绿。
  ok(/const starTone = flash > 0\.04 \? tone/.test(brain) && /const tone = st === 'no-data'/.test(brain),
    '统一绿色把节点/脑区的状态色语义也抹掉了');
});

check('画面缩放滑块：整体等比缩放、可键入、记忆（2026-11-30 用户要求）', () => {
  ok(/let zoomMul = 1/.test(brain), '缺缩放倍率变量');
  ok(/view\.scale = Math\.min\(cw \/ W, ch \/ H\) \* 0\.96 \* zoomMul/.test(brain), '缩放倍率没接进 fit');
  ok(/id="zoomRange"[^>]*type="range"[^>]*min="0\.5"[^>]*max="2"/.test(brain), '缩放滑块量程不对');
  ok(/id="zoomValue" class="numInput" type="number" step="any"/.test(brain)
    && !/id="zoomValue"[^>]*min=/.test(brain), '缩放数值框没放开倍数限制');
  ok(/function applyZoom\(mul\)/.test(brain) && /zoomMul = mul/.test(brain) && /fit\(\);/.test(brain),
    '缩放没即时生效');
  ok(/zoomRange\?\.addEventListener\('input'/.test(brain) && /zoomValue\?\.addEventListener\('input'/.test(brain),
    '滑块/键入没接即时反馈');
  ok(/localStorage\.setItem\('brain\.zoom'/.test(brain) && /localStorage\.getItem\('brain\.zoom'/.test(brain),
    '缩放选择没被记住');
  ok(/function screenToWorld\(mx, my\) \{ return \{ x: \(mx - view\.x\) \/ view\.scale/.test(brain),
    '命中测试没用同一缩放，放大后点击会错位');
  // 滚轮缩放复用同一 applyZoom；倍率不限（2026-11-30 20:40 用户要求），乘法步进不再钳 0.5~2。
  ok(/addEventListener\('wheel'/.test(brain) && /zoomMul \* step/.test(brain)
    && !/Math\.min\(2, Math\.max\(0\.5/.test(brain) && !/function zoomAt\(/.test(brain),
    '滚轮缩放还在钳制倍率，或混入了拖拽平移');
  // 用户要求（2026-11-30 17:49）：选中后用数值框键入任意正数调大小，滚轮不再改元素大小。
  const wheelIdx = brain.indexOf("addEventListener('wheel'");
  const wheelSeg = brain.slice(wheelIdx, wheelIdx + 520);
  ok(!/setSize\(/.test(wheelSeg) && /applyZoom\(next\)/.test(wheelSeg),
    '滚轮还在改元素大小，或没恢复为整体缩放');
  ok(/id="selSizeValue"[^>]*type="number" step="any"[^>]*disabled/.test(brain)
    && !/id="selSizeValue"[^>]*\bmin=/.test(brain) && !/id="selSizeValue"[^>]*\bmax=/.test(brain),
    '选中元素数值框缺失、未默认禁用或仍限量程');
  ok(/id="selSizeRange"[^>]*type="range"[^>]*min="0\.05"[^>]*max="5"[^>]*disabled/.test(brain)
    && /\.selSizeRange::-webkit-slider-thumb/.test(brain), '数值快速调整缺滑块或滑块未默认禁用');
  ok(/function normSize\(v\)/.test(brain) && !/SIZE_MIN|SIZE_MAX|SIZE_STEP|clampSize/.test(brain),
    '元素尺寸仍有上下限钳制');
  ok(/function syncSelSizeRange\(v\)/.test(brain) && /Math\.max\(5, n \* 2\)/.test(brain)
    && /selSizeRangeEl\?\.addEventListener\('input'/.test(brain), '滑块没有双向同步或超界不扩量程');
  ok(/selSizeEl\?\.addEventListener\('input'/.test(brain) && /setSize\(sel\.kind, sel\.id, n\)/.test(brain)
    && /function updateSelUI\(/.test(brain), '键入数值没即时改元素大小或选中态没联动 UI');
  ok(/if \(sel && \(!hit \|\| hit\.kind !== sel\.kind \|\| String\(hit\.id\) !== String\(sel\.id\)\)\)/.test(brain)
    && /sel = null; updateSelUI\(\)/.test(brain), '点击其它地方没放弃选中');
  ok(/function setSize\(/.test(brain) && /saveElemCustom\(\)/.test(brain), '元素尺寸倍率没持久化');
});

check('走过才实体：光点前方虚线底、身后实线光带渐隐（2026-11-30 用户反馈）', () => {
  const flowFn = brain.match(/function drawFlows\(ts, adapters, step, realTs\) \{[\s\S]*?\n  \}/)?.[0] ?? '';
  const orbitFn = brain.match(/function drawOrbits\(ts, dim\) \{[\s\S]*?\n  \}/)?.[0] ?? '';
  ok(/const currentId = STEPS\[f\.fromIdx\]\.id/.test(flowFn), '没标出光点正在走的路径');
  ok(/const isCurrent = s\.id === currentId/.test(flowFn), '没区分当前路径与其它路径');
  ok(/ctx\.setLineDash\(\[4, 4\]\)/.test(flowFn) && /ctx\.setLineDash\(\[\]\)/.test(flowFn), '九步路径底没有虚线化');
  ok(/const lineAlpha = \(isCurrent \? 0\.3 : phase === 'done' \? 0\.4/.test(flowFn), '前方路径仍被画成实体亮线');
  ok(/实体光带：只有光点走过的这段画实线/.test(flowFn), '九步光带没有走过才实体的说明');
  ok(/ctx\.setLineDash\(oi === orbits\.length - 1 \? \[4, 4\] : \[3, 4\]\)/.test(orbitFn)
    && /Math\.min\(0\.46, DASH_BASE\[oi\] \* dim \* boost\)/.test(orbitFn),
    '轨道底没有虚线化或虚线仍太淡看不见');
  ok(/只有光点走过的弧段是实体实线/.test(orbitFn), '轨道光带没有走过才实体的说明');
  ok(!/0\.28 \* dim/.test(brain) && !/const span = 0\.55/.test(brain), '固定亮弧还残留，会造成前方先实体');
});

check('九步环外扩 + 三态可读 + 内外圈语义联动 + 纯进度条（2026-11-30）', () => {
  ok(/rx=224 \/ ry=158/.test(brain) && /nx: 569, ny: 178/.test(brain) && /nx: 154, ny: 284/.test(brain),
    '九步环没有外扩到轨道外侧，③/⑦ 仍可能被压字');
  ok(/return passed <= 4 \? 'done' : 'todo'/.test(brain), '未完成步骤没有明确状态');
  ok(/const starTone = flash > 0\.04 \? tone : phase === 'done' \? '143,208,255' : '186,202,214'/.test(brain),
    '完成/未开始没有分成冷色与暗灰（抵达瞬间才用健康色）');
  ok(/ctx\.fillText\('✓'/.test(brain), '完成步骤没有形状标识，只靠颜色');
  ok(/function drawSemanticLink\(ts\)/.test(brain) && /drawSemanticLink\(ts\);/.test(brain), '内外圈语义联动没接入绘制');
  ok(/const GATHER_STEPS = new Set\(\[3, 4, 7\]\)/.test(brain), '③/④/⑦ 没有汇聚到中心');
  ok(/function linkBoost\(key, ts\)/.test(brain) && /const boost = STEPS\[flowFrame\(ts\)\.toIdx\]\?\.sources\?\.includes\(name\) \? 1 : 0/.test(brain),
    '适配器星体没接当前步骤 sources 联动强度');
  ok(/const lit = Math\.min\(1, \(0\.55 \+ boost \* 0\.35 \+ emph \* 0\.45\) \* dim\)/.test(brain),
    '命中的适配器星体没有同步放大增亮');
  const progressFn = brain.match(/function drawStepProgress\(ts\) \{[\s\S]*?\n  \}/)?.[0] ?? '';
  ok(progressFn && /drawStepProgress\(ts\);/.test(brain), '缺九步总览进度轨道');
  // 2026-11-30 用户要求「进度条做成一条完整的」：单条圆角轨道、居中固定，不再分格。
  ok(/PROGRESS_Y = 398, PROGRESS_W = 408, PROGRESS_H = 8/.test(brain)
    && /const x = progressPos\.x, y = progressPos\.y/.test(progressFn),
    '进度条没做成一条完整轨道或没按用户要求做窄到 H=8');
  // 2026-11-30 19:16 用户要求：位置不限制，进度条拖动不再钳在固定画布内。
  ok(/const progressPos = \{ x: \(W - 408\) \/ 2, y: 398 \}/.test(brain)
    && /progressPos\.x = Math\.round\(p\.x - dragProgress\.dx\)/.test(brain)
    && /progressPos\.y = Math\.round\(p\.y - dragProgress\.dy\)/.test(brain)
    && !/Math\.max\(8, Math\.min\(W - PROGRESS_W/.test(brain),
    '进度条拖动仍被钳在固定画布内，没改成任意位置');
  ok(!/PROGRESS_CELL_W|PROGRESS_GAP/.test(brain) && !/const short = s\.name\.split/.test(progressFn),
    '进度条还停在分格/贴文字的旧形态');
  // 1-9 序号作为刻度嵌在同一条内，仍接三态。
  ok(/for \(let i = 0; i < STEPS\.length; i\+\+\)/.test(progressFn)
    && /const cell = PW \/ STEPS\.length/.test(progressFn)
    && /const phase = stepStateOf\(id, activeId\)/.test(progressFn),
    '整条进度轨道缺 1-9 刻度或没接三态');
  // 整体进度按 f.pos 推进；2026-11-30 19:16 用户要求去掉流动亮度，只保留渐变填充和小刻度点。
  ok(/Math\.max\(0, Math\.min\(1, f\.pos\)\) \* PW/.test(progressFn)
    && /ctx\.createLinearGradient\(x, 0, x \+ PW, 0\)/.test(progressFn)
    && /ctx\.arc\(x \+ fillW, y \+ PROGRESS_H \/ 2, 1\.2/.test(progressFn),
    '整条进度没按 f.pos 推进或缺渐变/小刻度点');
  ok(!/ctx\.globalCompositeOperation = 'lighter'/.test(progressFn)
    && !/const flow = \(ts \* 0\.00065\)/.test(progressFn)
    && /进度条流动不需要亮度/.test(brain),
    '进度条内部还在画高亮流动光带');
  ok(!/stepDetail/.test(brain) && !/FIELD_LABEL/.test(brain), '浮层文字逻辑没删干净');
});

check('脑区文字默认隐藏，悬停或锁定聚焦时才显示', () => {
  ok(/const showLabel = reveal > 0 && \(lastHoverRegion === key \|\| \(pinned && step && step\.region === key\)\)/.test(brain),
    '文字显隐条件不对：应仅悬停该脑区或锁定该脑区路径时显示');
  ok(/if \(showLabel\) \{[\s\S]{0,800}strokeText\(label/.test(brain), '文字绘制没有包在显隐条件里');
  ok(/const label = STEPS\.find\(\(s\) => s\.region === key\)\?\.name \?\? reg\.label/.test(brain), '悬停文字没有用九行流程原文');
  ok(/hoverRegion = hit\?\.region \?\? null/.test(brain), '鼠标悬停没有更新脑区命中状态');
});

check('悬停标签靠边弹出、停留 1 秒再缩回（2026-11-30 用户要求）', () => {
  ok(/const LABEL_HOLD_MS = 1000, LABEL_FADE_MS = 350/.test(brain), '缺停留 1s + 淡出参数');
  ok(/function hoverReveal\(ts\)/.test(brain) && /function labelRevealAt\(ts\)/.test(brain), '缺共用的停留系数函数');
  ok(/if \(t <= LABEL_HOLD_MS\) return 1/.test(brain), '鼠标离开后没有停留满 1s');
  ok(/1 - \(t - LABEL_HOLD_MS\) \/ LABEL_FADE_MS/.test(brain), '停留后没有平滑缩回');
  ok(/let lastHoverAt = -1e9/.test(brain) && /lastHoverAt = performance\.now\(\)/.test(brain), '没记录最后命中时间');
  ok(/lastHoverStepId = hit\.step \?\? null/.test(brain) && /lastHoverRegion = hit\.region \?\? null/.test(brain), '没记住最后悬停目标供延迟期显示');
  ok(/const slide = \(1 - reveal\) \* 10/.test(brain), '标签弹出没有滑入动画');
  ok(/ctx\.globalAlpha = reveal/.test(brain), '标签没有按显隐系数淡入淡出');
});

check('节点图标本身也停留 1 秒再缩回，不是 hover 一清空就弹回（2026-11-30 用户反馈）', () => {
  ok(/function activeStep\(ts\)/.test(brain) && /const focus = activeStep\(realTs\)/.test(brain) && /const step = activeStep\(realTs\)/.test(brain),
    '图标焦点没接真实时间戳，鼠标一离开立刻丢失');
  ok(/if \(ts != null && hoverReveal\(ts\) > 0\)/.test(brain) && /lastHoverStepId != null\) return STEPS\.find/.test(brain),
    '停留期内没继续沿用最后悬停的节点，图标会瞬间缩回');
  ok(/const emph = isFocus \? hoverReveal\(realTs\) : 0/.test(brain),
    '图标放大强度没接入真实时间停留系数');
  ok(/nodeR = \(5 \+ 2\.5 \* emph \+ 3\.5 \* flash\)/.test(brain), '图标半径没按停留系数与抵达闪光平滑缩放');
  ok(/flash > 0\.04 \? tone/.test(brain) && /flash > 0\.04 \|\| isFocus/.test(brain),
    '节点仍按 active 态提前高亮（应只在抵达瞬间 flash 才亮）');
  ok(!/flowActive \? 1 : 0/.test(brain) && !/stepStateOf\(s\.id, activeId\) === 'active'/.test(brain),
    '主光当前步骤还在走 active 提前常亮逻辑');
});

check('用户映射表：九步 Agent 流程齐全，每步都有路径与循环脉冲', () => {
  ok(/const STEPS = \[/.test(brain) && /const ROUTES = \{/.test(brain), '缺九步流程与路径表');
  for (const name of ['用户输入 / 环境感知', '记忆检索', '工作记忆 / 上下文', '规划 / 决策', '工具调用', '工具返回 / 观察', '反思 / 纠错', '情绪 / 优先级', '最终输出']) {
    ok(brain.includes(`name: '${name}'`), `缺流程环节「${name}」`);
  }
  for (let i = 1; i <= 9; i++) ok(brain.includes(`${i}: { d:`), `缺第 ${i} 条流程路径`);
  ok(/new Path2D\(r\.d\)/.test(brain) && /function samplePath\(d\)/.test(brain), '路径没有绘制与脉冲采样');
  ok(/const POS = \{/.test(brain), '缺脑区坐标表');
  ok(/focusStepId === hit\.step/.test(brain) && /s\.region === hit\.region/.test(brain), '步骤与脑区没有联动聚焦');
});

check('七脑区映射齐全，无数据的脑区不编造数值', () => {
  ok(/const REGIONS = \{/.test(brain), '缺脑区映射表');
  for (const key of ['sensory', 'language', 'memory', 'motor', 'affect', 'brainstem', 'cingulate']) {
    ok(brain.includes(`${key}:`) && /POS\[/.test(brain), `缺 ${key} 区`);
  }
  ok(/sources: \['audio', 'browser', 'weather'\]/.test(brain), '感知皮层没接音频/浏览器/天气');
  ok(/sources: \['qq', 'tts', 'brain'\]/.test(brain), '语言区没接 QQ/TTS/脑事件');
  ok(/sources: \[\], field: null/.test(brain), '情绪区没有数据源时应留空');
  ok(/没有 token\/置信度\/纠错事件/.test(brain), '无真实字段的指标没有明确说明');
  ok(/const value = stepValue\(s, state\)/.test(brain), '流程强度没有按健康快照驱动');
});

check('信息面板已移除：没有步骤条、详情卡、计数条、适配器芯片', () => {
  ok(!/id="steps"/.test(brain) && !/id="detail"/.test(brain), '步骤条/详情卡还在');
  ok(!/id="summary"/.test(brain) && !/id="adapters"/.test(brain), '计数条/适配器芯片还在');
  ok(!/class="step"/.test(brain) && !/d-kicker/.test(brain), '旧信息面板样式残留');
  ok(!/id="note"/.test(brain), '说明文字残留');
});

check('数据走既有 hub:status 只读通道，不新开 IPC', () => {
  ok(/window\.desk\?\.getStatus\?\.\(\)/.test(brain) && /status\?\.health/.test(brain), '大脑没从 getStatus 读 health');
  ok(/ipcMain\.handle\('hub:status'/.test(mainJs) && /health: readHealthSnapshot\(\)/.test(mainJs),
    'hub:status 没附带 health 快照');
  ok(/readFileSync\(path\.join\(dataDir, 'health\.json'\), 'utf8'\)/.test(mainJs), '没有按固定路径只读 health.json');
  ok(!/ipcMain\.handle\(['"]health:/.test(mainJs) && !/ipcMain\.on\(['"]health:/.test(mainJs), '不该为大脑新开 health IPC');
  ok(!/panelOpenHealth|getHealth\s*\(/.test(brain), '不该新造读取 API');
});

check('面板装配：PANEL_SIZES 有 brain，独立加载 brain.html，菜单能打开', () => {
  ok(/brain: \{ w: 720, h: 760 \}/.test(mainJs), 'PANEL_SIZES 缺 brain 尺寸');
  ok(/if \(kind === 'brain'\) w\.loadFile\(path\.join\(__dirname, 'ui', 'brain\.html'\)\)/.test(mainJs),
    'brain 面板没加载独立页面');
  ok(/id: 'local\.brain', petal: 'fix'/.test(app), '「设置与修复」里缺入口');
  ok(/if \(item\.id === 'local\.brain'\) \{ api\.panelOpen\?\.\('brain'\)/.test(app), '入口没复用 panel:open');
  ok(/panelClose\?\.\('brain'\)/.test(brain), 'frameless 面板没有关闭按钮');
  ok(/header \{[\s\S]{0,300}-webkit-app-region: drag/.test(brain), 'frameless 面板没有拖拽区，开出来拖不动');
  ok(/#brainClose \{[^}]*-webkit-app-region: no-drag/.test(brain), '关闭按钮被拖拽区吞掉');
});

check('九步圆点升格为星体：四角星芒 + 光晕 + 白热内核，与脑区柔球分层（2026-11-30）', () => {
  ok(/function drawStepStar\(x, y, r, tone, state, flash, emph, quiet\)/.test(brain), '缺九步星体绘制函数');
  ok(/drawStepStar\(rn\.x, rn\.y, nodeR, starTone, phase, flash, emph, quiet\)/.test(brain),
    '九步节点没接上星体绘制');
  ok(/const spike = r \* 2\.5 \* \(1 \+ flash \* 0\.7 \+ emph \* 0\.25\)/.test(brain), '星芒没随抵达闪光/hover 伸长');
  ok(/for \(let k = 0; k < 4; k\+\+\)/.test(brain) && /ctx\.moveTo\(x \+ ux \* spike/.test(brain),
    '没有四角星芒');
  ok(/const haloR = r \* \(2\.0 \+ flash \* 1\.1 \+ emph \* 0\.35\)/.test(brain), '缺柔光晕与抵达外扩');
  ok(/const coreR = r \* 0\.78/.test(brain) && /rgba\(255,255,255,/.test(brain), '缺白热内核');
  ok(/const bright = state === 'done' \? 0\.46 : 0\.4/.test(brain),
    '节点常态没统一压暗（应只靠抵达闪光提亮）');
  ok(/ctx\.globalCompositeOperation = 'lighter'/.test(brain) && /ctx\.globalCompositeOperation = prev/.test(brain),
    '星体没用 lighter 叠加或没恢复混合模式');
  ok(/ctx\.strokeText\(String\(s\.id\)/.test(brain), '序号没有深色描边，亮核上看不清');
  // 两条绘制路径并存：九步带芒、脑区无芒，语义分层不打架。
  const planetFn = brain.slice(brain.indexOf('function drawPlanetNode'), brain.indexOf('function drawRegions'));
  ok(/function drawPlanetNode\(/.test(brain) && !/spike/.test(planetFn),
    '脑区星不该长出与步骤星相同的星芒');
});

check('脑区星体：去掉粒子星环 + 主光抵达对应脑区才亮（2026-11-30）', () => {
  ok(!/const nodeRings = \(\(\) =>/.test(brain), '星环粒子表还没删');
  ok(!/NODE_PHASE/.test(brain), '星环相位表还没删');
  ok(!/NODE_PALETTES/.test(brain), '实体球调色板没删干净，空灵光晕流不该有深色硬边界');
  ok(/function drawPlanetNode\(x, y, planetR, tone, breathe, flash\)/.test(brain), '星体绘制函数没改成闪光签名');
  ok(/function stepFlash\(f, id\)/.test(brain) && /if \(id === f\.toIdx \+ 1\)/.test(brain), '缺步骤抵达闪光判定');
  ok(/\(f\.phase - 0\.86\) \/ 0\.14/.test(brain) && !/f\.phase - 0\.72\) \/ 0\.28/.test(brain),
    '闪光窗口还是旧的「提前 0.28 段就亮」，没改成抵达瞬间才冲亮');
  ok(/if \(id === f\.fromIdx \+ 1\)/.test(brain) && /1 - f\.phase \/ 0\.42/.test(brain),
    '缺抵达后的渐灭余辉（应暗→亮→灭，不是瞬间归零）');
  ok(/const bright = state === 'done' \? 0\.46 : 0\.4/.test(brain) && /flash \* 1\.15 \+ emph \* 0\.6/.test(brain),
    '节点常态还在按 active 提前常亮，没统一压暗');
  ok(/function regionFlash\(key, ts\)/.test(brain) && /const f = flowFrame\(ts\), to = STEPS\[f\.toIdx\], from = STEPS\[f\.fromIdx\]/.test(brain), '脑区闪光没接主数据光');
  ok(/to\.region === key \? stepFlash\(f, to\.id\) : 0/.test(brain) && /from\.region === key \? stepFlash\(f, from\.id\) : 0/.test(brain),
    '只有对应步骤的脑区才该闪（含抵达余辉）');
  ok(/const flash = Math\.max\(regionFlash\(key, ts\), linkBoost\(key, ts\) \* 0\.55\)/.test(brain)
    && /drawPlanetNode\(pos\.x, pos\.y, r \* 0\.44 \* scale, tone, breathe, flash\)/.test(brain), '行星没接上抵达闪光与语义联动');
  ok(/const lit = Math\.min\(1\.35, breathe \+ flash \* 0\.4\)/.test(brain), '闪光没有提升星体亮度');
  ok(/if \(flash > 0\.002\)/.test(brain) && /const bloom = ctx\.createRadialGradient/.test(brain), '缺抵达时的白热泛光');
  ok(!/ctx\.arc\(x, y, r, 0, TAU\); ctx\.stroke\(\)/.test(brain), '实线圆环不该存在');
  ok(!/function pupilOffset\(/.test(brain) && !/pointerWorld/.test(brain), '还在用鼠标凝视，节点没摆脱鼠标');
  ok(/const sdx = CX - x, sdy = CY - y/.test(brain) && /const lx = sdx \/ sd, ly = sdy \/ sd/.test(brain), '光照没有按行星到太阳的方向算');
  ok(/const hx = x \+ lx \* bodyR \* 0\.24, hy = y \+ ly \* bodyR \* 0\.24/.test(brain), '白热内核没有偏朝太阳一侧');
  ok(/ctx\.arc\(hx, hy, hr, 0, TAU\)/.test(brain), '白热内核没有绘制');
});

check('适配器轨道星体：10 个适配器走第 4 轨绕中心太阳，可点选/可调大小（2026-11-30 22:0x；12-01 +AstrBot/NapCat）', () => {
  ok(/const ADAPTERS = \{/.test(brain) && /const ADAPTER_NAMES = Object\.keys\(ADAPTERS\)/.test(brain),
    '缺适配器元数据表与名称清单');
  for (const n of ['browser', 'audio', 'weather', 'qq', 'tts', 'wechat', 'brain', 'exec', 'astrbot', 'napcat']) {
    ok(new RegExp('\\b' + n + ':\\s*\\{ label:').test(brain), `适配器 ${n} 没有元数据条目`);
    ok(new RegExp('data-kind="adapter" data-id="' + n + '"').test(brain), `面板缺适配器 ${n} 的 tag`);
  }
  ok(/wechat: \['language'\]/.test(brain), 'HOME 没补齐 wechat，微信适配器会归错脑区');
  ok(/astrbot: \['language'\], napcat: \['language'\]/.test(brain), 'HOME 没给 AstrBot/NapCat 归脑区');
  ok(!/meta\.host|ap\.host|const host = planetPos/.test(brain), '还留着绕宿主脑区的卫星逻辑');
  ok(/function adapterPos\(name, ts\)/.test(brain) && /i \* TAU \/ ADAPTER_NAMES\.length/.test(brain)
    && /orbitPoint\(orbits\[3\], a, 3, ts\)/.test(brain) && /ts \* 0\.00004/.test(brain),
    '适配器星体没有均匀分布绕第 4 轨公转');
  ok(/rx: 212, ry: 96, dashed: true/.test(brain), '缺第 4 条适配器专属轨道');
  ok(/orbits: \[1, 1, 1, 1\]/.test(brain) && /i < 4\) elemSize\.orbits\[i\] = normSize\(v\)/.test(brain),
    '第 4 轨没纳入大小体系与持久化');
  ok(/data-kind="orbit" data-id="3" type="button">适配轨/.test(brain) && /id="tiltRange3"/.test(brain),
    '面板缺适配轨 tag 与倾角滑块');
  ok(/function drawAdapterStar\(x, y, r, tone, lit, label, emph\)/.test(brain)
    && /drawAdapterStar\(ap\.x, ap\.y, r, tone, lit, meta\.label, emph\)/.test(brain),
    '缺适配器星体绘制函数或未接入绘制链');
  ok(/const tone = on \? '127,216,168' : '255,143,143'/.test(brain), '星体没有在线绿/离线红状态色');
  ok(/if \(!\(name in \(adapters \?\? \{\}\)\)\) continue/.test(brain), '未上报的适配器仍被画成假星体');
  // 选中与数值调大小：elemSize/sizeOf/setSize/selLabel/hitTest/drawSelHint/reset 全链路
  ok(/adapters: Object\.fromEntries\(ADAPTER_NAMES\.map/.test(brain) && /if \(kind === 'adapter'\) return elemSize\.adapters\[id\] \?\? 1/.test(brain)
    && /else if \(kind === 'adapter'\) elemSize\.adapters\[id\] = s/.test(brain), '适配器尺寸倍率没进 sizeOf/setSize');
  ok(/for \(const \[k, v\] of Object\.entries\(o\.adapters \?\? \{\}\)\) if \(ADAPTERS\[k\]/.test(brain), '适配器尺寸倍率没持久化加载');
  ok(/if \(sel\.kind === 'adapter'\) return '适配器星体 '/.test(brain), '选中标签没接适配器');
  ok(/return \{ kind: 'adapter', id: name, adapter: name \}/.test(brain), '命中测试没接适配器星体');
  ok(/hoverAdapter = hit\?\.adapter \?\? null/.test(brain), '悬停高亮没接适配器');
  ok(/sel\.kind === 'adapter'\) \{[\s\S]{0,160}adapterPos\(sel\.id, ts\)/.test(brain), '选中提示没画在适配器星体上');
  ok(/for \(const k of Object\.keys\(elemSize\.adapters\)\) elemSize\.adapters\[k\] = 1/.test(brain), '重置没复位适配器尺寸');
  ok(/hit\.adapter != null/.test(brain), '适配器命中不该锁定步骤聚焦');
});

check('脑区星体：去掉泡泡外壳，只留能量球与白热内核（2026-11-30 22:1x）', () => {
  ok(/ctx\.globalCompositeOperation = 'lighter'/.test(brain) && /ctx\.globalCompositeOperation = prevComposite/.test(brain), '没有用 lighter 叠加且未恢复原合成模式');
  ok(!/const auraR = planetR/.test(brain) && !/const fres = ctx\.createRadialGradient/.test(brain), '脑区星体外面还套着柔光雾/菲涅尔泡泡壳');
  ok(/用户「脑区的泡泡不要了」/.test(brain), '没写清去掉泡泡的改动缘由');
  ok(/const body = ctx\.createRadialGradient\(/.test(brain) && /body\.addColorStop\(1, 'rgba\(' \+ tone \+ ',0\)'\)/.test(brain), '能量球边缘没有全透明，存在实体硬边界');
  ok(/const core = ctx\.createRadialGradient\(hx, hy, 0, hx, hy, hr\)/.test(brain) && /core\.addColorStop\(0, 'rgba\(255,255,255/.test(brain), '缺白热内核');
  ok(!/body\.addColorStop\(1, pal\[3\]\)/.test(brain) && !/pal\[0\]/.test(brain), '还在用实体球调色板的深色边界');
});

check('太阳系运转：七行星公转 + 中心太阳 + 内圈步骤 + 星轨传导（2026-11-30）', () => {
  // 七脑区绑椭圆轨道，按 POS 方位反算初相位，内快外慢地公转。
  ok(/const PLANETS = \{/.test(brain), '缺脑区到轨道的绑定表');
  // 共面星盘：三条轨道共用倾角与进动，行星绘制与轨道绘制读同一个盘面角。
  ok(/const ORBIT_TILTS = \[-16, -16, -16, -16\]/.test(brain) && /const ORBIT_PRECESS = 0\.000006/.test(brain), '缺四条轨道各自倾角与共用进动');
  ok(/function orbitDeg\(oi, ts\)[\s\S]{0,80}ORBIT_TILTS\[oi\] \+ ts \* ORBIT_PRECESS/.test(brain)
    && /orbitPoint\(o, a, p\.orbit, ts\)/.test(brain), '行星与轨道没有共用同一基点角度');
  ok(!/o\.deg|o\.sp\b/.test(brain), '还在用各轨道独立倾角/进动，星盘没有共面');
  ok(/function planetPos\(key, ts\)/.test(brain), '缺行星位置计算函数');
  ok(/const phase0 = Math\.atan2\(ay \/ o\.ry, ax \/ o\.rx\)/.test(brain), '没有用 POS 方位反算轨道初相位');
  ok(/return \(phase0 \+ ts \* ORBIT_SPEED\[p\.orbit\] \* p\.dir\) \/ TAU/.test(brain) && /const a = planetPhase\(key, ts\) \* TAU/.test(brain), '行星没有随时间公转');
  ok(/const ORBIT_SPEED = \[/.test(brain), '缺内快外慢的公转周期表');
  ok(/key, reg, pos: planetPos\(key, ts\) \}/.test(brain) && !/\.sort\(\(a, b\) => b\.pos\.depth/.test(brain),
    '脑区绘制没接动态轨道位置/还在按深度排序');
  ok(/function adapterPos\(name, ts\)/.test(brain) && /orbitPoint\(orbits\[3\], a, 3, ts\)/.test(brain),
    '适配器星体没绕中心太阳走第 4 轨');
  ok(/for \(const key of Object\.keys\(REGIONS\)\) \{[\s\S]{0,160}const pos = planetPos\(key, lastTs\)/.test(brain),
    '命中测试没按当前帧行星位置算');
  ok(/lastTs = flowClock;/.test(brain), '没把统一动画时钟记录给命中测试用');
  // 中心神经太阳（2026-11-30 用户要求）：突触网络成为太阳本体，神经纤维放射替代恒星芒，信号沿突触流动。
  ok(/const corona = ctx\.createRadialGradient\(CX, CY, SR \* 0\.55/.test(brain), '中心没有神经太阳的衬底辉光');
  ok(/const SR = R \* elemSize\.sun/.test(brain) && /const SR = R \* elemSize\.sun;  \/\/ 太阳倍率/.test(brain),
    '中心太阳没接上滚轮调大小的倍率');
  ok(/for \(let i = 0; i < 14; i\+\+\)/.test(brain) && /ctx\.rotate\(ts \* 0\.000012\)/.test(brain)
    && /ctx\.quadraticCurveTo\(/.test(brain), '柔和神经薄雾没有缓慢转动');
  ok(/const coronaParticles = \(\(\) => \{/.test(brain) && /rng\(20261130\)/.test(brain), '缺确定性种子的神经递质粒子');
  ok(/for \(let i = 0; i < 72; i\+\+\)/.test(brain), '神经递质粒子数不对');
  ok(!/神圣十字星芒/.test(brain) && !/突触小结/.test(brain)
    && /柔和神经薄雾/.test(brain) && /中心太阳像病毒/.test(brain), '病毒状尖刺/末端小球没删干净');
  ok(/const plasma = ctx\.createRadialGradient/.test(brain) && /const alpha = \(front \? 0\.07 \+ e\.j \* 0\.15/.test(brain),
    '缺等离子雾或突触对比度没压低');
  ok(/神经冲动/.test(brain) && /\(ts \* 0\.0004 \+ e\.j\) % 1/.test(brain), '突触上没有流动的信号亮点');
  ok(/胞体节点/.test(brain) && /rad \* 1\.6/.test(brain), '胞体节点没有发光光晕');
  ok(/const travel = \(ts \* p\.speed\) % \(p\.maxDist - p\.dist\)/.test(brain), '神经递质粒子没有按时间向外飘散');
  ok(!/corona\.addColorStop\(0\.65, 'rgba\(143,190,255/.test(brain) && !/glow\.addColorStop\(0\.38, 'rgba\(143,208,255/.test(brain), '太阳外面还有蓝色日冕/光晕');
  ok(!/rgba\(191,228,255/.test(brain) && !/rgba\(224,244,255/.test(brain), '神经球外壳还有蓝色粒子/连线');
  // 九步骤点挪到内圈环，samplePath 支持 Q 弧线。
  ok(/九步骤环（2026-11-30 可读性修正）/.test(brain), '步骤环没有外扩可读性说明');
  ok(/const tok = d\.match\(\/\[MLCQ\]\|\-/.test(brain) && /cmd === 'Q'/.test(brain), '采样函数没支持内圈弧线 Q 命令');
  // 轨道流光（2026-11-30 15:54 用户要求三条都有）：内快外慢、相位错开，前方虚线底仍在。
  ok(/轨道流光（2026-11-30 15:54 用户要求三条都有）/.test(brain), '轨道流光说明没写入');
  ok(/const FLOW_SPEEDS = \[0\.000058, 0\.000045, 0\.000034, 0\.000026\]/.test(brain)
    && /const head = \(ts \* FLOW_SPEEDS\[oi\] \+ oi \* 0\.33\) % 1/.test(brain),
  '四条轨道没有各自速度/相位错开的流光');
  ok(!/FLOW_ORBIT/.test(brain) && !/oi === FLOW_ORBIT/.test(brain), '旧的单条流光限制还残留');
  ok(/const ORBIT_STARS = 48/.test(brain), '轨道星点采样缺失');
  ok(/const orbitPt = \(o, a, oi\) =>/.test(brain) && /const hp = orbitPt\(o, head \* TAU, oi\)/.test(brain),
    '轨道光头部没有连续采样');
  ok(/const TAIL = 20, STEP = 1\.05/.test(brain) && /fade = ratio \* ratio/.test(brain), '轨道尾迹没有渐隐');
  ok(/const ORBIT_COLORS = \[/.test(brain)
    && /dash: '143,208,255'/.test(brain) && /dash: '255,214,140'/.test(brain) && /dash: '255,150,150'/.test(brain),
  '三条轨道没有内蓝/中金/外红三色');
  ok(/const col = ORBIT_COLORS\[oi\]/.test(brain)
    && /rgba\(' \+ col\.dash \+ ','/.test(brain) && /rgba\(' \+ col\.flow \+ ','/.test(brain)
    && /rgba\(' \+ col\.star \+ ','/.test(brain) && /rgba\(' \+ col\.head \+ ','/.test(brain),
  '虚线/星点/流光/光点没有跟随各轨道主题色');
  ok(!/orbitFlash/.test(brain), '旧抵达闪光逻辑还残留');
  // 外轨虚线可见性：基础亮度按轨道递增，外轨虚线段加长。
  ok(/const DASH_BASE = \[0\.2, 0\.24, 0\.3, 0\.22\]/.test(brain)
    && /Math\.min\(0\.46, DASH_BASE\[oi\] \* dim \* boost\)/.test(brain),
  '外轨虚线没有提亮');
  ok(/setLineDash\(oi === orbits\.length - 1 \? \[4, 4\] : \[3, 4\]\)/.test(brain), '外轨虚线段没有加长');
});

check('意识海纯 2D 背景：扁平同心椭圆 + 三层星尘亮度分层（2026-11-30 20:13 用户要求不要伪 3D）', () => {
  ok(/纯平面 2D 坐标/.test(brain), '缺纯 2D 坐标说明');
  ok(!/function seaCamera\(/.test(brain) && !/function project3D\(/.test(brain), '还留着球面/透视投影函数');
  ok(/function projectSea\(p\)/.test(brain) && /const SEA_SCALE = 380/.test(brain), '缺扁平星海投影');
  ok(!/cam\.focal|cam\.dist|const depth = /.test(brain), '还留着透视除法 focal/depth');
  ok(/for \(let layer = 0; layer < 3; layer\+\+\)/.test(brain) && /const count = \[90, 70, 45\]\[layer\]/.test(brain),
    '粒子不是三层');
  ok(!/\.sort\(\(a, b\) => b\.s\.depth/.test(brain), '粒子还在按深度排序（伪 3D 画家算法）');
  ok(/function drawSea\(ts, dim\)/.test(brain) && /drawSea\(ts, dim\);/.test(brain), '意识海层没接入绘制');
  ok(/ctx\.ellipse\(CX, CY, rx, ry, 0, 0, TAU\)/.test(brain), '缺扁平同心椭圆网格');
  ok(/for \(let b = 0; b < 3; b\+\+\)/.test(brain) && /createRadialGradient/.test(brain), '缺体积光柱');
  ok(/const FRAME_MS = 1000 \/ 30/.test(brain), '帧率约束被破坏');
});

check('纯平面 2D 主场景：单画布扁平椭圆轨道，无 WebGL/无伪 3D 投影（2026-11-30 20:13 用户要求）', () => {
  // 单画布：#gl3d/WebGL/three.js 全部移除，所有元素画在 #sky 一层。
  ok(!/<canvas id="gl3d"/.test(brain) && /<canvas id="sky"/.test(brain), 'WebGL 底层画布没删干净');
  ok(!/getContext\(['"]webgl['"]/.test(brain) && !/new THREE|import\(['"]three/.test(brain), '不该有 WebGL/three.js');
  ok(!/const M4 = \{|perspective\(fovy|lookAt\(eye|buildSphere\(|buildRing\(|function drawGL\(/.test(brain),
    '真 3D 矩阵/几何/渲染代码没删干净');
  // 纯 2D 投影：sceneXY 原样返回、projectSea 扁平、无透视除法/深度排序。
  ok(/function sceneXY\(x, y, ts, z = 0\) \{\s*return \{ x, y, z: 0, depth: 0, k: 1 \}/.test(brain),
    'sceneXY 没压平成纯 2D');
  ok(!/project3D\(|seaCamera\(|sceneCamera\(|ringWorld\(|ringParallelRad\(|projectedEllipseAngle\(/.test(brain),
    '还留着伪 3D 相机/主轴补偿函数');
  ok(!/segs\.sort\(|nodeProj\[b\.id\]\.depth|\.sort\(\(a, b\) => b\.pos\.depth/.test(brain),
    '轨道/九步节点/行星还在按深度排序（伪 3D 遮挡）');
  // 轨道与九步环：扁平椭圆点绕中心旋转，无近大远小。
  ok(/function orbitPoint\(o, a, oi, ts\)/.test(brain)
    && /CX \+ Math\.cos\(a\) \* o\.rx \* m, py = CY \+ Math\.sin\(a\) \* o\.ry \* m/.test(brain),
    '轨道点没走纯 2D 扁平椭圆');
  ok(/function ringXY\(x, y, ts\)/.test(brain)
    && /CX \+ \(x - CX\) \* m, y: CY \+ \(y - CY\) \* m/.test(brain)
    && /spinScreen\(p, \(RING_BASE_DEG \+ ringTilt\) \* Math\.PI \/ 180\)/.test(brain),
    '九步环没走纯 2D 平面缩放+旋转');
  // 单画布绘制：draw() 里不透明底 + 全部 2D 元素，无 drawGL 分支。
  ok(/ctx\.fillStyle = '#03060b'; ctx\.fillRect\(-4000, -4000, 8000, 8000\)/.test(brain), '缺平面不透明底');
  ok(/drawBackground\(ts, dim\);[\s\S]{0,120}drawSea\(ts, dim\);[\s\S]{0,120}drawOrbits\(ts, dim\);/.test(brain),
    '平面元素绘制链没接上');
});

check('状态带已移除：截图中的「步骤 X→Y … 时间」整块不再显示（2026-11-30 用户要求）', () => {
  ok(!/id="statusStrip"/.test(brain) && !/id="stepChip"/.test(brain) && !/id="stepName"/.test(brain),
    '状态带 HTML 没删干净');
  ok(!/id="stepFrom"/.test(brain) && !/id="stepState"/.test(brain) && !/id="statusTime"/.test(brain),
    '状态带子字段没删干净');
  ok(!/function updateStatus\(/.test(brain) && !/lastStatusKey/.test(brain) && !/toLocaleTimeString/.test(brain),
    '状态带的 JS 更新逻辑没删干净');
  ok(!/#stepState\[data-state="arrive"\]/.test(brain), '状态带的 CSS 没删干净');
});

check('青蓝行式面板：分区 + 元素 tag 可点选高亮 + 面板内改数值（2026-11-30 18:08）', () => {
  ok(/id="elemSect"[\s\S]{0,4200}id="paramSect"/.test(brain) && /class="sectTitle"/.test(brain),
    '面板没按参考图做分区行式结构');
  ok(/border:1px solid rgba\(74,176,214,\.38\)/.test(brain) && /color:#7fe6ff/.test(brain)
    && /\.elemTag\.on \{/.test(brain), '面板不是青蓝风格或缺 tag 选中高亮边框');
  const tags = (brain.match(/class="elemTag" data-kind=/g) ?? []).length;
  ok(tags === 33, `元素 tag 数不对（应 33：太阳/环/进度条+9 步星+7 脑区+10 适配器（含 AstrBot/NapCat）+4 轨道，实际 ${tags}）`);
  ok(/\['sun','ring','progress'\]/.test(brain) === false
    && /data-kind="sun" data-id="sun"/.test(brain) && /data-kind="step" data-id="9"/.test(brain)
    && /data-kind="region" data-id="cingulate"/.test(brain) && /data-kind="orbit" data-id="2"/.test(brain),
    '元素 tag 没覆盖四类可选元素');
  ok(/for \(const t of elemTags\) \{[\s\S]{0,400}sel = \{ kind, id \}/.test(brain)
    && /t\.classList\.toggle\('on', on\)/.test(brain), '点 tag 没选中或没同步高亮');
  ok(/kind === 'step'[\s\S]{0,40}'orbit'[\s\S]{0,60}Number\(t\.dataset\.id\)/.test(brain),
    '步骤/轨道 tag 的 id 没转数字，命中会对不上');
  ok(/if \(sel && sel\.kind === kind && String\(sel\.id\) === String\(id\)\) sel = null/.test(brain),
    '再点同一 tag 没取消选中');
  ok(/id="selSizeValue"[^>]*type="number" step="any"[^>]*disabled/.test(brain)
    && /selSizeEl\?\.addEventListener\('input'/.test(brain), '面板内数值框没接即时调整');
});

check('控制面板可拖动：把手移动面板、位置持久化、重置复原（2026-11-30 18:02）', () => {
  ok(/id="barHandle"[^>]*aria-label="拖动移动控制面板"/.test(brain) && /cursor:move/.test(brain), '缺可拖动把手');
  ok(/function applyPanelPos\(x, y\)/.test(brain) && /speedBarEl\.style\.left = Math\.round\(x\)/.test(brain)
    && /speedBarEl\.style\.bottom = 'auto'/.test(brain), '拖动没改成 left/top 绝对定位');
  ok(/barHandleEl\?\.addEventListener\('mousedown'/.test(brain) && /panelDrag = \{ dx: e\.clientX/.test(brain),
    '把手没接鼠标抓取');
  ok(/Math\.max\(0, Math\.min\(window\.innerWidth - vw/.test(brain)
    && /Math\.max\(0, Math\.min\(window\.innerHeight - vh/.test(brain), '拖动位置没按缩放后的尺寸钳制在视口内');
  ok(/if \(panelDrag\) \{[\s\S]{0,420}savePanelPos\(\);\s*\}/.test(brain)
    && /localStorage\.setItem\(PANEL_POS_KEY/.test(brain) && /loadPanelPos\(\)/.test(brain), '面板位置没持久化/恢复');
  ok(/#speedBar\.dragging \{ transition:none; \}/.test(brain)
    && /function schedulePanelMove\(x, y\)/.test(brain)
    && /panelMoveRaf = requestAnimationFrame/.test(brain)
    && /panelDrag = \{ dx: e\.clientX - r\.left, dy: e\.clientY - r\.top, w, h \}/.test(brain),
    '拖动没有去 left/top 过渡、rAF 合批或缓存尺寸，仍会卡顿');
  ok(/function resetPanelPos\(/.test(brain) && /resetPanelPos\(\);/.test(brain)
    && /PANEL_POS_KEY/.test(brain), '重置没复原面板位置');
});

check('控制面板缩放置边：按钮/数值/拖角缩放、贴边收条、悬停展开（2026-11-30 18:43）', () => {
  ok(/id="panelScaleDown"/.test(brain) && /id="panelScaleUp"/.test(brain)
    && /id="panelScaleValue"[^>]*type="number"[^>]*min="0\.5"[^>]*max="2"/.test(brain),
  '面板缩放按钮/数值框缺失或量程不对');
  ok(/id="panelResizer"[^>]*aria-label="拖动缩放控制面板"/.test(brain)
    && /#panelResizer \{[^}]*cursor:nwse-resize/.test(brain), '右下角拖角缩放没接上');
  ok(/function applyPanelScale\(v, persist = true\)/.test(brain)
    && /speedBarEl\.style\.setProperty\('--panel-scale', String\(next\)\)/.test(brain)
    && /speedBarEl\.style\.transform = 'scale\(' \+ next \+ '\)'/.test(brain)
    && /transform:scale\(var\(--panel-scale\)\)/.test(brain), '面板整体缩放没作用到 CSS');
  ok(/panelScaleInput\?\.addEventListener\('input'/.test(brain)
    && /panelResizerEl\?\.addEventListener\('mousedown'/.test(brain)
    && /\$\('#panelScaleDown'\)\?\.addEventListener\('click'/.test(brain), '缩放控件没接即时反馈');
  ok(/#speedBar\.collapsed \{ width:132px; \}/.test(brain)
    && /#speedBar\.collapsed \.panelSect, #speedBar\.collapsed #panelResizer, #speedBar\.collapsed \.handleTools \{ display:none; \}/.test(brain)
    && /#speedBar\.docked \{/.test(brain), '靠边收条样式缺失');
  ok(/function detectDockSide\(/.test(brain)
    && /r\.left <= DOCK_EDGE/.test(brain) && /r\.right >= window\.innerWidth - DOCK_EDGE/.test(brain)
    && /r\.top <= DOCK_EDGE/.test(brain) && /r\.bottom >= window\.innerHeight - DOCK_EDGE/.test(brain),
  '四边吸附判定缺失');
  ok(/function setPanelDock\(side\)/.test(brain) && /function expandDock\(/.test(brain)
    && /function collapseDockSoon\(/.test(brain)
    && /speedBarEl\?\.addEventListener\('mouseenter', expandDock\)/.test(brain)
    && /speedBarEl\?\.addEventListener\('mouseleave', collapseDockSoon\)/.test(brain),
  '贴边收条/悬停展开/离开缩回没接上');
  ok(/scale: panelScale, dock: panelDock/.test(brain)
    && /panelScale = 1;/.test(brain) && /speedBarEl\.style\.setProperty\('--panel-scale', '1'\)/.test(brain),
  '缩放与贴边状态没持久化或没被重置复原');
});

check('运行速度滑块：底部控制条内、即时生效且拖滑块不跳相位（2026-11-30）', () => {
  ok(/id="speedBar"/.test(brain) && /id="speedRange"/.test(brain), '底部速度控制条缺失');
  ok(/id="speedRange"[^>]*type="range"[^>]*min="0\.25"[^>]*max="3"/.test(brain), '速度滑块量程不对');
  ok(/id="speedValue"[^>]*type="number" step="any"/.test(brain)
    && !/id="speedValue"[^>]*min=/.test(brain), '速度数值框没放开倍数限制');
  ok(/speedValue\?\.addEventListener\('input'/.test(brain)
    && /speedValue\?\.addEventListener\('change', commitSpeedText\)/.test(brain),
    '速度数值框没接即时生效');
  ok(/let flowSpeedMul = 1, flowClock = 0/.test(brain) && /flowClock \+= dt \* flowSpeedMul/.test(brain),
    '没有用累计时钟，拖倍率会让主光跳相位');
  ok(/advanceFlow\(ts\);/.test(brain) && /const x = \(flowClock \* FLOW_SPEED\) % 1 \* STEPS\.length/.test(brain),
    '主数据光没接上速度倍率');
  ok(/Math\.min\(100, ts - lastFlowTs\)/.test(brain), '切后台回来没有钳住时间差，动画角度会跳');
  ok(/function draw\(ts, realTs\)/.test(brain) && /draw\(flowClock, ts\)/.test(brain)
    && /drawOrbits\(ts, dim\)/.test(brain) && /drawRegions\(ts, lastAdapters \?\? \{\}, step, dim\)/.test(brain)
    && /drawStepProgress\(ts\)/.test(brain), '星体/轨道/进度条没全走统一动画时钟');
  ok(/const step = activeStep\(realTs\)/.test(brain)
    && /const emph = isFocus \? hoverReveal\(realTs\) : 0/.test(brain),
    '悬停停留还在用动画时钟，调速会改变停留时长');
  ok(/localStorage\.setItem\('brain\.flowSpeed'/.test(brain), '速度选择没被记住');
});

check('速度与缩放倍数不限：数值框任意正数、滑块自动扩量程（2026-11-30 20:40）', () => {
  ok(/function isMul\(v\) \{ return Number\.isFinite\(v\) && v > 0; \}/.test(brain), '缺正数倍率校验');
  ok(/function fmtMul\(v\)/.test(brain) && /v\.toPrecision\(8\)/.test(brain), '倍率显示没有保留精度（极小/极大值会被抹成 0）');
  ok(/function syncMulRange\(rangeEl, n, lo0, hi0\)/.test(brain)
    && /const lo = Math\.min\(lo0, n \/ 2\), hi = Math\.max\(hi0, n \* 2\)/.test(brain)
    && /rangeEl\.min = String\(lo\)/.test(brain) && /rangeEl\.max = String\(hi\)/.test(brain),
    '键入超界时滑块没自动扩量程');
  ok(/syncMulRange\(speedRange, mul, 0\.25, 3\)/.test(brain)
    && /syncMulRange\(zoomRange, mul, 0\.5, 2\)/.test(brain), '速度/缩放没接自动扩量程');
  ok(!/Math\.min\(3, Math\.max\(0\.25, v\)\)/.test(brain) && !/Math\.min\(2, Math\.max\(0\.5, v\)\)/.test(brain)
    && !/v >= 0\.25 && v <= 3/.test(brain) && !/v >= 0\.5 && v <= 2/.test(brain),
    '键入数值还在按旧范围钳制');
  ok(!/saved >= 0\.25 && saved <= 3/.test(brain) && !/saved >= 0\.5 && saved <= 2/.test(brain),
    '读回记忆倍率时还在按旧范围过滤');
});

check('四条轨道独立偏转：四根滑块各改一条、记忆选择（2026-11-30）', () => {
  ok(/const ORBIT_TILTS = \[-16, -16, -16, -16\]/.test(brain), '四条轨道没有各自的角度数组');
  for (const i of [0, 1, 2, 3]) {
    ok(new RegExp(`id="tiltRange${i}"[^>]*class="tiltRange"[^>]*min="-90"[^>]*max="90"`).test(brain),
      `第 ${i + 1} 条轨道偏转滑块量程不对`);
    ok(new RegExp(`id="tiltValue${i}"[^>]*type="number"[^>]*min="-90"[^>]*max="90"`).test(brain),
      `第 ${i + 1} 条轨道角度不能直接键入`);
  }
  ok(/tiltRanges\.forEach\(\(range, i\) => range\?\.addEventListener\('input'/ .test(brain), '滑块没有即时反馈');
  ok(/tiltValues\.forEach\(\(box, i\) => \{/.test(brain)
    && /box\?\.addEventListener\('change', \(\) => commitTiltText\(i\)\)/.test(brain),
  '角度数值框键入后没有同步与钳制');
  ok(/function applyTilt\(i, deg\)[\s\S]{0,200}ORBIT_TILTS\[i\] = deg/.test(brain), '滑块没写回对应轨道角度');
  ok(/localStorage\.setItem\('brain\.orbitTilts', JSON\.stringify\(ORBIT_TILTS\)\)/.test(brain)
    && /localStorage\.getItem\('brain\.orbitTilts'\)/.test(brain), '三条偏转选择没被记住');
  ok(/localStorage\.getItem\('brain\.orbitTilt'\)/.test(brain), '没兼容旧版单滑块存储');
  ok(/orbitDeg\(oi, ts\)/.test(brain) && /orbitPoint\(o, a, p\.orbit, ts\)/.test(brain),
    '行星与轨道没按所在轨道读被滑块改的角度');
  ok(/const orbitPt = \(o, a, oi\) => orbitPoint\(o, a, oi, ts\)/.test(brain) && /orbitPt\(o, i \/ SEG \* TAU, oi\)/.test(brain),
    '轨道绘制没有逐条使用各自角度');
});

check('画布自适应缩放：尺寸变化同步重算 fit，动画元素随画布等比缩放（2026-11-30）', () => {
  ok(/function fit\(\)/.test(brain) && /view\.scale = Math\.min\(cw \/ W, ch \/ H\)/.test(brain),
    '缺按画布尺寸计算的缩放比例');
  ok(/ctx\.setTransform\(DPR \* view\.scale, 0, 0, DPR \* view\.scale/.test(brain),
    '绘制没套用 view.scale，线宽/光点/尾迹不会随画布等比缩放');
  ok(/ResizeObserver/.test(brain) && /\.observe\(canvas\)/.test(brain) && /resize\(\); fit\(\);/.test(brain),
    '尺寸变化没同步重算 fit，view.scale 会停在旧值');
  ok(/window\.addEventListener\('resize', \(\) => \{ resize\(\); fit\(\); \}\)/.test(brain),
    'window resize 兜底没接上');
});

check('九步星环整体角度可调：绕中心旋转绿虚线闭环、可键入、记忆（2026-11-30 用户要求）', () => {
  ok(/let ringTilt = 0/.test(brain) && /function ringXY\(x, y, ts\)/.test(brain), '缺星环旋转角与统一变换');
  ok(/const p = \{ x: CX \+ \(x - CX\) \* m, y: CY \+ \(y - CY\) \* m, depth: 0, k: 1 \}/.test(brain)
    && /return spinScreen\(p, \(RING_BASE_DEG \+ ringTilt\) \* Math\.PI \/ 180\)/.test(brain),
    '九星轨道没走平面坐标绕中心旋转');
  // 2026-11-30 用户实测「点外轨后绿色闭环跟着一起动」：旧版 ringXY 读 orbitDeg(2) 与外轨共用角度。
  ok(/const RING_BASE_DEG = -16;/.test(brain), '缺星环独立基准角，默认外观会变');
  ok(!/spinScreen\(p, orbitDeg\(2, ts\) \+ ringTilt/.test(brain),
    '绿色闭环仍绑在外轨倾角上，调外轨会带动星环');
  ok(!/projectedEllipseAngle\(|ringParallelRad\(|ringWorld\(/.test(brain),
    '还留着伪 3D 的主轴校正/世界坐标变换');
  ok(/id="ringTiltRange"[^>]*class="tiltRange"[^>]*type="range"[^>]*min="-180"[^>]*max="180"/.test(brain)
    && /id="ringTiltValue"[^>]*type="number"/.test(brain), '星环滑块样式/量程没和其他滑块统一');
  ok(/function applyRingTilt\(deg\)/.test(brain) && /ringTilt = deg/.test(brain)
    && /ringRange\?\.addEventListener\('input'/.test(brain)
    && /ringRange\?\.addEventListener\('dblclick'/.test(brain)
    && /ringValue\?\.addEventListener\('input'/.test(brain), '星环角度没即时生效或双击没归零');
  ok(/localStorage\.setItem\('brain\.ringTilt'/.test(brain) && /localStorage\.getItem\('brain\.ringTilt'/.test(brain),
    '星环角度没被记住');
  // 所有九步坐标路径都改走 ringXY：节点投影、路径采样、语义光束、命中。
  ok((brain.match(/ringXY\(/g) ?? []).length >= 4, '九步节点/路径/光束/命中没全接星环旋转');
  ok(!/return \[s\.id, sceneXY\(r\.nx/.test(brain) && !/const from = sceneXY\(rawFrom\.nx/.test(brain),
    '仍有九步坐标绕过星环旋转');
});

check('轨道交互已移除：只命中脑区/九步节点，无轨道悬停/点击/标签（2026-11-30 用户要求）', () => {
  ok(!/function hitOrbit\(/.test(brain), '轨道命中检测没删干净');
  ok(!/hoverOrbit|focusOrbit/.test(brain), '轨道悬停/锁定状态没删干净');
  ok(!/hit\?\.orbit|hit\.orbit|轨道交互标签/.test(brain), '轨道悬停/点击/标签没删干净');
  ok(/const boost = 1/.test(brain), '轨道绘制还留着交互提亮分支');
  ok(/六类元素都可双击选中后数值框调大小/.test(brain)
    && /kind: 'progress'/.test(brain) && /kind: 'orbit'/.test(brain) && /kind: 'ring'/.test(brain) && /kind: 'sun'/.test(brain),
    '命中测试没覆盖六类可选中元素');
  ok(/e\.key !== 'Escape'/.test(brain) && /focusStepId = null; pinned = false;/.test(brain),
    'Esc/空白清除逻辑不该再带轨道焦点');
});

check('轨道角度以动画中心为基点：轨道/行星共用 orbitPoint 绕 (CX,CY) 旋转（2026-11-30 用户要求）', () => {
  ok(/function orbitDeg\(oi, ts\)/.test(brain) && /ORBIT_TILTS\[oi\] \+ ts \* ORBIT_PRECESS/.test(brain),
    '缺绕动画中心的轨道角度');
  ok(/function spinScreen\(p, deg\)/.test(brain) && /const dx = p\.x - CX, dy = p\.y - CY/.test(brain),
    '旋转基点不是动画中心 (CX,CY)');
  ok(/function orbitPoint\(o, a, oi, ts\)/.test(brain)
    && /spinScreen\(\{ x: px, y: py, depth: 0, k: 1 \}, orbitDeg\(oi, ts\)\)/.test(brain)
    && /CX \+ Math\.cos\(a\) \* o\.rx \* m, py = CY \+ Math\.sin\(a\) \* o\.ry \* m/.test(brain),
    '轨道点没走「扁平椭圆 → 绕动画中心旋转」+ 尺寸倍率');
  ok(/return orbitPoint\(o, a, p\.orbit, ts\)/.test(brain), '行星位置没和轨道共用同一基点');
});

check('面板滚轮步进与暂停按钮：数值可用滚轮调、动画可冻结（2026-11-30 19:16 用户要求）', () => {
  ok(/function stepPanelInput\(el, dir\)/.test(brain)
    && /speedBarEl\?\.addEventListener\('wheel'/.test(brain)
    && /el\.dispatchEvent\(new Event\('input', \{ bubbles: true \}\)\)/.test(brain),
    '面板内滚轮没接上数值步进');
  ok(/el\.id === 'selSizeValue'/.test(brain) && /cur \* 1\.1 : cur \/ 1\.1/.test(brain),
    '元素大小滚轮步进没有按倍率且不限量');
  ok(/id="pauseBtn"[^>]*aria-label="暂停或继续动画"/.test(brain)
    && /#pauseBtn \{/.test(brain) && /pauseBtn\?\.addEventListener\('click'/.test(brain),
    '暂停按钮缺失或没接事件');
  ok(/let flowSpeedMul = 1, flowClock = 0, lastFlowTs = null, animPaused = false/.test(brain)
    && /if \(document\.hidden \|\| animPaused\) return/.test(brain)
    && /setAnimPaused\(false\)/.test(brain), '暂停没冻结统一时钟或重置没恢复运行');
  ok(/pauseBtn\.textContent = animPaused \? '继续动画' : '暂停动画'/.test(brain)
    && /paused: animPaused/.test(brain), '暂停按钮没有状态反馈或没写进快照');
  ok(/class="ctrlRow actionRow"/.test(brain) && /\.actionRow \{ gap:6px/.test(brain)
    && /id="saveBtn"[\s\S]{0,240}id="pauseBtn"[\s\S]{0,240}id="resetBtn"/.test(brain),
    '按钮还挤在星环滑块同一行，星环仍会被挡住');
});

check('保存当前设置按钮：显式落盘完整快照并给按钮反馈（2026-11-30 用户要求）', () => {
  ok(/id="saveBtn"[^>]*aria-label="保存当前所有设置"/.test(brain)
    && /#saveBtn \{/.test(brain) && /\.actionBtn[^}]*-webkit-app-region:no-drag/.test(brain),
    '保存按钮缺失或被拖拽区吞掉');
  ok(/const SETTINGS_SNAPSHOT_KEY = 'brain\.settingsSnapshot'/.test(brain)
    && /function saveCurrentSettings\(\)/.test(brain)
    && /\$\('#saveBtn'\)\?\.addEventListener\('click', saveCurrentSettings\)/.test(brain),
    '保存按钮没接点击事件');
  ok(/speed: flowSpeedMul/.test(brain) && /zoom: zoomMul/.test(brain)
    && /orbitTilts: ORBIT_TILTS\.slice\(\)/.test(brain) && /ringTilt,/.test(brain)
    && /elementSizes: JSON\.parse\(JSON\.stringify\(elemSize\)\)/.test(brain)
    && /progressPos: \{ x: progressPos\.x, y: progressPos\.y \}/.test(brain)
    && /panel: \{ scale: panelScale, dock: panelDock \}/.test(brain),
    '快照没覆盖速度/缩放/轨道/星环/元素/进度条/面板');
  ok(/localStorage\.setItem\(SETTINGS_SNAPSHOT_KEY, JSON\.stringify\(snapshot\)\)/.test(brain)
    && /saveElemCustom\(\);/.test(brain) && /savePanelPos\(\);/.test(brain)
    && /btn\.textContent = '已保存'/.test(brain), '快照没落盘或没按钮反馈');
});

check('重置按钮：一键恢复速度/缩放/三轨/星环默认并清除持久化（2026-11-30 用户要求）', () => {
  ok(/id="resetBtn"/.test(brain) && /aria-label="恢复所有参数默认值"/.test(brain), '重置按钮缺失');
  ok(/#resetBtn \{[^}]*-webkit-app-region:no-drag/.test(brain), '重置按钮被拖拽区吞掉');
  ok(/\$\('#resetBtn'\)\?\.addEventListener\('click'/.test(brain), '重置按钮没接点击事件');
  ok(/RESET_KEYS = \[/.test(brain) && /brain\.flowSpeed/.test(brain) && /brain\.zoom/.test(brain)
    && /brain\.orbitTilts/.test(brain) && /brain\.ringTilt/.test(brain)
    && /SETTINGS_SNAPSHOT_KEY/.test(brain), '重置键表不全');
  ok(/applySpeed\(1\)/.test(brain) && /applyZoom\(1\)/.test(brain)
    && /applyTilt\(i, -16\)/.test(brain) && /applyRingTilt\(0\)/.test(brain), '重置没有把参数写回默认值');
  ok(/localStorage\.removeItem\(key\)/.test(brain), '重置没清除持久化值，下次打开仍是旧值');
});

check('记忆流星实装：记忆池驱动的流星，44 点明显拖尾 + 白芯 + 随机数量，不带名字（2026-12-02）', () => {
  ok(/window\.desk\?\.onMemory\?\.\(\(items\) => setMemoryPool\(items\)\)/.test(brain), '没订阅中枢记忆回包');
  ok(/window\.desk\?\.memoryList\?\.\(\)/.test(brain) && /setInterval\(\(\) => \{ try \{ window\.desk\?\.memoryList/.test(brain),
    '开页没拉记忆池，也没有定时刷新');
  ok(/status !== 'deleted' && it\.text/.test(brain), '记忆池没过滤掉已删条目');
  ok(/function spawnMeteorBatch\(\)/.test(brain) && /1 \+ Math\.floor\(Math\.random\(\) \* 4\)/.test(brain),
    '每批流星数量不是随机 1~4 颗');
  ok(/mRand\(1200, 2600\)/.test(brain), '流星批次间隔不是 1.2~2.6 秒');
  ok(/m\.trail\.length > 44/.test(brain) && /f \* 0\.9/.test(brain) && /\(f - 0\.72\) \* 2\.6/.test(brain)
    && /ctx\.strokeStyle = '#FFFFFF'/.test(brain), '拖尾不是 44 点 + 白芯的明显版本');
  ok(/drawMeteors\(realTs\)/.test(brain) && !/fillText\([^)]*mem\.text/.test(brain), '流星带了记忆名字/文字');
  ok(/id="memPoolCount"/.test(brain) && /记忆池 ' \+ memoryPool\.length \+ ' 条/.test(brain), '面板没显示记忆池条数');
});

const failed = results.filter((r) => !r.ok);
for (const r of results) console.log(`${r.ok ? '✓' : '✗'} ${r.name}${r.error ? `\n    ${r.error.split('\n')[0]}` : ''}`);
console.log(`\n${results.length - failed.length}/${results.length} 通过`);
process.exit(failed.length ? 1 : 0);
