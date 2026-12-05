// 全局档位 + 路径越界闸门（2026-11-24）
import { createToolGuard, TOOL_MODES, PATH_FIELDS, GUARD_ERRORS } from '../hub/core/permission/tool-guard.js';
import { createFiles } from '../hub/core/files/index.js';
import { createHub } from '../hub/index.js';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

const results = [];
async function check(name, fn) {
  try { await fn(); results.push({ ok: true, name }); }
  catch (err) { results.push({ ok: false, name, error: String(err?.message ?? err) }); }
}
const eq = (a, b, w) => { if (a !== b) throw new Error(`${w ?? ''} 期望 ${JSON.stringify(b)}，实际 ${JSON.stringify(a)}`); };
const ok = (c, w) => { if (!c) throw new Error(w ?? '应成立'); };

const root = await mkdtemp(path.join(tmpdir(), 'toolguard-root-'));
const outside = await mkdtemp(path.join(tmpdir(), 'toolguard-out-'));

try {
  await check('档位值域与默认：view/workspace/machine，默认 workspace', async () => {
    eq(TOOL_MODES.length, 3);
    ok(TOOL_MODES.includes('view') && TOOL_MODES.includes('workspace') && TOOL_MODES.includes('machine'));
    let mode = 'workspace';
    const files = createFiles({ root, mode: () => mode });
    const g = createToolGuard({ getMode: () => mode, resolveIn: (p, o) => files.resolveIn(p, o) });
    eq(g.mode(), 'workspace');
  });

  await check('view 档：读放行，所有写/改直接拒（不看路径在不在根内）', async () => {
    let mode = 'view';
    const files = createFiles({ root, mode: () => mode });
    const g = createToolGuard({ getMode: () => mode, resolveIn: (p, o) => files.resolveIn(p, o) });
    eq(g.check({ toolId: 'file_read', args: ['a.txt'] }).decision, 'allow', '读要放行');
    eq(g.check({ toolId: 'file_list', args: ['.'] }).decision, 'allow');
    const w = g.check({ toolId: 'file_write', args: ['a.txt', 'x'] });
    eq(w.decision, 'deny');
    eq(w.code, GUARD_ERRORS.VIEW_WRITE);
    eq(g.check({ toolId: 'file_edit', args: ['a.txt', 'x', 'y'] }).decision, 'deny');
  });

  await check('workspace 档：根内放行，跑到根外拒绝（带错误码）', async () => {
    let mode = 'workspace';
    const files = createFiles({ root, mode: () => mode });
    const g = createToolGuard({ getMode: () => mode, resolveIn: (p, o) => files.resolveIn(p, o) });
    eq(g.check({ toolId: 'file_write', args: ['in.txt', 'x'] }).decision, 'allow');
    const bad = g.check({ toolId: 'file_write', args: [path.join(outside, 'out.txt'), 'x'] });
    eq(bad.decision, 'deny');
    eq(bad.code, GUARD_ERRORS.ESCAPE);
    ok(bad.paths.length === 0, '越界路径不该记进 paths');
  });

  await check('禁区（private/.git）即使路径写法合法也拒', async () => {
    let mode = 'workspace';
    const files = createFiles({ root, mode: () => mode });
    const g = createToolGuard({ getMode: () => mode, resolveIn: (p, o) => files.resolveIn(p, o) });
    eq(g.check({ toolId: 'file_read', args: ['private/key.txt'] }).decision, 'deny');
    eq(g.check({ toolId: 'file_write', args: ['.git/config', 'x'] }).decision, 'deny');
  });

  await check('machine 档：绝对路径放行，禁区仍拦', async () => {
    let mode = 'machine';
    const files = createFiles({ root, mode: () => mode });
    const g = createToolGuard({ getMode: () => mode, resolveIn: (p, o) => files.resolveIn(p, o) });
    eq(g.check({ toolId: 'file_write', args: [path.join(outside, 'm.txt'), 'x'] }).decision, 'allow');
    eq(g.check({ toolId: 'file_write', args: [path.join(outside, 'private', 'k.txt'), 'x'] }).decision, 'deny');
  });

  await check('只登记落盘工具：tts_synth/desktop 等不进路径表，闸门放行（有各自闸）', async () => {
    let mode = 'workspace';
    const files = createFiles({ root, mode: () => mode });
    const g = createToolGuard({ getMode: () => mode, resolveIn: (p, o) => files.resolveIn(p, o) });
    ok(!PATH_FIELDS['tts_synth'], 'tts_synth 不该在路径表里');
    eq(g.check({ toolId: 'tts_synth', args: ['你好'] }).decision, 'allow');
    eq(g.check({ toolId: 'desktop_open', args: ['notepad'] }).decision, 'allow');
  });

  await check('JSON 对象入参也能取到 path 字段', async () => {
    let mode = 'workspace';
    const files = createFiles({ root, mode: () => mode });
    const g = createToolGuard({ getMode: () => mode, resolveIn: (p, o) => files.resolveIn(p, o) });
    eq(g.check({ toolId: 'file_write', args: { path: 'obj.txt', text: 'x' } }).decision, 'allow');
    const bad = g.check({ toolId: 'file_write', args: { path: path.join(outside, 'o.txt'), text: 'x' } });
    eq(bad.decision, 'deny');
  });

  await check('中枢：view 档下 file_write 经 registry.runTool 被拒，file_read 仍可读', async () => {
    const data = path.join(root, 'hubdata');
    const cfg = { adapters: {}, files: { root } };
    const hub = await createHub({ dataDir: data, adaptersDir: path.resolve('hub/adapters'), port: 0, token: 't', skipLock: true, exitOnShutdown: false, config: cfg });
    try {
      await hub.filesMode.set('workspace');
      await hub.codeSession.open({ note: 'test' });   // workspace 档写要先开任务授权
      const w = await hub.registry.runTool('file_write', ['viahub.txt', 'hi']);
      ok(w.ok, w.error);
      const r0 = await hub.registry.runTool('file_read', ['viahub.txt']);
      ok(r0.ok, r0.error);
      await hub.filesMode.set('view');
      const w2 = await hub.registry.runTool('file_write', ['blocked.txt', 'x']);
      eq(w2.ok, false, 'view 档写要被拒');
      eq(w2.code, GUARD_ERRORS.VIEW_WRITE);
      const r2 = await hub.registry.runTool('file_read', ['viahub.txt']);
      ok(r2.ok, 'view 档读仍可用');
      await hub.filesMode.set('workspace');
      const out = await hub.registry.runTool('file_write', [path.join(outside, 'escape.txt'), 'x']);
      eq(out.ok, false, '越界写要被拒');
      eq(out.code, GUARD_ERRORS.ESCAPE);
    } finally {
      await hub.shutdown?.().catch(() => {});
    }
  });

  await check('档位落盘：view 写进 files-mode.json，重启后仍是 view', async () => {
    const data = path.join(root, 'hubdata2');
    const cfg = { adapters: {}, files: { root } };
    let hub = await createHub({ dataDir: data, adaptersDir: path.resolve('hub/adapters'), port: 0, token: 't', skipLock: true, exitOnShutdown: false, config: cfg });
    await hub.filesMode.set('view');
    const raw = JSON.parse(await readFile(path.join(data, 'files-mode.json'), 'utf8'));
    eq(raw.mode, 'view');
    await hub.shutdown?.().catch(() => {});
    hub = await createHub({ dataDir: data, adaptersDir: path.resolve('hub/adapters'), port: 0, token: 't', skipLock: true, exitOnShutdown: false, config: cfg });
    try { eq(hub.filesMode.get(), 'view'); }
    finally { await hub.shutdown?.().catch(() => {}); }
  });

} finally {
  await rm(root, { recursive: true, force: true }).catch(() => {});
  await rm(outside, { recursive: true, force: true }).catch(() => {});
  const failed = results.filter((r) => !r.ok);
  for (const r of results) console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${r.name}${r.error ? '  ' + r.error : ''}`);
  console.log(`\n${results.length - failed.length}/${results.length} 通过`);
  if (failed.length) process.exitCode = 1;
}
