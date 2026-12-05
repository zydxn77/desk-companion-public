import { readAppSource } from './_app-source.mjs';
// 面板/盘/圆标「一套缩放机制」单测（2026-11-28）
// 验证三件事：① 8 向矩形算法锚点正确；② 缩放状态只有一个控制器；
// ③ 主进程 / preload / 页面 / 选区的静态装配真的接上了这套东西。
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);
require(path.join(ROOT, 'shell/ui/geometry.js'));
require(path.join(ROOT, 'shell/ui/scale-controller.js'));
const G = globalThis.LingxiGeometry;
const S = globalThis.LingxiScale;

const results = [];
async function check(name, fn) {
  try { await fn(); results.push({ ok: true, name }); }
  catch (err) { results.push({ ok: false, name, error: String(err?.stack ?? err) }); }
}
const ok = (c, w) => { if (!c) throw new Error(w); };
const eq = (a, b, w) => ok(a === b, `${w}: ${a} vs ${b}`);
const near = (a, b, w) => ok(Math.abs(a - b) < 1e-6, `${w}: ${a} vs ${b}`);

// —— 几何：8 向 / 锚点 / 钳制 ——
await check('几何：8 向齐备，方向名规范化', () => {
  eq(G.DIRS.length, 8, '应有 8 个方向');
  for (const d of G.DIRS) ok(G.DIRS.includes(d), `缺 ${d}`);
  eq(G.normalizeDir('en'), 'ne', '乱序方向要归一');
  eq(G.normalizeDir('xx'), '', '非法方向要拒绝');
});

await check('几何：拖西/北边时对边钉住（旧版会把整块搬走）', () => {
  const r = { x: 100, y: 100, w: 300, h: 200 };
  const w = G.resizeRect(r, 'w', -20, 0);
  eq(w.x, 80, '左边跟着走'); eq(w.w, 320, '宽度变大');
  eq(w.x + w.w, 400, '右边钉住');
  const n = G.resizeRect(r, 'n', 0, -15);
  eq(n.y, 85, '上边跟着走'); eq(n.y + n.h, 300, '下边钉住');
  const nw = G.resizeRect(r, 'nw', -20, -15);
  eq(nw.x + nw.w, 400, '拖左上角：右下角钉住');
  eq(nw.y + nw.h, 300, '拖左上角：下边钉住');
  eq(r.x, 100, '不能改原对象');
});

await check('几何：最小尺寸与工作区边界钳制', () => {
  const r = { x: 100, y: 100, w: 300, h: 200 };
  const small = G.resizeRect(r, 'w', 5000, 0, { minW: 120 });
  eq(small.w, 120, '拉到最小宽度'); eq(small.x + small.w, 400, '最小尺寸也保持锚点');
  const bounds = { x: 0, y: 50, width: 800, height: 600 };
  const top = G.resizeRect(r, 'n', 0, -5000, { minH: 100, bounds });
  eq(top.y, 50, '不能拖出工作区上沿'); eq(top.y + top.h, 300, '下边仍钉住');
  const right = G.resizeRect(r, 'e', 5000, 0, { minW: 100, bounds });
  eq(right.x + right.w, 800, '不能拖出工作区右沿');
  const bottom = G.resizeRect(r, 's', 0, 5000, { minH: 100, bounds });
  eq(bottom.y + bottom.h, 650, '不能拖出工作区下沿');
});

await check('几何：反向拖拽生成规范矩形；clampRect 兜底', () => {
  const r = G.rectFromPoints(300, 250, 120, 90, 6, 6);
  eq(r.x, 120); eq(r.y, 90); eq(r.w, 180); eq(r.h, 160);
  const tiny = G.rectFromPoints(10, 10, 11, 11, 24, 24);
  eq(tiny.w, 24, '太小要补到最小');
  const c = G.clampRect({ x: 780, y: 590, w: 400, h: 300 }, { x: 0, y: 0, width: 1000, height: 700 }, 100, 100);
  ok(c.x + c.w <= 1000 && c.y + c.h <= 700, '钳回工作区内');
});

// —— 缩放控制器：一个状态源 ——
function env(stored = {}) {
  const m = new Map(Object.entries(stored));
  const calls = [];
  const storage = {
    getItem: (k) => (m.has(k) ? m.get(k) : null),
    setItem: (k, v) => m.set(k, String(v)),
    removeItem: (k) => m.delete(k),
  };
  const bridge = {
    getScaleState: async () => calls.find((c) => c[0] === 'get')?.[1] ?? null,
    setScaleValue: (t, v) => calls.push(['set', { [t]: v }]),
  };
  return { m, storage, bridge, calls };
}

