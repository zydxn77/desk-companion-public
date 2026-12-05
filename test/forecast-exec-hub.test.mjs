// 预测提议落地真机接线：auto 提议经 ActionManager 执行，force 的 ask 工具走原确认链。
// 用 mock 大脑 + 临时 data，不碰真库。
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createHub } from '../hub/index.js';

const results = [];
async function check(name, fn) {
  try { await fn(); results.push({ ok: true, name }); }
  catch (err) { results.push({ ok: false, name, error: String(err?.stack ?? err) }); }
}
const ok = (c, w) => { if (!c) throw new Error(w); };
const tick = () => new Promise((r) => setTimeout(r, 40));

const dir = await mkdtemp(path.join(tmpdir(), 'fc-exec-hub-'));
const dataDir = path.join(dir, 'data');
const brainDir = path.join(dir, 'brain');
let hub;
try {
  await mkdir(brainDir, { recursive: true });
  await check('中枢启动：forecast_exec 已注册，执行器就绪', async () => {
    hub = await createHub({
      dataDir, adaptersDir: path.resolve('hub/adapters'), port: 0, token: 't',
      skipLock: true, exitOnShutdown: false,
      config: {
        forecast: { enabled: true, autoExecute: true, minConfidence: 0.7, autoMaxPerRun: 1 },
        adapters: { brain: { enabled: true, config: { driver: 'mock', storageDir: brainDir } } },
      },
    });
    ok(hub.forecastExecutor, '应暴露 forecastExecutor');
    const ids = (hub.registry.listTools?.() ?? []).map((x) => x.id);
    ok(ids.includes('forecast_exec'), '能力清单应含 forecast_exec');
  });

  let autoId = '';
  await check('auto 提议：forecast_exec → ActionManager → goal_add 真执行', async () => {
    const r = await hub.forecaster.propose({
      items: [{ source: 'calendar', title: '晨会', detail: '9点晨会', evidence: '日程 summary=晨会 start=2026-11-25T09:00' }],
      toolIdFor: () => 'goal_add',
      argsFor: () => ['晨会', '9点晨会'],
    });
    const p = r.proposals[0];
    ok(p && p.decision.auto === true, `这条应判为可自动：${JSON.stringify(p?.decision)}`);
    autoId = p.id;
    const out = await hub.registry.runTool('forecast_exec', [autoId]);
    ok(out && out.ok === true, `forecast_exec 应成功：${JSON.stringify(out)}`);
    ok(out.state === 'done', `allow 工具应直接到终态：${out.state}`);
    const goals = hub.goals.list({ includeTerminal: true });
    ok(goals.some((g) => String(g.title).includes('晨会')), '目标应真的建出来了');
  });

  await check('终态回流：命中率记 hit，提议不再可重复执行', async () => {
    await tick();
    const v = await hub.forecaster.view();
    const p = v.items.find((x) => x.id === autoId);
    ok(p && p.outcome === 'hit', `应记 hit：${JSON.stringify(p)}`);
    ok(p.state === 'accepted', '状态应为 accepted');
    const again = await hub.registry.runTool('forecast_exec', [autoId]);
    ok(again && again.ok === false, '同一条不能执行两次');
  });

  await check('force 的 ask 工具：走原确认链，needConfirm 后才执行', async () => {
    const r = await hub.forecaster.propose({
      items: [{ source: 'plan', title: '改记忆', detail: '改一条', evidence: '任务 改一条记忆 1/2' }],
      toolIdFor: () => 'memory_correct',
    });
    const p = r.proposals[0];
    ok(p && p.decision.auto === false, 'ask 工具不该判 auto');
    const out = await hub.registry.runTool('forecast_exec', [p.id, '1']);
    ok(out && out.needConfirm === true, `应给出确认请求：${JSON.stringify(out)}`);
    const entry = hub.actions.inflight.get(out.correlationId);
    ok(entry && entry.state === 'confirming' && entry.danger === true, '应挂在原审批链上等确认');
    // 2026-11-25：确认条要能读出「要干什么」，标签用具名工具而不是恒定的「执行工具」
    ok(entry.label === '改记忆', `确认条应显示具名工具，实际「${entry.label}」`);
    // 预测提议的确认条在壳上，用户点它走的是 shell 通道（hub-origin 动作放行）
    const confirmed = hub.actions.confirm(out.correlationId, 'shell');
    ok(confirmed.ok === true, `壳应能确认 hub 发起的预测提议：${JSON.stringify(confirmed)}`);
    await tick();
    const v = await hub.forecaster.view();
    const done = v.items.find((x) => x.id === p.id);
    ok(done && ['hit', 'miss'].includes(done.outcome), `确认后应回流终态：${JSON.stringify(done)}`);
  });

  await check('高风险提议：force 也拒，不建动作', async () => {
    const r = await hub.forecaster.propose({
      items: [{ source: 'plan', kind: 'send_message', title: '外发', detail: '发出去', evidence: '任务 发出去 1/1' }],
      toolIdFor: () => 'send_qq',
    });
    const p = r.proposals[0];
    const out = await hub.registry.runTool('forecast_exec', [p.id, '1']);
    ok(out && out.ok === false && String(out.error).includes('高风险'), `高风险应拒：${JSON.stringify(out)}`);
  });

  // 2026-11-25 复核 B1：能力矩阵对不认识的 id 默认 allow，所以 canAuto 必须先查能力清单
  await check('能力矩阵门：不存在/空 toolId 不会被算成 auto', async () => {
    const r = await hub.forecaster.propose({
      items: [{ source: 'calendar', title: '拼错工具', detail: 'x', evidence: '日程 拼错 start=2026' }],
      toolIdFor: () => 'not_a_tool',
    });
    ok(r.proposals[0].decision.auto === false, `不存在的工具不该 auto：${JSON.stringify(r.proposals[0].decision)}`);
    const r2 = await hub.forecaster.propose({
      items: [{ source: 'calendar', title: '没工具', detail: 'y', evidence: '日程 没工具 start=2026' }],
      toolIdFor: () => '',
    });
    ok(r2.proposals[0].decision.auto === false, `空 toolId 不该 auto：${JSON.stringify(r2.proposals[0].decision)}`);
  });

} finally {
  if (hub) await hub.shutdown(0, 'test').catch(() => {});
  await rm(dir, { recursive: true, force: true });
}

for (const r of results) console.log(r.ok ? '✅' : '❌', r.name, r.ok ? '' : `\n   ${r.error}`);
const failed = results.filter((r) => !r.ok).length;
console.log(`forecast-exec-hub: ${results.length - failed}/${results.length} 通过`);
if (failed) process.exitCode = 1;
