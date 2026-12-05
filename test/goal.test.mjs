// V2 T4.3 契约测试：Goal 域（状态机 / 仓库 / 服务 / 中枢动作）
//
// 守两件事：状态机不许被绕过（模型只能提），以及「目标不往记忆里塞东西」。
import { mkdtemp, rm, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createHub } from '../hub/index.js';
import {
  createGoal, applyTransition, isCheckDue, isOverdue, wasNudgedRecently, STATUS, GoalError,
} from '../hub/core/goal/aggregate.js';
import { GoalRepository } from '../hub/core/goal/repository.js';
import { GoalService } from '../hub/core/goal/service.js';

const results = [];
async function check(name, fn) {
  try { await fn(); results.push({ ok: true, name }); console.log(`✅ ${name}`); }
  catch (err) { results.push({ ok: false, name, error: String(err?.stack ?? err) }); console.log(`❌ ${name}\n   ${err?.message ?? err}`); }
}
const ok = (c, w) => { if (!c) throw new Error(w); };
const eq = (a, b, w) => { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${w ?? ''} 期望 ${JSON.stringify(b)}，实际 ${JSON.stringify(a)}`); };
const throwsCode = (fn, code, w) => {
  try { fn(); } catch (err) { eq(err?.code, code, `${w} 错误码`); return err; }
  throw new Error(`${w ?? ''} 应该抛错但没抛`);
};
const throwsCodeAsync = async (p, code, w) => {
  try { await p; } catch (err) { eq(err?.code, code, `${w} 错误码`); return err; }
  throw new Error(`${w ?? ''} 应该抛错但没抛`);
};

const tmp = await mkdtemp(path.join(tmpdir(), 'goal-'));

try {
  // —— 聚合：状态机 ——
  await check('创建即 PROPOSED，字段齐全；没标题直接拒', async () => {
    const g = createGoal({ title: '准备驾照科目二', priority: 0.7, dueAt: Date.now() + 86400000, by: 'brain' });
    eq(g.status, STATUS.PROPOSED, '模型提的也只能是 PROPOSED');
    eq(g.progress, 0);
    eq(g.priority, 0.7);
    ok(g.createdAt > 0 && g.revisions.length === 1);
    throwsCode(() => createGoal({ title: '  ' }), 'EMPTY_TITLE');
  });

  await check('模型不能确认/完成/放弃（只能提）；用户才行', async () => {
    const g = createGoal({ title: '学车', by: 'brain' });
    for (const by of ['brain', 'model', 'llm']) {
      throwsCode(() => applyTransition(g, 'confirm', { by }), 'MODEL_CANNOT_TRANSITION', `by=${by}`);
    }
    applyTransition(g, 'confirm', { by: 'user' });
    eq(g.status, STATUS.CONFIRMED);
    applyTransition(g, 'activate', { by: 'user' });
    eq(g.status, STATUS.ACTIVE);
    throwsCode(() => applyTransition(g, 'complete', { by: 'brain' }), 'MODEL_CANNOT_TRANSITION');
    applyTransition(g, 'complete', { by: 'user' });
    eq(g.status, STATUS.COMPLETED);
    ok(g.closedAt > 0, '终态要记时间');
  });

  await check('非法转移：PROPOSED 不能直接 complete；终态不能再动', async () => {
    const g = createGoal({ title: 'x', by: 'user' });
    throwsCode(() => applyTransition(g, 'complete', { by: 'user' }), 'BAD_TRANSITION');
    throwsCode(() => applyTransition(g, 'activate', { by: 'user' }), 'BAD_TRANSITION', '未确认不能激活');
    applyTransition(g, 'abandon', { by: 'user' });
    throwsCode(() => applyTransition(g, 'confirm', { by: 'user' }), 'TERMINAL');
  });

  await check('暂停 / 恢复', async () => {
    const g = createGoal({ title: '练车', by: 'user' });
    applyTransition(g, 'confirm', { by: 'user' });
    applyTransition(g, 'activate', { by: 'user' });
    applyTransition(g, 'pause', { by: 'user' });
    eq(g.status, STATUS.PAUSED);
    applyTransition(g, 'resume', { by: 'user' });
    eq(g.status, STATUS.ACTIVE);
  });

  await check('进度：模型可以提（只动 progress，不动状态）', async () => {
    const g = createGoal({ title: '练车', by: 'user' });
    applyTransition(g, 'confirm', { by: 'user' });
    applyTransition(g, 'activate', { by: 'user' });
    applyTransition(g, 'progress', { by: 'brain', progress: 1.7, note: '练了两次' });
    eq(g.progress, 1, '超过 1 要夹到 1');
    eq(g.status, STATUS.ACTIVE, '状态不许被进度改掉');
    ok(g.revisions.at(-1).action === 'progress');
  });

  await check('到期 / 该查看：只对确认过的目标算', async () => {
    const now = 1_000_000;
    const proposed = createGoal({ title: 'p', checkAt: now - 10, dueAt: now - 10, by: 'user' });
    eq(isCheckDue(proposed, now), false, 'PROPOSED 不去打扰');
    eq(isOverdue(proposed, now), false, '同上');
    const active = createGoal({ title: 'a', checkAt: now - 10, dueAt: now - 10, by: 'user' });
    applyTransition(active, 'confirm', { by: 'user' });
    applyTransition(active, 'activate', { by: 'user' });
    eq(isCheckDue(active, now), true);
    eq(isOverdue(active, now), true);
    applyTransition(active, 'expire', { by: 'hub' });
    eq(active.status, STATUS.EXPIRED);
    eq(isCheckDue(active, now), false, '终态不算');
  });

  await check('非法 op：原型链上的名字也要拒（toString/constructor/__proto__）', async () => {
    for (const op of ['toString', 'constructor', 'valueOf', '__proto__', 'hasOwnProperty']) {
      const g = createGoal({ title: 'x', by: 'user' });
      throwsCode(() => applyTransition(g, op, { by: 'user' }), 'BAD_TRANSITION', op);
      eq(g.status, STATUS.PROPOSED, `${op} 不许改状态`);
    }
    // 服务层同样
    const dir = path.join(tmp, 'proto-op');
    const svc = new GoalService({ repo: new GoalRepository(dir) });
    await svc.load();
    const g = await svc.create({ title: 'y', by: 'user' });
    await throwsCodeAsync(svc.apply(g.id, 'constructor', { by: 'user' }), 'BAD_TRANSITION');
    eq(svc.get(g.id).status, STATUS.PROPOSED);
  });

  await check('checked：记 nudgedAt，过期目标不再被反复选中（复核 Phase4-全量 #1）', async () => {
    const g = createGoal({ title: 'c', checkAt: 1000, dueAt: 500, by: 'user' });
    applyTransition(g, 'confirm', { by: 'user' });
    applyTransition(g, 'activate', { by: 'user' });
    applyTransition(g, 'checked', { by: 'hub', nextCheckAt: 5000, now: 2000 });
    eq(g.checkAt, 5000);
    eq(g.nudgedAt, 2000);
    eq(isOverdue(g, 3000), true, '过期条件本身不变（dueAt 不可变）');
    eq(wasNudgedRecently(g, 3000, 10000), true, '刚提过 → 主动行为应跳过它');
    eq(wasNudgedRecently(g, 30000, 10000), false, '过了冷却期还会再提');
  });

  await check('checked：把 checkAt 推到下次，不改状态；模型不许做', async () => {
    const g = createGoal({ title: 'c', checkAt: 1000, by: 'user' });
    applyTransition(g, 'confirm', { by: 'user' });
    applyTransition(g, 'activate', { by: 'user' });
    applyTransition(g, 'checked', { by: 'hub', nextCheckAt: 5000 });
    eq(g.checkAt, 5000);
    eq(g.status, STATUS.ACTIVE, '状态不许变');
    eq(g.revisions.at(-1).action, 'checked');
    throwsCode(() => applyTransition(g, 'checked', { by: 'brain', nextCheckAt: 9000 }), 'MODEL_CANNOT_TRANSITION');
  });

  await check('坏状态：不认识的值抛 BAD_STATUS，不许含糊成「已是终态」', async () => {
    const g = createGoal({ title: 'bad', by: 'user' });
    g.status = 'archived';
    throwsCode(() => applyTransition(g, 'confirm', { by: 'user' }), 'BAD_STATUS');
    const g2 = createGoal({ title: 'bad2', by: 'user' });
    g2.status = undefined;
    throwsCode(() => applyTransition(g2, 'abandon', { by: 'user' }), 'BAD_STATUS');
  });

  await check('来源必须写：缺省/乱写一律拒，不许 fallback 成用户（复核 #1/#6）', async () => {
    for (const by of [undefined, '', 'admin', 'root', '用户']) {
      let err = null;
      try { createGoal({ title: 'x', by }); } catch (e) { err = e; }
      eq(err?.code, 'BAD_SOURCE', `by=${JSON.stringify(by)} 应拒`);
    }
    const g = createGoal({ title: 'x', by: ' USER ' });
    eq(g.revisions[0].by, 'user', '大小写/空白归一化后认');
    for (const by of ['model', 'brain', 'llm']) {
      const m = createGoal({ title: 'y', by });
      throwsCode(() => applyTransition(m, 'confirm', { by }), 'MODEL_CANNOT_TRANSITION', by);
    }
  });

  await check('终态：连进度都不许再改（复核 #7）', async () => {
    const g = createGoal({ title: 'z', by: 'user' });
    applyTransition(g, 'abandon', { by: 'user' });
    throwsCode(() => applyTransition(g, 'progress', { by: 'brain', progress: 0.9 }), 'TERMINAL');
  });

  await check('source 落盘前截断（复核 #8）', async () => {
    const g = createGoal({ title: 's', source: 'x'.repeat(200), by: 'user' });
    ok(g.source.length <= 40, `来源应截断，实际 ${g.source.length}`);
  });

  await check('坏时间：dueAt/checkAt 给乱值不落 NaN（复核 #9）', async () => {
    const g = createGoal({ title: 't', dueAt: '不是一个时间', checkAt: {}, by: 'user' });
    eq(g.dueAt, null);
    eq(g.checkAt, null);
  });

  // —— 仓库加固（复核 #2/#4/#5）——
  await check('drop：只追加墓碑，不抹别的目标的历史', async () => {
    const dir = path.join(tmp, 'drop');
    const svc = new GoalService({ repo: new GoalRepository(dir) });
    await svc.load();
    const a = await svc.create({ title: 'A', by: 'user' });
    const b = await svc.create({ title: 'B', by: 'user' });
    await svc.apply(a.id, 'confirm', { by: 'user' });
    await svc.apply(b.id, 'confirm', { by: 'user' });
    const before = (await readFile(path.join(dir, 'goals.jsonl'), 'utf8')).trim().split('\n').length;
    eq(await svc.drop(a.id), true);
    const afterLines = (await readFile(path.join(dir, 'goals.jsonl'), 'utf8')).trim().split('\n');
    eq(afterLines.length, before + 1, '只多一行墓碑，历史不许被重写');
    eq(svc.get(a.id), null, '删掉就查不到');
    ok(svc.get(b.id), '别的目标还在');
    const svc2 = new GoalService({ repo: new GoalRepository(dir) });
    await svc2.load();
    eq(svc2.get(a.id), null);
    eq(svc2.get(b.id).status, STATUS.CONFIRMED);
    ok(svc2.get(b.id).revisions.length >= 2, 'B 的历史没被 drop 抹掉');
  });

  await check('半行修复：坏行丢掉、文件补好结尾，下一次写不会粘上去（复核 #4）', async () => {
    const dir = path.join(tmp, 'half');
    const { mkdir } = await import('node:fs/promises');
    await mkdir(dir, { recursive: true });
    const good = JSON.stringify(createGoal({ title: '好的一行', by: 'user' }));
    await writeFile(path.join(dir, 'goals.jsonl'), `${good}\n{"id":"broken","tit`, 'utf8');
    const repo = new GoalRepository(dir);
    eq(await repo.load(), 1, '只认能解析的那行');
    const raw = await readFile(path.join(dir, 'goals.jsonl'), 'utf8');
    ok(raw.endsWith('\n'), '修复后要补结尾换行');
    ok(!raw.includes('"broken"'), '坏行应被清掉');
    await repo.save(createGoal({ title: '新的', by: 'user' }));
    const repo2 = new GoalRepository(dir);
    eq(await repo2.load(), 2, '修复后新写的不该被半行吃掉');
  });

  await check('读失败：不许静默当成空库（复核 #5）', async () => {
    const dir = path.join(tmp, 'readfail');
    const { mkdir } = await import('node:fs/promises');
    await mkdir(path.join(dir, 'goals.jsonl'), { recursive: true });
    const repo = new GoalRepository(dir);
    let err = null;
    try { await repo.load(); } catch (e) { err = e; }
    eq(err?.code, 'GOAL_READ_FAILED', `应抛读失败，实际 ${err?.code ?? err}`);
  });

  await check('并发：同一目标 confirm 与 progress 同时来，状态不许倒退（复核 #3）', async () => {
    const dir = path.join(tmp, 'race');
    const svc = new GoalService({ repo: new GoalRepository(dir) });
    await svc.load();
    const g = await svc.create({ title: '并发', by: 'user' });
    await Promise.all([
      svc.apply(g.id, 'confirm', { by: 'user' }),
      svc.apply(g.id, 'progress', { by: 'brain', progress: 0.4 }),
    ]);
    const svc2 = new GoalService({ repo: new GoalRepository(dir) });
    await svc2.load();
    const back = svc2.get(g.id);
    eq(back.status, STATUS.CONFIRMED, '末行不许回退成 PROPOSED');
    eq(back.progress, 0.4, '进度也要留住');
  });

  // —— 仓库 + 服务 ——
  await check('仓库：追加式落盘，重载后状态与历史都在', async () => {
    const dir = path.join(tmp, 'repo');
    const repo = new GoalRepository(dir);
    const svc = new GoalService({ repo });
    await svc.load();
    const g = await svc.create({ title: '找一份新工作', by: 'user' });
    await svc.apply(g.id, 'confirm', { by: 'user' });
    await svc.apply(g.id, 'activate', { by: 'user' });
    await svc.apply(g.id, 'progress', { by: 'brain', progress: 0.3, note: '投了两份' });
    const raw = await readFile(path.join(dir, 'goals.jsonl'), 'utf8');
    eq(raw.trim().split('\n').length, 4, '四次写 = 四行快照');
    // 重载
    const repo2 = new GoalRepository(dir);
    const svc2 = new GoalService({ repo: repo2 });
    eq(await svc2.load(), 1);
    const back = svc2.get(g.id);
    eq(back.status, STATUS.ACTIVE);
    eq(back.progress, 0.3);
    ok(back.revisions.length >= 4, `历史要留着，实际 ${back.revisions.length}`);
  });

  await check('服务：列表过滤、active() 不含 PROPOSED、stats', async () => {
    const dir = path.join(tmp, 'list');
    const svc = new GoalService({ repo: new GoalRepository(dir) });
    await svc.load();
    const a = await svc.create({ title: 'A', by: 'user' });
    const b = await svc.create({ title: 'B', by: 'user' });
    await svc.apply(b.id, 'confirm', { by: 'user' });
    await svc.apply(b.id, 'activate', { by: 'user' });
    eq(svc.list().length, 2);
    eq(svc.list({ includeTerminal: false }).length, 2);
    eq(svc.active().map((g) => g.title), ['B'], 'PROPOSED 不该被当成进行中');
    await svc.apply(a.id, 'abandon', { by: 'user' });
    eq(svc.list({ includeTerminal: false }).length, 1, '终态被过滤掉');
    const s = svc.stats();
    eq(s.total, 2);
    eq(s.by[STATUS.ABANDONED], 1);
  });

  // —— 中枢动作 ——
  const dataDir = path.join(tmp, 'data');
  let hub = null;
  try {
    hub = await createHub({
      dataDir,
      adaptersDir: path.resolve('hub/adapters'),
      port: 0, token: 't', skipLock: true, exitOnShutdown: false,
      config: { adapters: { brain: { enabled: true, config: { driver: 'mock', storageDir: path.join(tmp, 'brain') } } } },
    });
    await new Promise((r) => setTimeout(r, 700));

    const act = (id, payload, cid) => hub.actions.request({ id, target: 'hub', payload, correlationId: cid, origin: 'shell' });

    await check('中枢动作：创建 → 确认 → 激活 → 进度 → 完成', async () => {
      const created = await act('hub/goalCreate', { title: '把 V2 Phase 4 做完', priority: 0.8 }, 'g1');
      eq(created.state, 'done', created.error);
      const gid = created.result.id;
      eq(created.result.status, STATUS.PROPOSED);

      const confirmed = await act('hub/goalUpdate', { id: gid, op: 'confirm' }, 'g2');
      eq(confirmed.result.status, STATUS.CONFIRMED);
      const activated = await act('hub/goalUpdate', { id: gid, op: 'activate' }, 'g3');
      eq(activated.result.status, STATUS.ACTIVE);
      const prog = await act('hub/goalUpdate', { id: gid, op: 'progress', progress: 0.5, note: '切了两刀' }, 'g4');
      eq(prog.result.progress, 0.5);
      const done = await act('hub/goalUpdate', { id: gid, op: 'complete' }, 'g5');
      eq(done.result.status, STATUS.COMPLETED);

      const listed = await act('hub/goalList', {}, 'g6');
      ok(listed.result.some((g) => g.id === gid), '列表里要能看到它');
    });

    await check('中枢动作：模型来源想确认 → 失败（MODEL_CANNOT_TRANSITION）', async () => {
      const created = await act('hub/goalCreate', { title: '模型提的目标' }, 'm1');
      const gid = created.result.id;
      const bad = await act('hub/goalUpdate', { id: gid, op: 'confirm', by: 'brain' }, 'm2');
      eq(bad.state, 'failed', '模型确认必须失败');
      ok(/模型不能确认/.test(String(bad.error ?? '')), bad.error);
      const still = await act('hub/goalList', {}, 'm3');
      eq(still.result.find((g) => g.id === gid).status, STATUS.PROPOSED, '状态不许变');
    });

    await check('来源绑定请求源：origin=brain 时，payload 不写 by 也按模型处理（复核备查项）', async () => {
      const created = await hub.actions.request({ id: 'hub/goalCreate', target: 'hub', payload: { title: '模型想提的' }, correlationId: 'o1', origin: 'brain' });
      eq(created.state, 'done');
      eq(created.result.status, STATUS.PROPOSED);
      eq(created.result.revisions[0].by, 'brain', '来源要记成模型');
      // 让 payload 冒充 user 也不行：origin=brain 优先
      const bad = await hub.actions.request({ id: 'hub/goalUpdate', target: 'hub', payload: { id: created.result.id, op: 'confirm', by: 'user' }, correlationId: 'o2', origin: 'brain' });
      eq(bad.state, 'failed');
      ok(/模型不能确认/.test(String(bad.error ?? '')), bad.error);
    });

    await check('目标不往记忆里塞东西（记忆条数不变）', async () => {
      const before = hub.registry.get('brain').instance._mem.count();
      await act('hub/goalCreate', { title: '这条不该进记忆' }, 'n1');
      const after = hub.registry.get('brain').instance._mem.count();
      eq(after, before, '目标域与记忆域是分开的');
    });
  } finally {
    try { await hub?.shutdown(0, 'test'); } catch { }
  }

  // —— 读失败降级：不许装作空库 ——
  {
    const badDir = path.join(tmp, 'readfail-hub');
    const { mkdir } = await import('node:fs/promises');
    await mkdir(path.join(badDir, 'goals.jsonl'), { recursive: true });   // 目标文件成了目录
    let hub2 = null;
    try {
      hub2 = await createHub({
        dataDir: badDir,
        adaptersDir: path.resolve('hub/adapters'),
        port: 0, token: 't', skipLock: true, exitOnShutdown: false,
        config: { adapters: { brain: { enabled: true, config: { driver: 'mock', storageDir: path.join(tmp, 'brain2') } } } },
      });
      await new Promise((r) => setTimeout(r, 600));
      await check('目标库读失败：中枢照常起，但目标动作明确报错（不假装空库）', async () => {
        const r = await hub2.actions.request({ id: 'hub/goalList', target: 'hub', payload: {}, correlationId: 'u1', origin: 'shell' });
        eq(r.state, 'failed', '应失败');
        ok(/目标库读失败/.test(String(r.error ?? '')), `要说明原因，实际 ${r.error}`);
        const c = await hub2.actions.request({ id: 'hub/goalCreate', target: 'hub', payload: { title: 'x' }, correlationId: 'u2', origin: 'shell' });
        eq(c.state, 'failed');
        ok(/目标库读失败/.test(String(c.error ?? '')), c.error);
      });
    } finally {
      try { await hub2?.shutdown(0, 'test'); } catch { }
    }
  }
} finally {
  const failed = results.filter((r) => !r.ok);
  for (const r of failed) console.log(`\n${r.name}\n${r.error}\n`);
  console.log(`\n${results.length - failed.length}/${results.length} 通过`);
  await rm(tmp, { recursive: true, force: true }).catch(() => {});
  process.exit(failed.length ? 1 : 0);
}
