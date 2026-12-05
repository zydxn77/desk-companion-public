// 2026-12-04：app.js 按 VIEW 拆分的第一轮。
// 锁住五件事：①index.html 先 app.js 后 loader；②loader 按 ?view= 同步注入；
// ③core 留有同名兜底；④被抽走的确实不在 core 里；⑤跨 classic script 的顶层声明不冲突。
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readAppSource } from './_app-source.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (f) => readFileSync(path.join(ROOT, f), 'utf8');
const html = read('shell/ui/index.html');
const core = read('shell/ui/app.js');
const loader = read('shell/ui/app-view-loader.js');
const VIEW_FILES = ['app-main.js', 'app-memory.js', 'app-ledger.js', 'app-history.js', 'app-editor.js'];
const source = Object.fromEntries(VIEW_FILES.map((f) => [f, read(`shell/ui/${f}`)]));

const results = [];
function check(name, fn) {
  try { fn(); results.push({ ok: true, name }); }
  catch (err) { results.push({ ok: false, name, error: String(err?.message ?? err) }); }
}
function ok(cond, why) { if (!cond) throw new Error(why); }

check('index.html：app.js 在前，视图加载器在后（共用全局词法环境）', () => {
  ok(/<script src="app\.js"><\/script>\s*<script src="app-view-loader\.js"><\/script>/.test(html),
    '加载顺序不对：视图脚本必须在 app.js 之后');
});

check('加载器按 view 映射五个脚本，CSP 下用同步 document.write', () => {
  const map = { main: 'app-main.js', memory: 'app-memory.js', ledger: 'app-ledger.js', history: 'app-history.js', editor: 'app-editor.js' };
  for (const [view, file] of Object.entries(map)) {
    ok(new RegExp(`${view}:\\s*'${file}'`).test(loader), `加载器漏了 ${view} → ${file}`);
  }
  ok(/document\.write\('<script src="' \+ file \+ '"><\\\/script>'\)/.test(loader), '没有同步注入视图脚本');
  ok(/new URLSearchParams\(location\.search\)\.get\('view'\) \|\| 'main'/.test(loader), '没读 view 参数');
});

check('core 保留兜底：未加载模块的视图不炸', () => {
  for (const fn of ['ringHit', 'drawRing', 'paintHot', 'scheduleRingRedraw', 'openRing', 'closeRing']) {
    ok(new RegExp(`function ${fn}\\(`).test(core), `core 缺 ${fn} 兜底`);
  }
  for (const [fn, kind] of [['openMemory', 'memory'], ['closeMemory', 'memory'], ['memOpen', 'memory'],
    ['openLedger', 'ledger'], ['closeLedger', 'ledger'], ['ledgerOpen', 'ledger'],
    ['openHistory', 'history'], ['closeHistory', 'history'], ['histOpen', 'history'],
    ['openMenuEditor', 'editor'], ['editorOpen', 'editor']]) {
    ok(new RegExp(`function ${fn}\\(`).test(core), `core 缺 ${fn} 兜底`);
    if (fn.startsWith('open')) ok(core.includes(`api.panelOpen?.('${kind}')`), `${fn} 没转交独立窗口`);
  }
});

check('五个视图模块都在，且确实从 core 移走', () => {
  const sig = {
    'app-main.js': [/function ringHit\(/, /function drawRing\(/, /function openRing\(/, /window\.ringHitProbe =/],
    'app-memory.js': [/function renderMemory\(/, /function memOpen\(\)/, /window\.__memWalk =/],
    'app-ledger.js': [/function renderLedger\(/, /function ledgerOpen\(\)/, /window\.__ledgerWalk =/],
    'app-history.js': [/function renderHistory\(/, /function histOpen\(/],
    'app-editor.js': [/function editorOpen\(\)/, /window\.MenuEditor\?\.init\(/],
  };
  for (const [file, patterns] of Object.entries(sig)) {
    ok(existsSync(path.join(ROOT, 'shell/ui', file)), `缺 ${file}`);
    for (const re of patterns) ok(re.test(source[file]), `${file} 缺 ${re}`);
  }
  for (const re of [/function renderMemory\(/, /function renderLedger\(/, /function renderHistory\(/,
    /window\.MenuEditor\?\.init\(/, /const MEDAL = \{/, /const slots = buildSlots\(\);/]) {
    ok(!re.test(core), `core 还留着已拆走的 ${re}`);
  }
});

check('跨 classic script 的顶层声明不冲突（const/let 不能撞 function）', () => {
  const files = ['app.js', ...VIEW_FILES];
  const decls = {};
  for (const f of files) {
    const src = f === 'app.js' ? core : source[f];
    const m = {};
    for (const line of src.split(/\r?\n/)) {
      const hit = /^(?:const|let|var|function|async function|class)\s+([A-Za-z_$][\w$]*)/.exec(line);
      if (hit) m[hit[1]] = hit[0].split(/\s+/)[0];
    }
    decls[f] = m;
  }
  for (const name of new Set(files.flatMap((f) => Object.keys(decls[f])))) {
    const kinds = files.filter((f) => decls[f][name]).map((f) => ({ f, kind: decls[f][name] }));
    if (kinds.length < 2) continue;
    const lexical = kinds.filter((k) => ['const', 'let', 'class'].includes(k.kind));
    const varish = kinds.filter((k) => ['var', 'function'].includes(k.kind));
    ok(!(lexical.length && varish.length) && lexical.length <= 1,
      `${name} 声明冲突：${kinds.map((k) => `${k.f}:${k.kind}`).join(' ')}`);
  }
});

check('测试源码视图：拼接所有分片，静态契约不用改读单文件', () => {
  const all = readAppSource();
  for (const f of ['app.js', ...VIEW_FILES, 'app-view-loader.js']) ok(all.includes(`// ===== ${f} =====`), `没拼进 ${f}`);
  ok(/function renderLedger\(/.test(all) && /function drawRing\(/.test(all), '拼接后找不到已拆走的函数');
});

let pass = 0;
for (const r of results) {
  if (r.ok) { pass += 1; console.log(`✅ ${r.name}`); }
  else console.log(`❌ ${r.name}\n   ${r.error}`);
}
console.log(`${pass}/${results.length} 通过`);
if (pass !== results.length) process.exitCode = 1;
