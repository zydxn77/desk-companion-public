// 2026-12-04：星图窗口集成「运行星图 / 架构图」双页签。
// 静态断言守住：页签结构、iframe 懒加载本地架构图、动画挂起、诊断报告浏览器另开的白名单 IPC。
import { readFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => readFileSync(path.join(ROOT, p), 'utf8');
const brain = read('shell/ui/brain.html');
const preload = read('shell/preload.cjs');
const mainJs = read('shell/main.js');

const results = [];
function check(name, fn) {
  try { fn(); results.push({ ok: true, name }); }
  catch (err) { results.push({ ok: false, name, error: String(err?.stack ?? err) }); }
}
const ok = (c, w) => { if (!c) throw new Error(w); };

check('星图双页签：运行星图 / 架构图，架构图页用 body[data-brain-view] 切换', () => {
  ok(/<nav id="viewTabs"/.test(brain), '缺页签容器');
  ok(/data-view="live"[^>]*>运行星图</.test(brain), '缺运行星图页签');
  ok(/data-view="arch"[^>]*>架构图</.test(brain), '缺架构图页签');
  ok(/document\.body\.dataset\.brainView = gal \? 'gallery' : \(arch \? 'arch' : 'live'\)/.test(brain), '没切 body 视图标记');
  ok(/body\[data-brain-view="arch"\] #sky/.test(brain) && /body\[data-brain-view="arch"\] #speedBar/.test(brain),
    '架构图页没隐藏星图画布与控制面板');
});

check('架构图用 iframe 懒加载本地 963K 单文件，切到才设 src', () => {
  ok(/<iframe id="archFrame"/.test(brain) && /<div id="archView" hidden>/.test(brain), '缺 iframe 容器或默认没藏');
  ok(/if \(arch && !archLoaded\)/.test(brain), '没做懒加载，星图启动就啃架构图');
  ok(/archFrame\.src = encodeURI\('\.\.\/\.\.\/docs\/架构-桌面灵溪-运行时-2026-12-04\.html'\)/.test(brain),
    'iframe 没指向 docs 里的架构图');
  ok(existsSync(path.join(ROOT, 'docs', '架构-桌面灵溪-运行时-2026-12-04.html')), '架构图文件不存在');
});

check('切走星图页时挂起动画，切回重算视口；页签选择持久化', () => {
  ok(/dataset\.brainView === 'arch' \|\| document\.body\.dataset\.brainView === 'gallery'\) return/.test(brain), '架构图/图库页没跳过星图绘制，白烧 CPU');
  ok(/if \(!arch && !gal\) \{ resize\(\); fit\(\); \}/.test(brain), '切回星图没重算视口');
  ok(/localStorage\.setItem\(VIEW_KEY, view\)/.test(brain) && /localStorage\.getItem\(VIEW_KEY\)/.test(brain),
    '页签选择没记住');
});

check('架构图页右键不关面板（交给 iframe 自身菜单）', () => {
  const seg = brain.slice(brain.indexOf("document.addEventListener('contextmenu'"), brain.indexOf("document.addEventListener('contextmenu'") + 500);
  ok(/dataset\.brainView === 'arch' \|\| document\.body\.dataset\.brainView === 'gallery'\) return/.test(seg), '架构图/图库页右键仍会关面板');
});

