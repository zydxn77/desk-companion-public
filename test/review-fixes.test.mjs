// 2026-11-15 审核回归：把两个子智能体抓到的真问题各钉一条断言，防止再退回去
import http from 'node:http';
import WebSocket from 'ws';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createHub } from '../hub/index.js';
import { PermissionPolicy } from '../hub/core/permission/policy.js';
import { makeBackup } from '../hub/store/backup.js';
import { Store } from '../hub/store/index.js';
import { createCognitiveAdapter } from '../hub/core/cognition/index.js';
import { createPersonalityEvolution, makeCandidate } from '../hub/core/personality-evolution/index.js';
import { makeVersions } from '../hub/core/personality-evolution/versions.js';

const results = [];
async function check(name, fn) {
  try { await fn(); results.push({ ok: true, name }); }
  catch (err) { results.push({ ok: false, name, error: String(err?.stack ?? err) }); }
}
const ok = (c, w) => { if (!c) throw new Error(w); };
const eq = (a, b, w) => { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${w ?? ''} 期望 ${JSON.stringify(b)}，实际 ${JSON.stringify(a)}`); };
const throws = async (p, code, w) => {
  try { await p; } catch (err) { eq(err?.code, code, `${w} 错误码`); return err; }
  throw new Error(`${w ?? ''} 应该抛错但没抛`);
};

const tmp = await mkdtemp(path.join(tmpdir(), 'review-fixes-'));
const store = new Store();
let clock = Date.parse('2026-11-15T12:00:00Z');
const now = () => clock;
const DAY = 86_400_000;

try {
  await check('审核-1 桌面权限门：authorize 传在 config 外面时也必须生效（之前整道门没接上）', async () => {
    const { makeDesktop } = await import('../hub/desktop/control.js');
    const p = new PermissionPolicy({});
    const d = makeDesktop({
      config: { enabled: true, apps: { probe: { label: 'p', cmd: process.execPath, args: ['-e', '0'] } } },
      log: null,
      authorize: (c, s) => p.check({ capability: c, scope: s }),
    });
    let code = '';
    try { await d.openApp('probe'); } catch (err) { code = err.code; }
    eq(code, 'PERMISSION_DENIED', '白名单里的软件也要过权限门');
  });

  await check('审核-2 授权库：并发写不坏、坏文件不许静默变空表', async () => {
    const dir = path.join(tmp, 'perm');
    await mkdir(dir, { recursive: true });
    const file = path.join(dir, 'permissions.json');
    const policy = new PermissionPolicy({ persist: {
      async load() { return JSON.parse(await readFile(file, 'utf8')); },
      async save(rows) { await store.writeJson(file, rows); },
    } });
    // 并发 20 次写：每一刻读出来都必须是完整 JSON（原子写）
    await Promise.all(Array.from({ length: 20 }, (_, i) => policy.grant({ capability: 'browser.read_active_tab', scope: `tab:${i}`, by: 'user' })));
    const rows = JSON.parse(await readFile(file, 'utf8'));
    ok(Array.isArray(rows) && rows.length === 20, `应是 20 条完整 JSON，实际 ${rows.length}`);
    // 坏文件：load 要抛，且把坏件改名留证（不是 return []）
    await writeFile(file, '{"broken": ', 'utf8');
    let threw = false;
    try { await policy.load(); } catch { threw = true; }
    ok(threw, '坏文件必须抛错，不能静默当空库');
  });

  await check('审核-3 审计：执行失败记 allowed（执行过），真拒绝才记 denied', async () => {
    const hub = await createHub({
      dataDir: path.join(tmp, 'data-a'), adaptersDir: path.resolve('hub/adapters'),
      port: 0, token: 't', skipLock: true, exitOnShutdown: false,
      config: { adapters: { exec: { enabled: true, config: { tools: [{ id: 'boom', label: '必失败', cmd: 'cmd.exe', args: ['/c', 'exit', '3'], argPattern: '^.{0,10}$' }] } } } },
    });
    try {
      await hub.actions.execTool('boom', []).catch(() => {});
      const raw = await readFile(path.join(tmp, 'data-a', 'actions.jsonl'), 'utf8');
      const rows = raw.split('\n').filter(Boolean).map((l) => JSON.parse(l));
      const failed = rows.filter((r) => r.id === 'exec.run' && r.state === 'failed');
      ok(failed.length > 0, '应有 failed 行');
      ok(failed.every((r) => r.decision === 'allowed'), `失败但执行过的应记 allowed，实际 ${JSON.stringify(failed.map((r) => r.decision))}`);
    } finally { await hub.shutdown(0, 'test').catch(() => {}); }
  });

  await check('审核-4 confirm 的 ack 只回一条，且带着中枢的拒绝理由', async () => {
    const hub = await createHub({
      dataDir: path.join(tmp, 'data-b'), adaptersDir: path.resolve('hub/adapters'),
      port: 0, token: 't', skipLock: true, exitOnShutdown: false, config: { adapters: {} },
    });
    try {
      const ws = new WebSocket(`ws://127.0.0.1:${hub.port}`, { headers: { 'x-hub-token': 't' } });
      await new Promise((res, rej) => { ws.once('open', res); ws.once('error', rej); });
      ws.send(JSON.stringify({ t: 'hello', want: 'snapshot' }));
      await new Promise((r) => setTimeout(r, 200));
      const acks = [];
      ws.on('message', (raw) => { const m = JSON.parse(raw.toString()); if (m.t === 'ack' && m.rid === 'r-c') acks.push(m); });
      ws.send(JSON.stringify({ t: 'confirm', correlationId: 'nope', rid: 'r-c' }));
      await new Promise((r) => setTimeout(r, 400));
      ws.close();
      eq(acks.length, 1, `confirm 只该回一条 ack，实际 ${acks.length}`);
      eq(acks[0].ok, false, '确认不存在的动作应回 ok:false');
      ok(acks[0].reason, '要带拒绝理由');
    } finally { await hub.shutdown(0, 'test').catch(() => {}); }
  });

  await check('审核-5 认知级联：只写 source.ref 的主张、证据直指记忆、关系都要失效', async () => {
    const cog = createCognitiveAdapter({ dataDir: path.join(tmp, 'cog'), store, now });
    await cog.reload();
    // 只写 source.ref，不填 memoryRefs
    const a = await cog.addClaim({ text: '他周三要交论文', source: { kind: 'memory', ref: 'm-src' }, memoryRefs: [] });
    const b = await cog.addClaim({ text: '他这周很闲', source: { kind: 'memory', ref: 'm-other' }, memoryRefs: [] });
    // 证据直指记忆（挂在没引用它的主张上）
    await cog.addEvidence({ claimId: b.id, kind: 'memory', ref: 'm-src' });
    await cog.link({ from: a.id, to: b.id, type: 'CONTRADICTS' });
    eq(cog.claimsForMemory('m-src').length, 2, 'source.ref 与证据 ref 都要能反查到主张');
    const r = await cog.invalidateByMemory('m-src', { reason: '删记忆' });
    ok(r.claims >= 1, '要有主张失效');
    ok(r.relations >= 1, '关系也要失效');
    const nb = cog.neighbors(a.id);
    eq(nb.CONTRADICTS.length, 0, '失效的关系不再参与推理');
  });

  await check('审核-6 人格候选：提出来的一律 proposed；没有人工批准不许 apply', async () => {
    const evo = createPersonalityEvolution({ dataDir: path.join(tmp, 'pdata'), store, now });
    await evo.load();
    const c = await evo.propose({
      feature: 'likes_tea', category: 'preference', source: { kind: 'reflection', ref: 'r' },
      status: 'approved', scope: 'stable', confidence: 0.99,   // 调用方想塞「已批准」
    });
    eq(c.status, 'proposed', 'propose 必须强制 proposed');
    eq(c.scope, 'short_term', 'propose 必须强制 short_term');
    eq(c.confidence, 0, 'propose 必须强制置信 0');
    await throws(evo.apply(c.id), 'NOT_APPROVED_BY_USER', '没批准不许入库');
  });

  await check('审核-7 回滚：缺标记的版本不许滚进正本（不然 persona.mjs 会卡死）', async () => {
    const dir = path.join(tmp, 'persona');
    await mkdir(path.join(dir, 'versions'), { recursive: true });
    await writeFile(path.join(dir, 'current.md'), ['# 正本', '<!-- persona:begin -->', '旧', '<!-- persona:end -->', '<!-- facts:begin -->', 'f', '<!-- facts:end -->', ''].join('\n'), 'utf8');
    await writeFile(path.join(dir, 'versions', 'bad.md'), '# 只有标题，没有标记\n', 'utf8');
    const v = makeVersions({ dir, now });
    await throws(v.rollback('bad'), 'BAD_VERSION', '缺标记要拒');
    ok((await v.current()).includes('<!-- persona:begin -->'), '正本不能被坏版本换掉');
  });

  await check('审核-8 备份：半成品 .tmp 目录不算快照；清单里的越界路径不许被恢复', async () => {
    const dataDir = path.join(tmp, 'bk');
    await mkdir(path.join(dataDir, 'brain'), { recursive: true });
    await writeFile(path.join(dataDir, 'brain', 'memory.jsonl'), '{"id":"a","status":"active"}\n', 'utf8');
    const backup = makeBackup({ dataDir, store, retention: 7, now });
    const snap = await backup.run({ label: 'audit' });
    // 伪造一个半成品 staging：list 不该认它
    await mkdir(path.join(backup.root, '.tmp-20990101-000'), { recursive: true });
    await writeFile(path.join(backup.root, '.tmp-20990101-000', 'manifest.json'), JSON.stringify({ name: '20990101-000', files: {} }), 'utf8');
    const names = (await backup.list()).map((m) => m.name);
    ok(!names.some((n) => n.startsWith('.tmp-')), 'staging 不该出现在 list 里');
    // 清单里塞一个越界路径：verify 要判不合法，restore 要拒
    const mf = JSON.parse(await readFile(path.join(backup.root, snap.name, 'manifest.json'), 'utf8'));
    mf.files['../../escape.txt'] = { bytes: 1, sha256: 'x', lines: null };
    await writeFile(path.join(backup.root, snap.name, 'manifest.json'), JSON.stringify(mf), 'utf8');
    const v = await backup.verify(snap.name);
    ok(!v.ok, '越界路径要判不合法');
    await throws(backup.restore(snap.name, path.join(tmp, 'bk-restore')), 'SNAPSHOT_BAD', '不许恢复越界路径');
  });
} finally {
  await rm(tmp, { recursive: true, force: true }).catch(() => {});
  const failed = results.filter((r) => !r.ok);
  for (const r of results) console.log(`${r.ok ? '✅' : '❌'} ${r.name}`);
  for (const r of failed) console.log(`\n${r.name}\n${r.error}\n`);
  console.log(`\n${results.length - failed.length}/${results.length} 通过`);
  process.exit(failed.length ? 1 : 0);
}
