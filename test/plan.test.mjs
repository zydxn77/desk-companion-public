// 多步任务进度表测试（2026-11-24）
// 验三件事：状态机正确、断点能续（重启后）、完成/放弃都留痕不物理抹除。
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createPlanStore, STATUSES } from '../hub/core/plan/index.js';
import http from 'node:http';
import { createHub } from '../hub/index.js';

const results = [];
async function check(name, fn) {
  try { await fn(); results.push({ ok: true, name }); console.log(`✅ ${name}`); }
  catch (err) { results.push({ ok: false, name, error: String(err?.stack ?? err) }); console.log(`❌ ${name}\n   ${err?.message ?? err}`); }
}
const ok = (c, w) => { if (!c) throw new Error(w); };
const eq = (a, b, w) => { if (a !== b) throw new Error(`${w ?? ''} 期望 ${b}，实际 ${a}`); };

const tmp = await mkdtemp(path.join(tmpdir(), 'plan-test-'));
const file = path.join(tmp, 'plans.json');
let disk = null;
const readJson = async () => disk;
const writeJson = async (obj) => { disk = structuredClone(obj); };
const mk = () => createPlanStore({ readJson, writeJson });

try {
  await check('create：建表、步骤编号从 1 开始、带 title/session', async () => {
    const p = await mk().create({ title: '整理这周笔记', steps: ['列目录', '读三篇', '写摘要'], session: 'desktop' });
    eq(p.title, '整理这周笔记');
    eq(p.steps.length, 3);
    eq(p.steps[0].i, 1);
    eq(p.steps[0].status, 'todo');
    ok(p.id.startsWith('plan_'), 'id 前缀应是 plan_');
  });

  await check('next：返回第一个未完成步骤，带进度', async () => {
    const s = await mk();
    const n = await s.next();
    eq(n.step.i, 1);
    eq(n.total, 3);
    eq(n.done, 0);
    eq(n.finished, false);
  });

  await check('step：状态机四种都认，非法状态被拒', async () => {
    const s = await mk();
    for (const st of STATUSES) {
      const p = await s.step({ i: 1, status: st, note: `t-${st}` });
      eq(p.steps[0].status, st);
    }
    let bad = null;
    try { await s.step({ i: 1, status: 'nonsense' }); } catch (e) { bad = e; }
    ok(bad?.code === 'BAD_STATUS', '非法状态应报 BAD_STATUS');
  });

  await check('step：越界步骤被拒（i 从 1 开始）', async () => {
    let bad = null;
    try { await mk().step({ i: 99, status: 'done' }); } catch (e) { bad = e; }
    ok(bad?.code === 'BAD_STEP', '应报 BAD_STEP');
  });

  await check('断点恢复：模拟重启（新实例重新 load）后 next 还停在同一步', async () => {
    const s1 = await mk();
    await s1.step({ i: 1, status: 'done' });
    await s1.step({ i: 2, status: 'doing', note: '读到一半崩了' });
    // 新实例 = 崩溃后重启；磁盘上的 JSON 是唯一真相
    const s2 = await mk();
    const n = await s2.next();
    eq(n.step.i, 2, '应从第 2 步接');
    eq(n.step.status, 'doing', '状态要保住');
    eq(n.step.note, '读到一半崩了', '备注要保住');
    eq(n.done, 1);
  });

  await check('session 隔离：别的会话看不到这张表', async () => {
    const s = await mk();
    ok(await s.active('desktop'), 'desktop 应看得到');
    ok(!(await s.active('qq:private:123')), 'qq 不该看到 desktop 的表');
  });

  await check('create 新表会归档旧表，不覆盖', async () => {
    const s = await mk();
    const before = await s.list();
    eq(before.history.length, 0);
    await s.create({ title: '第二件事', steps: ['a', 'b'] });
    const after = await s.list();
    eq(after.active.title, '第二件事');
    eq(after.history.length, 1);
    eq(after.history[0].archivedReason, 'replaced');
    eq(after.history[0].title, '整理这周笔记');
  });

  await check('finish：归档留痕、活动表清空、再次 finish 报错', async () => {
    const s = await mk();
    const r = await s.finish({ note: '都做完了' });
    ok(r.ok);
    ok(!(await s.active()), '活动表应清空');
    const l = await s.list();
    ok(l.history.some((p) => p.archivedReason === 'finished' && p.note === '都做完了'), '归档要留 note');
    let bad = null;
    try { await s.finish(); } catch (e) { bad = e; }
    ok(bad?.code === 'NO_PLAN', '没有活动表时应报 NO_PLAN');
  });

  await check('abort：归档标 aborted', async () => {
    const s = await mk();
    await s.create({ title: '放弃的事', steps: ['x'] });
    const r = await s.abort({ note: '不做了' });
    ok(r.ok && r.aborted);
    const l = await s.list();
    ok(l.history.some((p) => p.archivedReason === 'aborted' && p.note === '不做了'));
  });

  await check('磁盘数据形状：单 JSON 文件，含 active + history', async () => {
    ok(disk && typeof disk === 'object', '落盘应是对象');
    ok('active' in disk && 'history' in disk, '应含 active / history');
  });

  await check('端到端：原生 tool_calls 建表 → 回灌 → plan_next 报进度', async () => {
    let phase = 0;
    const stub = http.createServer(async (req, res) => {
      let body = '';
      for await (const c of req) body += c;
      const parsed = JSON.parse(body || '{}');
      const hasTool = (id) => (parsed.messages ?? []).some((m) => m.role === 'tool' && m.tool_call_id === id);
      let message;
      if (phase === 0) {
        message = { role: 'assistant', content: null, tool_calls: [
          { id: 'call_new', type: 'function', function: { name: 'plan_new', arguments: JSON.stringify({ title: '端到端任务', steps: ['第一步', '第二步'] }) } },
        ] };
        phase = 1;
      } else if (phase === 1 && hasTool('call_new')) {
        message = { role: 'assistant', content: null, tool_calls: [
          { id: 'call_next', type: 'function', function: { name: 'plan_next', arguments: '{}' } },
        ] };
        phase = 2;
      } else {
        message = { role: 'assistant', content: '规划完了' };
        phase = 3;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message }] }));
    });
    await new Promise((r) => stub.listen(0, '127.0.0.1', r));
    let hub = null;
    try {
      hub = await createHub({
        dataDir: path.join(tmp, 'e2e-data'), adaptersDir: path.resolve('hub/adapters'),
        port: 0, token: 't', skipLock: true, exitOnShutdown: false,
        config: { adapters: {
          brain: { enabled: true, config: { driver: 'openai-compat', baseUrl: `http://127.0.0.1:${stub.address().port}`, model: 'x', storageDir: path.join(tmp, 'e2e-brain'), toolsEnabled: true } },
          exec: { enabled: true, config: { tools: [] } },
        } },
      });
      await new Promise((r) => setTimeout(r, 500));
      await hub.registry.askBrain('帮我规划一下', { channel: 'desktop', session: 'desktop' });
      const active = await hub.plans.active('desktop');
      ok(active?.title === '端到端任务', '应建出活动表');
      eq(active.steps.length, 2);
    } finally {
      await hub?.shutdown(0, 'test');
      await new Promise((r) => stub.close(r));
    }
  });
} finally {
  await rm(tmp, { recursive: true, force: true });
}

const pass = results.filter((r) => r.ok).length;
console.log(`\n${pass}/${results.length} 通过`);
if (pass !== results.length) process.exitCode = 1;
