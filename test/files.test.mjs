// 文件服务（2026-11-20）：读/写/改/列/搜、锁根、禁区、片段唯一性
import { createFiles } from '../hub/core/files/index.js';
import { CAPABILITIES } from '../hub/capabilities.js';
import { createHub } from '../hub/index.js';
import { contractFor } from '../hub/core/action/contract.js';
import { mkdtemp, rm, mkdir, writeFile, readFile, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

const results = [];
async function check(name, fn) {
  try { await fn(); results.push({ ok: true, name }); }
  catch (err) { results.push({ ok: false, name, error: String(err?.message ?? err) }); }
}
const eq = (a, b, w) => { if (a !== b) throw new Error(`${w ?? ''} 期望 ${JSON.stringify(b)}，实际 ${JSON.stringify(a)}`); };
const ok = (c, w) => { if (!c) throw new Error(w ?? '应成立'); };

const dir = await mkdtemp(path.join(tmpdir(), 'files-test-'));
const files = createFiles({ root: dir });

try {
  await check('写→读回来一致', async () => {
    const w = await files.write('src/a.js', 'export const x = 1;\n');
    ok(w.ok, w.error);
    const r = await files.read('src/a.js');
    eq(r.text, 'export const x = 1;\n');
    eq(r.lines, 2);
  });

  await check('改一段：唯一片段才改', async () => {
    const e = await files.edit('src/a.js', 'x = 1', 'x = 2');
    ok(e.ok, e.error);
    eq((await files.read('src/a.js')).text, 'export const x = 2;\n');
  });

  await check('片段不唯一要 all 才改', async () => {
    await files.write('src/b.txt', 'aa\nbb\naa\n');
    const e = await files.edit('src/b.txt', 'aa', 'cc');
    ok(!e.ok, '重复片段应拒');
    eq(e.code, 'AMBIGUOUS');
    const e2 = await files.edit('src/b.txt', 'aa', 'cc', { all: true });
    ok(e2.ok, e2.error);
    eq(e2.replaced, 2);
  });

  await check('找不到的片段拒', async () => {
    const e = await files.edit('src/a.js', '不存在的东西', 'x');
    eq(e.code, 'NOT_FOUND');
  });

  await check('跑出工作区被拒', async () => {
    const r = await files.read('../外面.txt');
    eq(r.code, 'ESCAPE');
    const r2 = await files.read('C:/Windows/win.ini');
    eq(r2.code, 'ESCAPE');
  });

  // 2026-11-20：光靠 path.resolve 挡不住 junction —— 复核前自己先探到过（能列出 C:\Users）
  await check('经 junction 跳出工作区也被拒', async () => {
    const link = path.join(dir, 'link-out');
    try { await symlink('C:/Users', link, 'junction'); } catch (e) { console.log('（这条平台建不了 junction，跳过：' + e.code + '）'); return; }   // 没权限就跳过
    eq((await files.list('link-out', { depth: 1 })).code, 'ESCAPE');
    eq((await files.read('link-out/x.txt')).code, 'ESCAPE');
    eq((await files.write('link-out/x.txt', 'x')).code, 'ESCAPE');
  });

  await check('禁区不许碰（.git / private / node_modules）', async () => {
    await mkdir(path.join(dir, '.git'));
    await writeFile(path.join(dir, '.git', 'config'), 'x');
    eq((await files.read('.git/config')).code, 'DENIED');
    await mkdir(path.join(dir, 'private'));
    eq((await files.write('private/key.txt', 'x')).code, 'DENIED');
  });

  // 复核抓到过：NTFS 不分大小写，按字面比 `private` 会漏掉 `PRIVATE`
  await check('禁区大小写不敏感', async () => {
    await mkdir(path.join(dir, 'PRIVATE'), { recursive: true });
    await writeFile(path.join(dir, 'PRIVATE', 'secret.txt'), 's');
    eq((await files.read('PRIVATE/secret.txt')).code, 'DENIED');
    eq((await files.write('PRIVATE/x.txt', 's')).code, 'DENIED');
    await mkdir(path.join(dir, '.GIT'), { recursive: true });
    await writeFile(path.join(dir, '.GIT', 'config'), 'x');
    eq((await files.read('.GIT/config')).code, 'DENIED');
  });

  // 复核抓到过：replace 串里的 $& 会被当反向引用，静默改坏内容
  await check('替换串里的 $& 当普通字符', async () => {
    await files.write('src/dollar.txt', 'const x = 1;');
    const e = await files.edit('src/dollar.txt', 'x = 1', 'x = $& + 1');
    ok(e.ok, e.error);
    eq((await files.read('src/dollar.txt')).text, 'const x = $& + 1;');
  });

  // 复核抓到过：CRLF 文件用 \n 写 find 会 NOT_FOUND
  await check('CRLF 文件按 \\n 写 find 也能改，且保留 CRLF', async () => {
    await files.write('src/crlf.txt', 'a\r\nb\r\nc\r\n');
    const e = await files.edit('src/crlf.txt', 'b\n', 'B\n');
    ok(e.ok, e.error);
    eq(e.crlf, true);
    eq((await files.read('src/crlf.txt')).text, 'a\r\nB\r\nc\r\n');
  });

  await check('BOM 改了还在', async () => {
    await files.write('src/bom.txt', '\ufeffhi\n');
    const e = await files.edit('src/bom.txt', 'hi', 'yo');
    ok(e.ok, e.error);
    eq((await files.read('src/bom.txt')).text, 'yo\n');
    eq((await files.read('src/bom.txt')).bom, true);
  });

  await check('列目录带类型、跳过禁区', async () => {
    const l = await files.list('.', { depth: 2 });
    ok(l.ok, l.error);
    const paths = l.entries.map((e) => e.path);
    ok(paths.includes('src/'), '应有 src/');
    ok(!paths.some((p) => p.startsWith('.git')), '不该列出 .git');
  });

  await check('搜内容有行号', async () => {
    const g = await files.grep('export const', '.', { max: 10 });
    ok(g.ok, g.error);
    ok(g.hits.some((h) => h.path.includes('src/a.js') && h.line === 1), '应命中 a.js 第 1 行');
  });

  await check('超大文件拒读', async () => {
    const small = createFiles({ root: dir, maxReadBytes: 10 });
    const r = await small.read('src/a.js');
    eq(r.code, 'TOO_BIG');
  });

  await check('五个文件工具都进了能力清单、都有契约', async () => {
    for (const id of ['file_list', 'file_read', 'file_grep', 'file_write', 'file_edit']) {
      ok(CAPABILITIES.some((c) => c.id === id), `能力清单缺 ${id}`);
      ok(contractFor(id), `契约缺 ${id}`);
    }
  });

  await check('写是原子的：临时文件不残留', async () => {
    await files.write('src/c.js', 'ok');
    const l = await files.list('src');
    ok(!l.entries.some((e) => e.path.includes('.tmp-')), '不该留 .tmp- 文件');
  });
  // 2026-11-20：两档权限 —— 工作区 / 整机
  await check('权限模式：工作区外拒绝，整机模式放行（禁区仍拦）', async () => {
    const outside = await mkdtemp(path.join(tmpdir(), 'outside-'));
    try {
      let mode = 'workspace';
      const f = createFiles({ root: dir, mode: () => mode });
      const target = path.join(outside, 'x.txt');
      eq((await f.write(target, 'hi')).code, 'ESCAPE');
      mode = 'machine';
      const w = await f.write(target, 'hi');
      ok(w.ok, w.error);
      eq((await f.read(target)).text, 'hi');
      eq((await f.write(path.join(outside, 'private', 'k.txt'), 'x')).code, 'DENIED');
    } finally {
      await rm(outside, { recursive: true, force: true });
    }
  });

  await check('中枢：模式默认工作区，切换后落盘、重启仍是整机', async () => {
    const data = path.join(dir, 'modehub');
    const cfg = { adapters: {}, files: { root: dir } };
    const hub = await createHub({ dataDir: data, adaptersDir: path.resolve('hub/adapters'), port: 0, token: 't', skipLock: true, exitOnShutdown: false, config: cfg });
    try {
      eq(hub.filesMode.get(), 'workspace');
      await hub.filesMode.toggle();
      eq(hub.filesMode.get(), 'machine');
      const raw = JSON.parse(await readFile(path.join(data, 'files-mode.json'), 'utf8'));
      eq(raw.mode, 'machine');
    } finally {
      await hub.shutdown?.().catch(() => {});
    }
    const hub2 = await createHub({ dataDir: data, adaptersDir: path.resolve('hub/adapters'), port: 0, token: 't', skipLock: true, exitOnShutdown: false, config: cfg });
    try {
      eq(hub2.filesMode.get(), 'machine');
    } finally {
      await hub2.shutdown?.().catch(() => {});
    }
  });

} finally {
  const failed = results.filter((r) => !r.ok);
  for (const r of results) console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${r.name}${r.error ? '  ' + r.error : ''}`);
  console.log(`\n${results.length - failed.length}/${results.length} 通过`);
  await rm(dir, { recursive: true, force: true });
  process.exit(failed.length ? 1 : 0);
}
