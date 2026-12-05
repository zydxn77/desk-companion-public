// V2 T4.1 / T4.2 契约测试：记忆分型 + 出处 + 纠错 + 迁移
//
// 守的是四件事：
//   1) 三型分开存、分开取，且带出处（source/evidence/confidence/importance）；
//   2) 能纠错（改正文留旧文）、能撤回（记录留着但不召回）、能过期（validUntil）；
//   3) 老 facts.jsonl 不迁移也能读（双读、按 id 去重）；
//   4) 迁移脚本：备份、幂等、可回滚。
import { mkdtemp, rm, readFile, writeFile, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { execFile } from 'node:child_process';
import path from 'node:path';
import { Memory, normalizeLegacy, SOURCE_WEB, SOURCE_OBSERVATION, SOURCE_MODEL, TYPES } from '../hub/core/memory/index.js';

const results = [];
async function check(name, fn) {
  try { await fn(); results.push({ ok: true, name }); console.log(`✅ ${name}`); }
  catch (err) { results.push({ ok: false, name, error: String(err?.stack ?? err) }); console.log(`❌ ${name}\n   ${err?.message ?? err}`); }
}
const ok = (c, w) => { if (!c) throw new Error(w); };
const eq = (a, b, w) => { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${w ?? ''} 期望 ${JSON.stringify(b)}，实际 ${JSON.stringify(a)}`); };
const run = (args) => new Promise((resolve) => {
  execFile(process.execPath, [path.resolve('tools/migrate-memory.mjs'), ...args], { encoding: 'utf8' }, (err, stdout, stderr) => resolve({ err, stdout, stderr }));
});

const tmp = await mkdtemp(path.join(tmpdir(), 'memory-v2-'));
const dirA = path.join(tmp, 'a');   // 主用例
const dirB = path.join(tmp, 'b');   // 迁移用例

try {
  // —— T4.1 ——
  await check('三型：分开存、分开取，出处字段齐全', async () => {
    const m = new Memory(dirA);
    await m.load();
    await m.addRecord({ type: 'fact', text: '他怕冷', source: 'interaction', confidence: 0.95, importance: 0.8 });
    await m.addRecord({ type: 'event', text: '10-30 一起过了生日', source: 'daily' });
    await m.addRecord({ type: 'preference', text: '不喜欢被叫「姐」', source: 'interaction', confidence: 0.9 });
    eq(m.list().length, 3);
    eq(m.listByType('fact').length, 1);
    eq(m.listByType('event').length, 1);
    eq(m.listByType('preference').length, 1);
    const fact = m.listByType('fact')[0];
    ok(fact.evidence.length >= 1, '要有出处');
    eq(fact.confidence, 0.95);
    eq(fact.importance, 0.8);
    eq(fact.status, 'active');
    ok(fact.createdAt > 0 && fact.lastConfirmedAt > 0, '要有创建与确认时间');
    ok(TYPES.includes(fact.type));
  });

  await check('V1 兼容：add(text, source) 仍能用，daily 自动归 event', async () => {
    const m = new Memory(path.join(tmp, 'compat'));
    await m.load();
    const a = await m.add('他每月 4 日还交通卡', 'interaction');
    eq(a.type, 'fact');
    const b = await m.add('昨天他熬夜写报告', 'daily');
    eq(b.type, 'event');
    // 老的四种来源仍然被认
    const c = await m.add('某篇网页说他会弹琴', SOURCE_WEB);
    eq(c.confidence, 0.5, '二手可信度默认更低');
  });

  await check('纠错：改正文、旧文进 revisions、状态回到 active', async () => {
    const m = new Memory(path.join(tmp, 'correct'));
    await m.load();
    const row = await m.add('他每月 4 日还广发', 'interaction');
    const fixed = await m.correct(row.id, '他每月 4 日还交通卡', { note: '记错卡了' });
    eq(fixed.text, '他每月 4 日还交通卡');
    eq(fixed.revisions.at(-1).action, 'edited');
    eq(fixed.revisions.at(-1).prevText, '他每月 4 日还广发');
    eq(fixed.status, 'active');
  });

  await check('撤回：不再召回、不再出现在默认列表，但记录还在', async () => {
    const m = new Memory(path.join(tmp, 'retract'));
    await m.load();
    const row = await m.add('他喜欢猫', 'interaction');
    await m.retract(row.id, { note: '他说是狗' });
    eq(m.list().length, 0, '默认列表应看不到');
    eq(m.list({ includeInactive: true }).length, 1, '全量里还在');
    eq(m.recall().length, 0, '不召回');
    eq(m.list({ includeInactive: true })[0].status, 'retracted');
  });

  await check('过期：validUntil 之后不召回、不进提示块', async () => {
    const m = new Memory(path.join(tmp, 'expire'));
    await m.load();
    await m.addRecord({ type: 'fact', text: '他这周在准备驾照科目二', source: 'interaction', validUntil: Date.now() + 50 });
    eq(m.recall(Date.now(), 5).length, 1, '还没到期，能召回');
    const later = Date.now() + 60_000;
    eq(m.recall(later, 5).length, 0, '到期后不召回');
    eq(m.promptBlock(later), '', '提示块里也不该有');
  });

  await check('提示块：观察来的推断带「推断，不一定准」，二手带「别当他说过」', async () => {
    const m = new Memory(path.join(tmp, 'prompt'));
    await m.load();
    await m.addRecord({ type: 'fact', text: '他可能在看某个页面', source: SOURCE_OBSERVATION, importance: 1 });
    await m.addRecord({ type: 'fact', text: '某网页说他会弹琴', source: SOURCE_WEB, importance: 1 });
    const block = m.promptBlock(Date.now(), 5);
    ok(block.includes('推断，不一定准'), block);
    ok(block.includes('别当他说过'), block);
  });

  await check('M1：模型自己记的落 model 出处，置信 0.6，提示块标「她自己记的」', async () => {
    const m = new Memory(path.join(tmp, 'model-src'));
    await m.load();
    const row = await m.addRecord({ type: 'fact', text: '他最近可能在减糖', source: SOURCE_MODEL, importance: 1 });
    eq(row.source, 'model', '模型出处不许归一成用户原话');
    eq(row.confidence, 0.6, 'model 出处默认置信 0.6');
    const block = m.promptBlock(Date.now(), 5);
    ok(block.includes('她自己记的，不一定是他说的'), block);
    // 显式置信度仍被尊重
    const hi = await m.addRecord({ type: 'fact', text: '他确认了在减糖', source: SOURCE_MODEL, confidence: 0.95 });
    eq(hi.confidence, 0.95);
    // 不认识的来源仍归一 interaction（兜底语义不变）
    const fallback = await m.addRecord({ type: 'fact', text: '来源不明的', source: 'alien' });
    eq(fallback.source, 'interaction');
    eq(fallback.confidence, 0.9);
    // 重启读回出处不丢
    const m2 = new Memory(path.join(tmp, 'model-src'));
    await m2.load();
    eq(m2.list().find((x) => x.id === row.id)?.source, 'model');
  });

  await check('重启：新形状落 memory.jsonl，读回来字段不丢', async () => {
    const dir = path.join(tmp, 'reload');
    const m = new Memory(dir);
    await m.load();
    const row = await m.addRecord({ type: 'preference', text: '喜欢安静的夜', source: 'interaction', confidence: 0.88 });
    const m2 = new Memory(dir);
    await m2.load();
    const back = m2.list().find((x) => x.id === row.id);
    ok(back, '应能读回');
    eq(back.type, 'preference');
    eq(back.confidence, 0.88);
    ok(back.revisions.length >= 1);
  });

  // —— T4.2 双读 ——
  await check('双读：只有老 facts.jsonl 也能跑（补类型与出处，不写盘）', async () => {
    const { mkdir } = await import('node:fs/promises');
    await mkdir(dirB, { recursive: true });
    const legacyRows = [
      { id: 'old-1', ts: Date.now() - 86_400_000, source: 'interaction', text: '他怕冷' },
      { id: 'old-2', ts: Date.now() - 2 * 86_400_000, source: 'daily', text: '昨天他熬夜了' },
    ];
    await writeFile(path.join(dirB, 'facts.jsonl'), legacyRows.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');
    const m = new Memory(dirB);
    await m.load();
    eq(m.list().length, 2);
    eq(m.list().find((x) => x.id === 'old-1').type, 'fact');
    eq(m.list().find((x) => x.id === 'old-2').type, 'event');
    eq(m.list().find((x) => x.id === 'old-1').evidence[0].kind, 'legacy');
    const files = await readdir(dirB);
    ok(!files.includes('memory.jsonl'), '只读不该顺手写新文件');
  });

  await check('硬删：删了不会再被双读捞回来（墓碑压住 facts.jsonl）', async () => {
    const dir = path.join(tmp, 'forget');
    const { mkdir } = await import('node:fs/promises');
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, 'facts.jsonl'), JSON.stringify({ id: 'leg-1', ts: Date.now(), source: 'interaction', text: '他怕冷' }) + '\n', 'utf8');
    const m = new Memory(dir);
    await m.load();
    eq(m.list().length, 1);
    await m.forget('leg-1');
    eq(m.list().length, 0);
    // 重启：老文件里还有 leg-1，但墓碑应该压住它
    const m2 = new Memory(dir);
    await m2.load();
    eq(m2.list().length, 0, '删掉的老记忆不该复活');
    eq(m2.list({ includeInactive: true }).length, 0, '全量里也不该有（墓碑不算记录）');
  });

  await check('重写不丢记录：撤回/纠错之后再重启，状态保持（>500 截断那个坑）', async () => {
    const dir = path.join(tmp, 'rewrite');
    const m = new Memory(dir);
    await m.load();
    const rows = [];
    for (let i = 0; i < 12; i++) rows.push(await m.addRecord({ type: 'fact', text: `第 ${i} 条`, source: 'interaction' }));
    await m.retract(rows[0].id, { note: '撤掉' });
    await m.correct(rows[1].id, '第 1 条（改过）', { note: '改' });
    // 重写会走 #rewrite；重启后必须还在、状态不倒退
    const m2 = new Memory(dir);
    await m2.load();
    const all = m2.list({ includeInactive: true });
    eq(all.length, 12, '一条都不该丢');
    eq(all.find((x) => x.id === rows[0].id).status, 'retracted', '撤回的别被抬回 active');
    ok(all.find((x) => x.id === rows[1].id).text.includes('改过'), '改过的正文要留着');
  });

  await check('坏时间戳：NaN 不许让 promptBlock 抛错', async () => {
    const dir = path.join(tmp, 'bad-time');
    const { mkdir } = await import('node:fs/promises');
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, 'facts.jsonl'), JSON.stringify({ id: 'bad-1', ts: '不是一个时间', source: 'interaction', text: '时间坏了' }) + '\n', 'utf8');
    const m = new Memory(dir);
    await m.load();
    let block = '';
    try { block = m.promptBlock(); } catch (err) { throw new Error(`promptBlock 不该抛错：${err.message}`); }
    ok(block.includes('时间坏了'), block);
  });

  await check('老行没有 id：id 要稳定，不然删了会复活（复核 #4）', async () => {
    const dir = path.join(tmp, 'no-id');
    const { mkdir } = await import('node:fs/promises');
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, 'facts.jsonl'), JSON.stringify({ ts: 1_700_000_000_000, source: 'interaction', text: '没 id 的老记录' }) + '\n', 'utf8');
    const a = new Memory(dir);
    await a.load();
    const id1 = a.list()[0].id;
    const b = new Memory(dir);
    await b.load();
    eq(b.list()[0].id, id1, '两次读出来的 id 必须一样');
    await b.forget(id1);
    const c = new Memory(dir);
    await c.load();
    eq(c.list().length, 0, '删掉的没 id 老行不该复活');
  });

  await check('不认识的状态值：原样保留，不许被当成 active（复核 #9）', async () => {
    const dir = path.join(tmp, 'weird-status');
    const { mkdir } = await import('node:fs/promises');
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, 'facts.jsonl'), [
      JSON.stringify({ id: 'w1', ts: Date.now(), source: 'interaction', text: '归档的', status: 'archived' }),
      JSON.stringify({ id: 'w2', ts: Date.now(), source: 'interaction', text: '带空格的', status: 'retracted ' }),
    ].join('\n') + '\n', 'utf8');
    const m = new Memory(dir);
    await m.load();
    eq(m.list().length, 0, '两种都不该算 active');
    eq(m.recall().length, 0, '也不该被召回');
  });

  await check('硬删连老文件一起删：抹掉 memory.jsonl 也不会复活（复核 Phase4-1）', async () => {
    const dir = path.join(tmp, 'rollback');
    const { mkdir, rm: rmFile } = await import('node:fs/promises');
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, 'facts.jsonl'), [
      JSON.stringify({ id: 'keep-1', ts: Date.now(), source: 'interaction', text: '要留的' }),
      JSON.stringify({ id: 'gone-1', ts: Date.now(), source: 'interaction', text: '要删的' }),
    ].join('\n') + '\n', 'utf8');
    const m = new Memory(dir);
    await m.load();
    await m.forget('gone-1');
    // 模拟「回滚时把 memory.jsonl 删掉」：墓碑没了，但老文件里也不该再有这条
    await rmFile(path.join(dir, 'memory.jsonl'), { force: true });
    const m2 = new Memory(dir);
    await m2.load();
    eq(m2.list().map((f) => f.text), ['要留的'], '删掉的那条不该复活');
    const legacyRaw = await readFile(path.join(dir, 'facts.jsonl'), 'utf8');
    ok(!legacyRaw.includes('要删的'), '老文件里那行也该被删掉');
  });

  await check('迁移：死锁（pid 已不存在）不算中枢在跑；活锁会拒', async () => {
    const dir = path.join(tmp, 'lockcase');
    const { mkdir } = await import('node:fs/promises');
    const { spawn } = await import('node:child_process');
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, 'facts.jsonl'), JSON.stringify({ id: 'l1', ts: Date.now(), source: 'interaction', text: '迁移对象' }) + '\n', 'utf8');
    // 死锁：pid 写一个几乎不可能存在的号
    await writeFile(path.join(dir, 'hub.lock'), JSON.stringify({ pid: 999999, startedAt: Date.now() }), 'utf8');
    const stale = await run(['--dir', dir]);
    eq(stale.err, null, stale.stderr);
    ok(JSON.parse(stale.stdout).ok === true, '死锁不该挡住迁移');
    // 活锁：起一个真进程，把它的 pid 写进锁
    const child = spawn(process.execPath, ['-e', 'setInterval(()=>{}, 1000)'], { stdio: 'ignore' });
    try {
      await new Promise((r) => setTimeout(r, 300));
      await writeFile(path.join(dir, 'hub.lock'), JSON.stringify({ pid: child.pid, startedAt: Date.now() }), 'utf8');
      // 清掉已迁的新文件，让它还有东西可迁
      const { rm: rmFile } = await import('node:fs/promises');
      await rmFile(path.join(dir, 'memory.jsonl'), { force: true });
      const live = await run(['--dir', dir]);
      eq(live.err?.code, 2, `应退出码 2，实际 ${live.err?.code}`);
      ok(/中枢正在跑/.test(live.stdout), live.stdout);
    } finally {
      try { child.kill(); } catch { /* 已退 */ }
    }
  });

  await check('缺 id 的老行：硬删也要能从老文件里删掉（复核 Phase4-2 #1）', async () => {
    const dir = path.join(tmp, 'rollback-noid');
    const { mkdir, rm: rmFile } = await import('node:fs/promises');
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, 'facts.jsonl'), JSON.stringify({ ts: Date.now(), source: 'interaction', text: '没 id 要删的' }) + '\n', 'utf8');
    const m = new Memory(dir);
    await m.load();
    const derivedId = m.list()[0].id;
    ok(derivedId.startsWith('leg_'), `应是派生 id，实际 ${derivedId}`);
    await m.forget(derivedId);
    // 抹掉 memory.jsonl 模拟回滚：老文件里那行必须已经不在了
    await rmFile(path.join(dir, 'memory.jsonl'), { force: true });
    const legacyRaw = await readFile(path.join(dir, 'facts.jsonl'), 'utf8');
    ok(!legacyRaw.includes('没 id 要删的'), `老文件里不该还有它，实际 ${legacyRaw}`);
    const m2 = new Memory(dir);
    await m2.load();
    eq(m2.list().length, 0, '不该复活');
  });

  await check('迁移：追加式写，不覆盖已有 memory.jsonl（复核 Phase4-2 #2）', async () => {
    const dir = path.join(tmp, 'append');
    const { mkdir } = await import('node:fs/promises');
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, 'facts.jsonl'), JSON.stringify({ id: 'lg-1', ts: Date.now(), source: 'interaction', text: '老文件里的' }) + '\n', 'utf8');
    await writeFile(path.join(dir, 'memory.jsonl'), JSON.stringify({ id: 'mem-1', type: 'fact', text: '已经是新文件里的', source: 'interaction', status: 'active', createdAt: Date.now(), revisions: [] }) + '\n', 'utf8');
    const r = await run(['--dir', dir]);
    eq(r.err, null, r.stderr);
    eq(JSON.parse(r.stdout).added, 1);
    const rows = (await readFile(path.join(dir, 'memory.jsonl'), 'utf8')).split('\n').filter(Boolean).map((l) => JSON.parse(l));
    eq(rows.length, 2, '应追加成两行');
    eq(rows[0].id, 'mem-1', '原有的行必须还在第一行（没被重写覆盖）');
    eq(rows[1].id, 'lg-1');
    const files = await readdir(dir);
    ok(!files.some((f) => f.includes('.tmp')), '不该留下临时文件');
  });

  await check('迁移：备份、搬进新文件、保留 id', async () => {
    const r = await run(['--dir', dirB]);
    eq(r.err, null, r.stderr);
    const out = JSON.parse(r.stdout);
    eq(out.added, 2);
    ok(out.backup && out.backup.startsWith('facts.jsonl.bak-'), '要有备份');
    const files = await readdir(dirB);
    ok(files.includes('memory.jsonl'), '应写出新文件');
    ok(files.includes(out.backup), '备份文件应存在');
    const m = new Memory(dirB);
    await m.load();
    eq(m.list().length, 2, '迁移后不该翻倍');
  });

  await check('迁移幂等：再跑一次不重复、不再新备份', async () => {
    const r = await run(['--dir', dirB]);
    eq(r.err, null, r.stderr);
    const out = JSON.parse(r.stdout);
    eq(out.added, 0, '第二次不该再添加');
    eq(out.existing, 2);
    const m = new Memory(dirB);
    await m.load();
    eq(m.list().length, 2);
    const backups = (await readdir(dirB)).filter((f) => f.startsWith('facts.jsonl.bak-'));
    eq(backups.length, 1, '备份只留一份');
  });

  await check('迁移 --dry：只报数不写盘', async () => {
    const dirC = path.join(tmp, 'c');
    const { mkdir } = await import('node:fs/promises');
    await mkdir(dirC, { recursive: true });
    await writeFile(path.join(dirC, 'facts.jsonl'), JSON.stringify({ id: 'x1', ts: Date.now(), source: 'interaction', text: 'x' }) + '\n', 'utf8');
    const r = await run(['--dir', dirC, '--dry']);
    const out = JSON.parse(r.stdout);
    eq(out.dry, true);
    eq(out.added, 1);
    ok(!(await readdir(dirC)).includes('memory.jsonl'), 'dry 不该写');
  });

  await check('回滚说明：备份能还原成 facts.jsonl', async () => {
    const files = await readdir(dirB);
    const backup = files.find((f) => f.startsWith('facts.jsonl.bak-'));
    const raw = await readFile(path.join(dirB, backup), 'utf8');
    const rows = raw.split('\n').filter(Boolean).map((l) => JSON.parse(l));
    eq(rows.length, 2, '备份应是原始两行');
    ok(rows.every((r) => r.ts && r.source && r.text && !r.type), '备份是旧形状（没有 type）');
  });
} finally {
  const failed = results.filter((r) => !r.ok);
  for (const r of failed) console.log(`\n${r.name}\n${r.error}\n`);
  console.log(`\n${results.length - failed.length}/${results.length} 通过`);
  await rm(tmp, { recursive: true, force: true }).catch(() => {});
  process.exit(failed.length ? 1 : 0);
}