await check('控制器：旧 localStorage 只做一次性迁移，读完即删', () => {
  const e = env({ ringScale: '9', dotScale: '0.1' });
  const c = S.createScaleController({ storage: e.storage, bridge: e.bridge });
  eq(c.get('ring'), 1.15, '盘上限'); eq(c.get('dot'), 0.5, '图标下限');
  ok(!e.m.has('ringScale') && !e.m.has('dotScale'), '迁移后两份 localStorage 键都删掉');
  ok(e.calls.some(([op, p]) => op === 'set' && p.ring === 1.15), '迁移值写权威文件');
  const bad = S.createScaleController({ storage: env({ ringScale: 'abc' }).storage });
  eq(bad.get('ring'), 1, '坏值回默认');
});

await check('控制器：同步权威值优先，旧键直接退场且不回写 IPC', () => {
  const e = env({ ringScale: '0.7', dotScale: '4' });
  e.bridge.getScaleStateSync = () => ({ ring: 1.1, dot: 2.2 });
  const c = S.createScaleController({ storage: e.storage, bridge: e.bridge });
  eq(c.get('ring'), 1.1, '同步读到磁盘权威值'); eq(c.get('dot'), 2.2, '同步读到磁盘权威值');
  ok(!e.m.has('ringScale') && !e.m.has('dotScale'), '旧键删掉');
  eq(e.calls.filter(([op]) => op === 'set').length, 0, '已有权威值，启动不回写');
});

await check('控制器：set/zoom 统一步进、统一落盘、统一通知', () => {
  const e = env();
  const seen = [];
  const c = S.createScaleController({ storage: e.storage, bridge: e.bridge, onChange: (s) => seen.push({ ...s }) });
  ok(c.set('ring', 0.9), 'set 生效');
  near(c.get('ring'), 0.9, '状态更新');
  ok(!e.m.has('ringScale'), 'set 不再写 localStorage');
  ok(e.calls.some(([op, p]) => op === 'set' && p.ring === 0.9), '唯一落盘点：权威值发主进程');
  eq(seen.length, 1, '只通知一次');
  ok(c.zoom('dot', -100), '上滚放大'); near(c.get('dot'), 1.08, '图标 1.08 步进');
  ok(c.zoom('dot', 100), '下滚缩小'); near(c.get('dot'), 1, '同一控制器 reciprocal');
  ok(c.zoom('ring', -100), '盘上滚'); near(c.get('ring'), 0.95, '盘 1.06 步进');
  ok(!c.zoom('nope', -100), '未知目标忽略');
});

await check('控制器：异步 ready 补一次权威值，不再写回 localStorage', async () => {
  const e = env({ ringScale: '0.7', dotScale: '2' });
  let saved = { ring: 1.1, dot: 3 };
  e.bridge.getScaleState = async () => saved;
  const c = S.createScaleController({ storage: e.storage, bridge: e.bridge });
  await c.ready();
  eq(c.get('ring'), 1.1, '权威值覆盖'); eq(c.get('dot'), 3, '权威值覆盖');
  ok(!e.m.has('dotScale'), '异步复核也不写 localStorage');
  const other = env({ ringScale: '0.8' });
  const c2 = S.createScaleController({ storage: other.storage, bridge: other.bridge });
  await c2.ready();
  ok(other.calls.some(([op, p]) => op === 'set' && p.ring === 0.8), '没存过时把旧值迁过去');
});

// —— 静态装配：三处必须接同一套 ——
const main = readFileSync(path.join(ROOT, 'shell/main.js'), 'utf8');
const preload = readFileSync(path.join(ROOT, 'shell/preload.cjs'), 'utf8');
const html = readFileSync(path.join(ROOT, 'shell/ui/index.html'), 'utf8');
const app = readAppSource();
const css = readFileSync(path.join(ROOT, 'shell/ui/style.css'), 'utf8');
const lasso = readFileSync(path.join(ROOT, 'shell/ui/lasso.html'), 'utf8');

