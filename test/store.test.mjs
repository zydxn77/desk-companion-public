// B1 统一存储层契约测试：原子写 / 并发追加 / 崩溃恢复 / traceId 透传 / 冻结窗口
import { mkdtemp, mkdir, readdir, readFile, rm, writeFile, appendFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Store } from '../hub/store/index.js';
import { Memory } from '../hub/core/memory/index.js';
import { GoalRepository } from '../hub/core/goal/repository.js';

const results = [];
async function check(name, fn) {
  try { await fn(); results.push({ ok: true, name }); }
  catch (err) { results.push({ ok: false, name, error: String(err?.stack ?? err) }); }
}
const ok = (c, w) => { if (!c) throw new Error(w); };
const eq = (a, b, w) => { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${w ?? ''} 期望 ${JSON.stringify(b)}，实际 ${JSON.stringify(a)}`); };

const dir = await mkdtemp(path.join(tmpdir(), 'store-test-'));
const store = new Store();
const jsonl = (name) => path.join(dir, name);
const readRows = async (f) => (await readFile(f, 'utf8')).split('\n').filter(Boolean).map((l) => JSON.parse(l));

try {
  await check('追加：20 个异步写者写 200 行，一行不丢、每行都能解析', async () => {
    const file = jsonl('concurrent.jsonl');
    const writers = Array.from({ length: 20 }, (_, w) => (async () => {
      for (let i = 0; i < 10; i++) await store.appendJsonl(file, { w, i });
    })());
    await Promise.all(writers);
    const rows = await readRows(file);
    eq(rows.length, 200, '行数');
    // 每个写者自己的顺序不能乱
    for (let w = 0; w < 20; w++) eq(rows.filter((r) => r.w === w).map((r) => r.i), [0, 1, 2, 3, 4, 5, 6, 7, 8, 9], `写者 ${w} 的顺序`);
  });

  await check('原子重写：中途被杀，盘上要么旧的那份要么新的那份（不 torn）', async () => {
    const file = jsonl('atomic.jsonl');
    const A = Array.from({ length: 400 }, (_, i) => ({ v: 'A', i }));
    const B = Array.from({ length: 400 }, (_, i) => ({ v: 'B', i }));
    await store.writeLines(file, A);

    // 子进程反复整份重写；主进程 300ms 后强杀
    const script = path.join(dir, 'writer.mjs');
    await writeFile(script, `
      import { Store } from ${JSON.stringify(new URL('../hub/store/index.js', import.meta.url).href)};
      const s = new Store();
      const f = ${JSON.stringify(file)};
      const A = ${JSON.stringify(A)};
      const B = ${JSON.stringify(B)};
      for (let n = 0; n < 10000; n++) await s.writeLines(f, n % 2 ? A : B);
    `, 'utf8');
    const child = spawn(process.execPath, [script], { stdio: 'ignore' });
    await new Promise((r) => setTimeout(r, 300));
    child.kill('SIGKILL');
    await new Promise((r) => child.on('exit', r));

    const raw = await readFile(file, 'utf8');
    ok(raw.endsWith('\n'), '文件应以换行结尾');
    const rows = raw.split('\n').filter(Boolean).map((l) => JSON.parse(l));
    eq(rows.length, 400, '行数必须是完整的一份');
    ok(rows.every((r) => r.v === rows[0].v), '不许出现 A、B 混在一份里（那就是 torn）');
    // 残留 tmp 是正常的（被杀在 rename 之前），recover 要清掉
    const rep = await store.recover({ files: [file] });
    ok(Array.isArray(rep.tmpRemoved), 'recover 必须回一个 tmpRemoved 数组');
    const left = (await readdir(dir)).filter((n) => n.startsWith('atomic.jsonl.tmp-'));
    eq(left.length, 0, '恢复后不该还留着 tmp');
  });

  await check('崩溃恢复：结尾半行切掉，之后 append 不接在半行后面', async () => {
    const file = jsonl('half.jsonl');
    await writeFile(file, `${JSON.stringify({ id: 'a' })}\n${JSON.stringify({ id: 'b' })}\n{"id":"c","te`, 'utf8');
    const rep = await store.recover({ files: [file] });
    eq(rep.truncated.length, 1, '应修一处');
    const raw1 = await readFile(file, 'utf8');
    eq(raw1, `${JSON.stringify({ id: 'a' })}\n${JSON.stringify({ id: 'b' })}\n`, '只留能解析的两行');
    await store.appendJsonl(file, { id: 'd' });
    const rows = await readRows(file);
    eq(rows.map((r) => r.id), ['a', 'b', 'd'], '新行要独立成行');
  });

  await check('崩溃恢复：结尾是完整 JSON 但缺换行 → 补换行，不丢数据', async () => {
    const file = jsonl('nolf.jsonl');
    await writeFile(file, `${JSON.stringify({ id: 'x' })}`, 'utf8');
    const rep = await store.recover({ files: [file] });
    eq(rep.truncated[0]?.keptTail, true, '完整的尾巴要留');
    await store.appendJsonl(file, { id: 'y' });
    eq((await readRows(file)).map((r) => r.id), ['x', 'y']);
  });

  await check('traceId：给了才写、没给不写、已有的不覆盖（B4 只串联不改格式）', async () => {
    const file = jsonl('trace.jsonl');
    await store.appendJsonl(file, { a: 1 });
    await store.appendJsonl(file, { a: 2 }, { traceId: 't-1' });
    await store.appendJsonl(file, { a: 3, traceId: 'own' }, { traceId: 't-2' });
    const rows = await readRows(file);
    ok(!('traceId' in rows[0]), '没给就不该有这个字段');
    eq(rows[1].traceId, 't-1');
    eq(rows[2].traceId, 'own', '行里已有的 traceId 不被覆盖');
  });

  await check('冻结窗口：备份复制期间的新写入排队，窗口内读到的还是旧状态', async () => {
    const file = jsonl('quiesce.jsonl');
    await store.appendJsonl(file, { n: 0 });
    let insideCount = -1;
    let pending = null;
    await store.withQuiesce(async () => {
      pending = store.appendJsonl(file, { n: 1 });   // 冻结期间的写：排队，别在窗口里 await 它（那会死锁）
      insideCount = (await readRows(file)).length;
    });
    eq(insideCount, 1, '冻结窗口里不该看到新写入');
    await pending;
    eq((await readRows(file)).length, 2, '解冻后写入落地');
  });

  await check('接入：记忆走统一存储（改/删后不留 tmp、内容可重读）', async () => {
    const memDir = path.join(dir, 'mem');
    const mem = new Memory(memDir, { store });
    await mem.load();
    const f = await mem.addRecord({ text: '第一件事', source: 'interaction' });
    await mem.correct(f.id, '改过的一件事');
    await mem.addRecord({ text: '第二件事', source: 'interaction' });
    const again = new Memory(memDir, { store });
    eq(await again.load(), 2, '重读两条');
    const rows = (await readdir(memDir)).filter((n) => n.includes('.tmp-'));
    eq(rows, [], '不该留 tmp');
    // 硬删之后墓碑也要能压住老行
    await again.forget((again.list()[0]).id);
    const third = new Memory(memDir, { store });
    eq(await third.load(), 1, '删掉一条后只剩一条');
  });

  await check('接入：目标走统一存储（追加快照 + 墓碑 + 坏行修复）', async () => {
    const goalDir = path.join(dir, 'goal');
    const repo = new GoalRepository(goalDir, { store });
    await repo.load();
    const g = { id: 'g1', title: '切完 V2', status: 'ACTIVE', progress: 0.2 };
    await repo.save(g);
    await repo.save({ ...g, progress: 0.5 });
    eq(repo.get('g1').progress, 0.5, '同 id 取最后一行');
    await repo.drop('g1');
    const again = new GoalRepository(goalDir, { store });
    eq(await again.load(), 0, '墓碑后不复活');
    // 坏行修复：往文件里塞半行，重载后应被修掉并能继续写
    const f = path.join(goalDir, 'goals.jsonl');
    await appendFile(f, '{"id":"broken"', 'utf8');
    const fixed = new GoalRepository(goalDir, { store });
    await fixed.load();
    const raw = await readFile(f, 'utf8');
    ok(raw.endsWith('\n'), '修完要带换行');
    ok(!raw.includes('{"id":"broken"'), '半行要被切掉');
  });
} finally {
  await rm(dir, { recursive: true, force: true }).catch(() => {});
  const failed = results.filter((r) => !r.ok);
  for (const r of results) console.log(`${r.ok ? '✅' : '❌'} ${r.name}`);
  for (const r of failed) console.log(`\n${r.name}\n${r.error}\n`);
  console.log(`\n${results.length - failed.length}/${results.length} 通过`);
  process.exit(failed.length ? 1 : 0);
}
