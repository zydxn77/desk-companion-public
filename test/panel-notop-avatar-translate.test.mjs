import { readAppSource } from './_app-source.mjs';
// 2026-12-03：三件事 —— 面板不常驻置顶 / 左键圆标换图标 / 划词圈选翻译打通。
import { readFileSync } from 'node:fs';
import path from 'node:path';

const results = [];
const check = (name, fn) => {
  try { fn(); results.push({ ok: true, name }); }
  catch (err) { results.push({ ok: false, name, error: String(err?.message ?? err) }); }
};
const ok = (c, w) => { if (!c) throw new Error(w); };

const app = readAppSource();
const mainJs = readFileSync(path.resolve('shell/main.js'), 'utf8');

check('所有面板都不常驻置顶（主窗圆标除外）', () => {
  const create = mainJs.slice(mainJs.indexOf('function createPanelWindow'), mainJs.indexOf('// 2026-11-20：面板被拉成全屏'));
  const show = mainJs.slice(mainJs.indexOf('function showPanel'), mainJs.indexOf('function panelKindOf'));
  // 2026-12-03 13:47：默认不置顶（空存档 !!undefined=false），新增右上角置顶按钮按需开。
  ok(/alwaysOnTop: !!panelTop\[kind\]/.test(create), '面板窗创建时没按存档恢复置顶（默认应是关）');
  ok(!/setAlwaysOnTop\(true/.test(create) && !/setAlwaysOnTop\(true/.test(show), '面板还要么创建后、要么呼出时钉置顶');
  ok(/w\.moveTop\(\)/.test(show), '呼出时没提到普通层级最前');
});

check('左键点圆标头像只切「跟他说」子面板，不再换图标', () => {
  const seg = app.slice(app.indexOf('// 2026-12-03：左键点圆标头像'), app.indexOf('// 2026-12-03：左键点圆标头像') + 900);
  ok(/api\.panelToggle\?\.\('chat'\)/.test(seg), '左键没切换跟他说面板');
  ok(!/pickIcon\(\);/.test(seg), '左键还在换图标');
  // 2026-12-04：点圆标不再主动关信息卡，信息面板保持原状。
  ok(!/api\.panelClose\?\.\('card'\)/.test(seg), '左键还在主动关信息卡');
  ok(/dockState\?\.phase === 'half'/.test(seg), '胶囊态点击兜底滑出丢了');
});

check('翻译走运行时预设 + 备援，不再只读写死的火山配置', () => {
  const seg = mainJs.slice(mainJs.indexOf('async function translateText'), mainJs.indexOf('function showSelTrans'));
  ok(/dataDir, 'settings\.json'/.test(seg) && /brainPreset/.test(seg), '没读运行时预设');
  ok(/b\.presets\?\.\[presetName\]/.test(seg), '没从预设表里取当前模型');
  ok(/f\.model/.test(seg) && /candidates\.push/.test(seg), '没把 fallbacks/其它预设加进候选');
  ok(/for \(const c of candidates\)/.test(seg) && /res\.status/.test(seg), '主模型失败没逐个切备援');
});

check('划词坐标拍平成数字，浮窗不会跑到屏外', () => {
  const seg = mainJs.slice(mainJs.indexOf('function selCoord'), mainJs.indexOf('function hideSelTool') > -1 && mainJs.indexOf('function hideSelTool') < mainJs.indexOf('function selCoord') ? mainJs.length : mainJs.indexOf('function showSelTool'));
  ok(/function selCoord\(v, fallback = 0\)/.test(mainJs), '缺坐标拍平函数');
  ok(/Array\.isArray\(v\)/.test(seg) && /typeof v === 'object'/.test(seg), '没兼容数组/对象两种坐标');
  ok(/selToolAnchor = \{ x: cx, y: cy \}/.test(seg), '锚点没用拍平后的数字');
});

const failed = results.filter((r) => !r.ok);
for (const r of results) console.log(`${r.ok ? '✓' : '✗'} ${r.name}${r.error ? `\n    ${r.error.split('\n')[0]}` : ''}`);
console.log(`\n${results.length - failed.length}/${results.length} 通过`);
process.exit(failed.length ? 1 : 0);