await check('装配：主进程用同一套几何算法处理 8 向 resize', () => {
  ok(main.includes("import './ui/geometry.js'"), '主进程要加载 geometry.js');
  ok(main.includes('geometry.resizeRect('), 'panel:resize-by 要走 resizeRect');
  ok(/ipcMain\.on\('panel:resize-by'/.test(main), '保留 resize-by IPC');
  ok(/ipcMain\.on\('panel:resize-end'/.test(main), '拖完要落盘');
  ok(/ipcMain\.handle\('scale:get'/.test(main) && /ipcMain\.on\('scale:set'/.test(main), '统一缩放状态 IPC');
  ok(main.includes("path.join(app.getPath('userData'), 'ui-scale.json')"), '统一状态文件');
  ok(main.indexOf('loadScaleState();') < main.indexOf('createWindow();'), '读权威值要在建窗前');
});

await check('装配：preload / 页面 / 控制器串起来', () => {
  ok(/ipcMain\.on\('scale:get-sync'/.test(main), '主进程提供同步读取，开机不闪');
  ok(preload.includes('getScaleStateSync: () => ipcRenderer.sendSync'), 'preload 暴露同步读取');
  ok(preload.includes('getScaleState:') && preload.includes('setScaleValue:'), 'preload 暴露统一状态 API');
  const ctrl = readFileSync(path.join(ROOT, 'shell/ui/scale-controller.js'), 'utf8');
  ok(!/storage\.setItem\(/.test(ctrl), '控制器不再写 localStorage 镜像');
  ok(/storage\.removeItem\?\.\(LIMITS\[t\]\.legacy\)/.test(ctrl), '旧键一次性删除');
  ok(preload.includes('resizePanelEnd:'), 'preload 暴露 resize-end');
  ok(preload.includes("setDotScale: (v) => ipcRenderer.send('scale:set'"), '旧 setDotScale 也走统一入口');
  ok(html.indexOf('geometry.js') < html.indexOf('app.js'), 'geometry 在 app 前加载');
  ok(html.indexOf('scale-controller.js') < html.indexOf('app.js'), '控制器在 app 前加载');
  ok(/scale\?\.zoom\(target, e\.deltaY\)/.test(app), '滚轮统一派发');
  ok(!/localStorage\.(getItem|setItem)\('(ringScale|dotScale)'/.test(app), 'app 不再自己存缩放');
  ok(app.includes('resizePanelEnd?.()'), '拖完落盘');
});

await check('装配：控制器初值必须灌进渲染变量（重启不再缩回 1）', () => {
  const start = app.indexOf('if (ScaleCtor) {');
  const end = app.indexOf('renderStatus();', start);
  const boot = app.slice(start, end < 0 ? undefined : end);
  ok(boot.includes('scale.snapshot()'), '启动要取控制器快照');
  ok(/RING_SCALE = initialScale\.ring/.test(boot), '盘缩放要用快照初值');
  ok(/DOT_SCALE = initialScale\.dot/.test(boot), '圆标缩放要用快照初值');
  ok(/snapshot\(\)[\s\S]*?RING_SCALE = initialScale\.ring[\s\S]*?DOT_SCALE = initialScale\.dot[\s\S]*?applyRingScale\(\)[\s\S]*?applyDotScale\(\)[\s\S]*?scale\.ready\(\)/.test(boot), '快照要在 apply 之前');
});

await check('装配：主进程命中几何跟权威缩放值同步', () => {
  ok(/lastDotScale = scaleState\.dot/.test(main), '启动恢复命中半径');
  ok(/if \(t === 'dot'\) lastDotScale = v/.test(main), '滚轮缩放后命中半径同步');
});

await check('装配：8 向手柄全部可见，不再藏 5 个', () => {
  for (const d of G.DIRS) ok(css.includes(`.rz-${d}`), `CSS 缺 .rz-${d}`);
  ok(!/display:\s*none\s*!important/.test(css.slice(css.indexOf('/* 面板缩放手柄'), css.indexOf('body[data-view="main"] .rz'))), '手柄不再被 !important 藏掉');
  ok(css.includes('.rz.active::after'), '拖动要有视觉反馈');
});

await check('装配：lasso 画完可二次修边，复用同一算法', () => {
  for (const d of G.DIRS) ok(lasso.includes(`data-dir="${d}"`), `选区缺 ${d} 手柄`);
  ok(lasso.includes('<script src="geometry.js"></script>'), '选区加载 geometry.js');
  ok(lasso.includes('G.resizeRect(') && lasso.includes('G.rectFromPoints('), '选区走同一套算法');
  ok(lasso.includes('sel.classList.toggle(\'editable\''), '画完才显示修边手柄');
});

// 2026-12-02：圈选右键 = 取消退回信息卡（跟其他面板右键返回一致）
await check('lasso 右键返回：压掉默认菜单 + 清拖拽态 + cancel', () => {
  const ctx = lasso.slice(lasso.indexOf("addEventListener('contextmenu'"), lasso.indexOf("addEventListener('keydown'"));
  ok(/e\.preventDefault\(\)/.test(ctx), '右键没压掉浏览器默认菜单');
  ok(/dragging = false; resizing = false; rect = null/.test(ctx), '右键退出前没清拖拽态');
  ok(/window\.lassoApi\?\.cancel\(\)/.test(ctx), '右键没调 cancel 退回信息卡');
  ok(/右键 \/ Esc/.test(lasso), '提示文案没写右键也能退');
});

const failed = results.filter((r) => !r.ok);
for (const r of results) console.log(`${r.ok ? '✓' : '✗'} ${r.name}${r.error ? `\n    ${r.error.split('\n')[0]}` : ''}`);
console.log(`\n${results.length - failed.length}/${results.length} 通过`);
process.exit(failed.length ? 1 : 0);
