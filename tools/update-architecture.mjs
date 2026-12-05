#!/usr/bin/env node
// 一键更新灵溪运行时架构图：
//   1) 从 candidate.json 收集所有被引用的源文件，做临时 git 快照提交
//   2) 把 meta.repository.revision 指向该快照（不动 HEAD / 真实 index）
//   3) 调用 archify deliver 重编 HTML
//   4) 往成品 HTML 注入「更新架构图」按钮（编译产物每次会被覆盖，所以放在这里）
//   5) 输出 JSON 结果，供页面按钮/命令行消费
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const REPO = 'I:/desk-companion';
const CANDIDATE = path.join(REPO, '.archify/architecture-lingxi-20261204-122127/candidate.json');
const OUTPUT = path.join(REPO, 'docs/架构-桌面灵溪-运行时-2026-12-04.html');
const ARCHIFY = 'C:/Users/<用户名>/WorkBuddy/2026-11-30-21-03-43/.agents/skills/archify/bin/archify.mjs';
const TAG = 'archify-working-2026-12-04';
const ENDPOINT = 'http://127.0.0.1:17889/update';

function fail(msg) {
  console.log(JSON.stringify({ ok: false, error: String(msg).slice(-3000) }));
  process.exit(1);
}

function git(args, extraEnv) {
  const r = spawnSync('git', args, {
    encoding: 'utf8', cwd: REPO,
    env: { ...process.env, ...(extraEnv || {}) },
    maxBuffer: 10 * 1024 * 1024,
  });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} 失败: ${r.stderr || r.stdout}`);
  return r.stdout.trim();
}

function collectSourcePaths(spec) {
  const set = new Set();
  for (const c of spec.components || []) for (const s of c.sources || []) if (s.path) set.add(s.path);
  for (const c of spec.cards || []) for (const s of c.sources || []) if (s.path) set.add(s.path);
  for (const b of spec.boundaries || []) for (const s of b.sources || []) if (s.path) set.add(s.path);
  return [...set].sort();
}

function makeSnapshot(spec) {
  const idx = path.join(os.tmpdir(), `archify-index-${process.pid}-${Date.now()}`);
  try {
    git(['read-tree', 'HEAD'], { GIT_INDEX_FILE: idx });
    const files = collectSourcePaths(spec).filter((p) => existsSync(path.join(REPO, p)));
    if (files.length) git(['add', '--', ...files], { GIT_INDEX_FILE: idx });
    const tree = git(['write-tree'], { GIT_INDEX_FILE: idx });
    const stamp = new Date().toISOString().slice(0, 19).replace('T', ' ');
    const commit = git(['commit-tree', tree, '-p', 'HEAD', '-m', `archify working tree snapshot ${stamp}`], {
      GIT_AUTHOR_NAME: 'archify', GIT_AUTHOR_EMAIL: 'archify@local',
      GIT_COMMITTER_NAME: 'archify', GIT_COMMITTER_EMAIL: 'archify@local',
    });
    git(['tag', '-f', TAG, commit]);
    return { commit, files: files.length };
  } finally {
    try { unlinkSync(idx); } catch (_) {}
  }
}

const BUTTON_HTML = `
    <button id="btn-arch-update" type="button" title="重新编译架构图" aria-label="更新架构图">
      <span class="toolbar-icon" aria-hidden="true">&#8635;</span>
      <span id="arch-update-label">更新架构图</span>
    </button>`;

const BUTTON_STYLE = `
  <style id="arch-update-style">
    #btn-arch-update[disabled] { opacity: .55; cursor: progress; }
    #btn-arch-update[data-state="ok"] { font-weight: 500; }
    #btn-arch-update[data-state="error"] { opacity: 1; }
  </style>`;

const BUTTON_SCRIPT = `
  <script id="arch-update-script">
  (function () {
    var btn = document.getElementById('btn-arch-update');
    var label = document.getElementById('arch-update-label');
    if (!btn || !label) return;
    var START = 'node I:/desk-companion/tools/arch-update-server.mjs';
    function restore(old, state) {
      btn.disabled = false;
      btn.removeAttribute('data-state');
      label.textContent = old;
    }
    btn.addEventListener('click', function () {
      if (btn.disabled) return;
      var old = label.textContent;
      btn.disabled = true;
      label.textContent = '更新中…';
      fetch('${ENDPOINT}', { method: 'POST', headers: { 'Content-Type': 'text/plain' } })
        .then(function (r) { return r.json(); })
        .then(function (d) {
          if (d && d.ok) {
            btn.setAttribute('data-state', 'ok');
            label.textContent = '已更新';
            setTimeout(function () { location.reload(); }, 1000);
          } else {
            btn.setAttribute('data-state', 'error');
            label.textContent = '更新失败';
            window.alert('架构图更新失败：\\n' + ((d && d.error) || '未知错误'));
            restore(old);
          }
        })
        .catch(function (e) {
          btn.setAttribute('data-state', 'error');
          label.textContent = '服务未启动';
          window.alert('更新服务没启动，请在终端运行：\\n' + START + '\\n\\n' + e.message);
          restore(old);
        });
    });
  })();
  <\/script>`;

function injectButton(html) {
  if (html.includes('id="btn-arch-update"')) return { html, injected: false };
  const marker = '<div class="toolbar" role="toolbar" aria-label="图表操作">';
  if (!html.includes(marker)) throw new Error('找不到工具栏注入点');
  if (!html.includes('</head>') || !html.includes('</body>')) throw new Error('HTML 结构异常');
  let out = html.replace(marker, marker + BUTTON_HTML);
  out = out.replace('</head>', BUTTON_STYLE + '\n  </head>');
  out = out.replace('</body>', BUTTON_SCRIPT + '\n</body>');
  return { html: out, injected: true };
}

function main() {
  let spec = JSON.parse(readFileSync(CANDIDATE, 'utf8'));
  const backup = CANDIDATE + '.bak-before-auto-update';
  copyFileSync(CANDIDATE, backup);

  const snap = makeSnapshot(spec);
  spec.meta.repository.revision = snap.commit;
  writeFileSync(CANDIDATE, JSON.stringify(spec, null, 2) + '\n', 'utf8');

  const r = spawnSync(process.execPath, [
    ARCHIFY, 'deliver', 'architecture', CANDIDATE, OUTPUT,
    '--quality', 'showcase', '--repo-root', REPO, '--json',
  ], { encoding: 'utf8', cwd: REPO, maxBuffer: 30 * 1024 * 1024, timeout: 300000 });

  const text = (r.stdout || '') + '\n' + (r.stderr || '');
  let built = null;
  const i = text.indexOf('{');
  if (i >= 0) { try { built = JSON.parse(text.slice(i)); } catch (_) {} }
  if (r.status !== 0 || !built || built.ok === false) {
    fail(`archify 编译失败: ${(built && built.error) || text.slice(-2500)}`);
  }

  const before = readFileSync(OUTPUT, 'utf8');
  const { html, injected } = injectButton(before);
  if (injected) writeFileSync(OUTPUT, html, 'utf8');

  console.log(JSON.stringify({
    ok: true,
    revision: snap.commit,
    sources: snap.files,
    injected,
    output: OUTPUT,
    bytes: Buffer.byteLength(html, 'utf8'),
  }, null, 2));
}

try { main(); } catch (e) { fail(e && e.stack ? e.stack : e); }