check('诊断报告按钮用白名单 IPC 走浏览器另开，不内嵌', () => {
  ok(/id="archDiagBtn"/.test(brain) && /openArchDiagnosis\?\.\(\)/.test(brain), '缺诊断报告按钮或没接 IPC');
  ok(/openArchDiagnosis: \(\) => ipcRenderer\.invoke\('arch:open-diagnosis'\)/.test(preload), 'preload 没暴露诊断入口');
  ok(/ipcMain\.handle\('arch:open-diagnosis'/.test(mainJs), '主进程没接诊断入口');
  ok(/path\.join\(repoRoot, 'docs', '架构诊断-桌面灵溪-2026-12-04\.html'\)/.test(mainJs),
    '主进程没用白名单文件名');
  ok(!/arch:open-diagnosis'.*event.*(url|path|target)/.test(mainJs), 'IPC 不该接受渲染层传路径');
  ok(existsSync(path.join(ROOT, 'docs', '架构诊断-桌面灵溪-2026-12-04.html')), '诊断报告文件不存在');
  ok(/await electronShell\.openPath\(target\)/.test(mainJs), '没用 openPath 传原生路径（file URL + 中文路径会报 0x2）');
  ok(/showItemInFolder\(target\)/.test(mainJs), '打不开时没兜底定位文件所在目录');
  ok(!/pathToFileURL/.test(mainJs), '别再留着会触发 0x2 的 file URL 转换');
  ok(/const r = await window\.desk\?\.openArchDiagnosis\?\.\(\)/.test(brain), '渲染层没接诊断结果做失败反馈');
});

check('诊断报告缺失时优雅降级：主进程可查存在性，渲染层置灰并说明', () => {
  ok(/function archDiagnosisPath\(\)/.test(mainJs), '检查与打开没共用同一路径常量');
  ok(/ipcMain\.handle\('arch:check-diagnosis'/.test(mainJs), '主进程没暴露存在性检查');
  ok(/existsSync\(archDiagnosisPath\(\)\)/.test(mainJs), '检查没真去查文件');
  ok(/checkArchDiagnosis: \(\) => ipcRenderer\.invoke\('arch:check-diagnosis'\)/.test(preload), 'preload 没暴露检查入口');
  ok(/Promise\.resolve\(window\.desk\?\.checkArchDiagnosis\?\.\(\)\)/.test(brain), '渲染层没在启动时检查');
  ok(/diagBtn\.disabled = true/.test(brain) && /未生成/.test(brain), '缺失时没置灰并改说明');
  ok(/#archDiagBtn:disabled \{\s*opacity:\.45; cursor:not-allowed/.test(brain), '没写置灰样式');
});

check('外部打开统一接住 Promise rejection，避免 unhandledRejection 触发 SIGKILL 全退', () => {
  ok(/function safeOpenExternal\(url, tag = 'openExternal'\)/.test(mainJs), '缺统一兜底函数');
  ok(/Promise\.resolve\(electronShell\.openExternal\(url\)\)\.catch/.test(mainJs), '兜底没接住 rejection');
  const calls = [...mainJs.matchAll(/electronShell\.openExternal\(/g)];
  ok(calls.length === 1, `还有 ${calls.length} 处裸 openExternal 没走兜底（应只在 safeOpenExternal 内部）`);
  ok(/process\.on\('unhandledRejection', \(err\) => fatalExit/.test(mainJs), 'unhandledRejection 仍会触发致命退出');
});

check('图库页签：10 种灵溪图可切换、懒加载、隐藏星图动画', () => {
  ok(/data-view="gallery"/.test(brain) && /id="galleryView"/.test(brain) && /id="galleryFrame"/.test(brain),
    '缺图库页签或容器');
  const galTypes = ['architecture', 'tree', 'lifecycle', 'sequence', 'dataflow', 'workflow', 'erd', 'class', 'waterfall', 'timeline'];
  for (const t of galTypes) {
    ok(brain.includes(`['${t}',`), `图库清单缺 ${t}`);
    ok(existsSync(path.join(ROOT, 'docs', 'archify-gallery', 'lingxi', `${t}.html`)), `缺图 ${t}.html`);
  }
  ok(/if \(gal && !galLoaded\)/.test(brain), '图库没做懒加载');
  ok(/galleryFrame\.src = encodeURI\(`\.\.\/\.\.\/docs\/archify-gallery\/\$\{atlasJump \? '' : 'lingxi\/'\}\$\{type\}\.html`\)/.test(brain),
    'iframe 没指向灵溪图库目录（含诊断视图跳板分支）');
  ok(/body\[data-brain-view="gallery"\] #sky/.test(brain) && /body\[data-brain-view="gallery"\] #speedBar/.test(brain),
    '图库页没隐藏星图画布与控制面板');
  ok(/dataset\.brainView === 'gallery'\) return/.test(brain), '图库页没跳过星图绘制');
  ok(/v === 'arch' \|\| v === 'gallery' \? v : 'live'/.test(brain), '图库视图选择没持久化');
});

check('诊断视图：整仓星图 / Atlas 3D 走跳板页直达，进图库与索引', () => {
  const idx = read('docs/archify-gallery/index.html');
  for (const [type, view, label] of [['atlas-repo', 'atlas', '整仓星图'], ['atlas-3d', 'atlas3d', 'Atlas 3D 模型']]) {
    const jump = read(`docs/archify-gallery/${type}.html`);
    ok(/架构诊断-桌面灵溪-2026-12-04\.html/.test(jump), `${type} 跳板没指向 70M 诊断报告`);
    ok(new RegExp(`showView\\('${view}'\\)`).test(jump), `${type} 没自动切到 ${view} 视图`);
    ok(brain.includes(`['${type}',`), `星图图库清单缺 ${type}`);
    ok(idx.includes(`href="${type}.html"`), `索引页缺 ${type} 入口`);
    ok(idx.includes(label), `索引页缺「${label}」文案`);
  }
  ok(/atlasJump = type === 'atlas-repo' \|\| type === 'atlas-3d'/.test(brain), '星图没给跳板页走图库根目录');
  ok(/showView\('atlas'\)/.test(idx) === false && /整仓星图/.test(idx), '索引页说明文案缺失');
});

check('重新生成脚本：把候选钉到当前 HEAD 再 render，一条命令重生 9 张', () => {
  const regen = read('tools/regenerate-archify.mjs');
  const pkg = JSON.parse(read('package.json'));
  ok(pkg.scripts?.['archify:regen'] === 'node tools/regenerate-archify.mjs', 'package.json 缺 archify:regen 脚本');
  ok(/meta\.repository\.revision = REVISION/.test(regen), '没把 revision 更新到当前 HEAD');
  ok(/execFileSync\('git', \['rev-parse', 'HEAD'\]/.test(regen), '没取当前 commit');
  const code = regen.replace(/\/\/.*$/gm, '').replace(/\/\*[\s\S]*?\*\//g, '');
  ok(/'render', type/.test(code) && !/execFileSync[^\n]*'finalize'/.test(code), '脚本实际命令仍走 finalize（回执会 fail）');
  ok(/tree.*lifecycle.*sequence.*dataflow.*workflow.*erd.*class.*waterfall.*timeline/s.test(regen), '重生清单不全');
});

const pass = results.filter((r) => r.ok).length;
for (const r of results) {
  console.log(`${r.ok ? '✅' : '❌'} ${r.name}${r.ok ? '' : `\n   ${r.error}`}`);
}
console.log(`\nbrain-arch-tab: ${pass}/${results.length} 通过`);
if (pass !== results.length) process.exitCode = 1;
