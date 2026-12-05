// B2 备份 / 恢复演练契约测试：快照完整、校验能抓坏、保留策略、恢复可用、并发不 torn
import { mkdtemp, mkdir, readdir, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Store } from '../hub/store/index.js';
import { makeBackup } from '../hub/store/backup.js';
import { Memory } from '../hub/core/memory/index.js';
import { GoalRepository } from '../hub/core/goal/repository.js';

const results = [];
async function check(name, fn) {
  try { await fn(); results.push({ ok: true, name }); }
  catch (err) { results.push({ ok: false, name, error: String(err?.stack ?? err) }); }
}
const ok = (c, w) => { if (!c) throw new Error(w); };
const eq = (a, b, w) => { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${w ?? ''} 期望 ${JSON.stringify(b)}，实际 ${JSON.stringify(a)}`); };

const root = await mkdtemp(path.join(tmpdir(), 'backup-test-'));
const store = new Store();
let nowMs = Date.parse('2026-11-15T12:00:00Z');

async function seedData() {
  const dataDir = path.join(root, 'data');
  await mkdir(path.join(dataDir, 'brain'), { recursive: true });
  await mkdir(path.join(dataDir, 'personality', 'versions'), { recursive: true });
  await mkdir(path.join(dataDir, 'logs'), { recursive: true });
  await mkdir(path.join(dataDir, 'screenshots'), { recursive: true });
  const mem = new Memory(path.join(dataDir, 'brain'), { store });
  await mem.load();
  for (let i = 0; i < 5; i++) await mem.addRecord({ text: `记忆 ${i}`, source: 'interaction' });
  const repo = new GoalRepository(dataDir, { store });
  await repo.load();
  await repo.save({ id: 'g1', title: '切完 V2', status: 'ACTIVE', progress: 0.3 });
  await store.writeLines(path.join(dataDir, 'actions.jsonl'), [{ id: 'a1' }, { id: 'a2' }]);
  await store.writeJson(path.join(dataDir, 'permissions.json'), [{ id: 'p1', capability: 'browser.read_active_tab' }]);
  await writeFile(path.join(dataDir, 'personality', 'current.md'), '# 人格正本\n', 'utf8');
  await writeFile(path.join(dataDir, 'personality', 'versions', 'v1.md'), '# v1\n', 'utf8');
  await writeFile(path.join(dataDir, 'logs', 'hub.jsonl'), '{"ts":1}\n', 'utf8');
  await writeFile(path.join(dataDir, 'runtime.json'), '{"token":"不该进备份"}\n', 'utf8');
  await writeFile(path.join(dataDir, 'screenshots', 'old.png'), 'old', 'utf8');
  const old = new Date(Date.now() - 30 * 86_400_000);
  await utimes(path.join(dataDir, 'screenshots', 'old.png'), old, old);
  return dataDir;
}

const dataDir = await seedData();
const backup = makeBackup({ dataDir, store, retention: 7, screenshotDays: 7, now: () => (nowMs += 86_400_000) });

try {
  await check('快照：身份数据全在，logs / runtime.json 不进，过期截图不进', async () => {
    const snap = await backup.run({ label: 'unit' });
    const files = Object.keys(snap.manifest.files).map((f) => f.replace(/\\/g, '/')).sort();
    ok(files.includes('brain/memory.jsonl'), '记忆要在');
    ok(files.includes('goals.jsonl'), '目标要在');
    ok(files.includes('actions.jsonl'), '动作账要在');
    ok(files.includes('permissions.json'), '授权要在');
    ok(files.includes('personality/current.md'), '人格正本要在');
    ok(files.includes('personality/versions/v1.md'), '人格版本要在');
    ok(!files.some((f) => f.startsWith('logs/')), '日志不进备份');
    ok(!files.includes('runtime.json'), 'runtime.json（带 token）不进备份');
    ok(!files.some((f) => f.startsWith('screenshots/')), '过期截图不进备份');
    const v = await backup.verify(snap.name);
    ok(v.ok, `刚做的快照应校验通过：${JSON.stringify(v.bad)}`);
  });

  await check('校验：动了快照里的文件，sha256 对不上就要报', async () => {
    const snap = (await backup.list()).at(-1);
    const target = path.join(backup.root, snap.name, 'files', 'goals.jsonl');
    await writeFile(target, '{"id":"tampered"}\n', 'utf8');
    const v = await backup.verify(snap.name);
    ok(!v.ok, '篡改应被发现');
    ok(v.bad.some((b) => b.rel.replace(/\\/g, '/') === 'goals.jsonl'), '要点名是哪个文件');
  });

  await check('恢复：拒绝非空目录；恢复到空目录后真装载器读得出条数', async () => {
    // 上一条用例故意把最早那份改坏了 —— 这里现做一份干净的，别拿被篡改的当恢复源
    const src = await backup.run({ label: 'restore-src' });
    const snap = { name: src.name };
    const v0 = await backup.verify(snap.name);
    ok(v0.ok, `用来恢复的快照本身要完好：${JSON.stringify(v0.bad)}`);
    const busy = path.join(root, 'busy');
    await mkdir(busy, { recursive: true });
    await writeFile(path.join(busy, 'x'), 'x', 'utf8');
    let code = '';
    try { await backup.restore(snap.name, busy); } catch (err) { code = err.code; }
    eq(code, 'TARGET_NOT_EMPTY', '非空目录必须拒绝');

    const to = path.join(root, 'restored');
    const r = await backup.restore(snap.name, to);
    ok(r.ok, '恢复应成功');
    const mem = new Memory(path.join(to, 'brain'), { store });
    eq(await mem.load(), 5, '恢复后记忆条数要一致');
    const repo = new GoalRepository(to, { store });
    eq(await repo.load(), 1, '恢复后目标条数要一致');
    const actions = (await readFile(path.join(to, 'actions.jsonl'), 'utf8')).split('\n').filter(Boolean);
    eq(actions.length, 2, '动作账行数一致');
  });

  await check('保留策略：跑 9 次只留最近 7 份，且留下的是最新的', async () => {
    for (let i = 0; i < 9; i++) await backup.run({ label: `r${i}` });
    const all = await backup.list();
    eq(all.length, 7, '只留 7 份');
    ok(all.at(-1).name.includes('r8'), `最新一份应是 r8，实际 ${all.at(-1).name}`);
  });

  await check('并发：备份时同时在写，每份快照都是完整前缀（不 torn），写也没丢', async () => {
    const live = path.join(dataDir, 'actions.jsonl');
    const before = (await readFile(live, 'utf8')).split('\n').filter(Boolean).length;
    const writes = Array.from({ length: 30 }, (_, i) => (async () => {
      await new Promise((r) => setTimeout(r, i % 5));
      await store.appendJsonl(live, { id: `c${i}` });
    })());
    // 备份与写并行跑
    const snaps = [];
    const backupJobs = (async () => {
      for (let i = 0; i < 3; i++) snaps.push(await backup.run({ label: `c${i}` }));
    })();
    await Promise.all([...writes, backupJobs]);
    for (const s of snaps) {
      const v = await backup.verify(s.name);
      ok(v.ok, `快照 ${s.name} 应完整`);
      const raw = await readFile(path.join(backup.root, s.name, 'files', 'actions.jsonl'), 'utf8');
      ok(raw.endsWith('\n'), '快照里的 jsonl 应以换行结尾');
      const rows = raw.split('\n').filter(Boolean).map((l) => JSON.parse(l));
      ok(rows.length >= before, `快照里至少要有备份前的 ${before} 行`);
      ok(rows.length <= before + 30, '不能多出行');
    }
    const after = (await readFile(live, 'utf8')).split('\n').filter(Boolean).length;
    eq(after, before + 30, '并发写不能丢');
  });

  await check('P2 演练用的清单对账：manifest 行数 == 恢复后行数', async () => {
    const snap = (await backup.list()).at(-1);
    const to = path.join(root, 'restored2');
    await backup.restore(snap.name, to);
    // list() 回来的就是 manifest 本身（name/createdAt/files），别再找 snap.manifest
    for (const [rel, info] of Object.entries(snap.files)) {
      if (info.lines == null) continue;
      const rows = (await readFile(path.join(to, rel), 'utf8')).split('\n').filter(Boolean);
      eq(rows.length, info.lines, `${rel} 行数`);
    }
    const p = await stat(path.join(to, 'brain', 'memory.jsonl'));
    ok(p.size > 0, '恢复出来的文件不能是空的');
  });
} finally {
  await rm(root, { recursive: true, force: true }).catch(() => {});
  const failed = results.filter((r) => !r.ok);
  for (const r of results) console.log(`${r.ok ? '✅' : '❌'} ${r.name}`);
  for (const r of failed) console.log(`\n${r.name}\n${r.error}\n`);
  console.log(`\n${results.length - failed.length}/${results.length} 通过`);
  process.exit(failed.length ? 1 : 0);
}
