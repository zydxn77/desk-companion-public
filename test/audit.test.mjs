// Gate 6 故障注入：取消 / 适配器异常 + 审计里必须有参数摘要与失败原因
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createHub } from '../hub/index.js';

const results = [];
async function check(name, fn) {
  try { await fn(); results.push({ ok: true, name }); }
  catch (err) { results.push({ ok: false, name, error: String(err?.stack ?? err) }); }
}
const ok = (c, w) => { if (!c) throw new Error(w); };

const tmpRoot = await mkdtemp(path.join(tmpdir(), 'audit-'));
let hub = null;
const audit = () => readFile(path.join(tmpRoot, 'data', 'actions.jsonl'), 'utf8').catch(() => '');

try {
  hub = await createHub({
    dataDir: path.join(tmpRoot, 'data'),
    adaptersDir: path.resolve('hub/adapters'),
    port: 0, token: 't', skipLock: true, exitOnShutdown: false,
    config: {
      adapters: {
        exec: {
          enabled: true,
          config: {
            tools: [
              { id: 'boom', label: '必失败', cmd: 'cmd.exe', args: ['/c', 'exit', '3'], argPattern: '^.{0,10}$' },
              { id: 'danger', label: '危险示例', cmd: 'cmd.exe', args: ['/c', 'echo', 'ok'], danger: true, argPattern: '^.{0,10}$' },
            ],
          },
        },
      },
    },
  });

  await check('适配器异常：失败进终态，审计里有 error', async () => {
    const r = await hub.actions.execTool('boom', []);
    ok(r.state === 'failed', `应 failed，实际 ${r.state}`);
    const raw = await audit();
    const lines = raw.split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((x) => x.id === 'exec.run');
    const last = lines.at(-1);
    ok(last.state === 'failed', '终态应为 failed');
    ok(last.error && String(last.error).length > 0, '审计应记失败原因');
    ok(last.params && last.params.includes('boom'), '审计应记参数摘要');
  });

  await check('旧确认二次提交：动作结束后再 confirm 被拒', async () => {
    const asked = await hub.actions.execTool('danger', []);
    ok(asked.needConfirm, '应先进 confirming');
    const first = hub.actions.confirm(asked.correlationId);
    ok(first.ok, '第一次确认应成功');
    await hub.actions.waitTerminal(asked.correlationId, 5000);
    const again = hub.actions.confirm(asked.correlationId);
    ok(again.ok === false, '旧确认不应再生效');
  });

  await check('取消：危险动作在 confirming 时取消 → cancelled', async () => {
    const asked = await hub.actions.execTool('danger', []);
    ok(asked.needConfirm, '应先进 confirming');
    const waited = hub.actions.waitTerminal(asked.correlationId, 3000);
    const c = hub.actions.cancel(asked.correlationId);
    ok(c.ok, `cancel 应成功：${JSON.stringify(c)}`);
    const t = await waited;
    ok(t.state === 'cancelled', `应 cancelled，实际 ${t.state}`);
    const raw = await audit();
    const lines = raw.split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((x) => x.correlationId === asked.correlationId);
    ok(lines.some((l) => l.state === 'cancelled'), '审计里应有 cancelled');
  });

  await check('审计带 decision：允许=allowed，拒绝=denied（6.3）', async () => {
    // 允许的一条
    await hub.actions.execTool('boom', []).catch(() => {});
    // 伪造 origin 的一条（应写 denied）
    await hub.actions.request({ id: 'exec.run', target: 'exec', payload: { tool: 'boom', args: [] }, correlationId: 'evil-decision', origin: 'admin' }).catch(() => {});
    const raw = await audit();
    const lines = raw.split('\n').filter(Boolean).map((l) => JSON.parse(l));
    ok(lines.some((l) => l.decision === 'allowed'), '应有 allowed 记录');
    const denied = lines.filter((l) => l.decision === 'denied');
    ok(denied.length > 0, '应有 denied 记录');
    ok(denied.some((l) => /非法 origin/.test(String(l.error ?? ''))), 'denied 应写原因');
  });

  await check('参数级授权：没声明 argPattern 的工具带参数被拒', async () => {
    // 临时插一个没有参数模式的工具
    const exec = hub.registry.get('exec').instance;
    exec._cfg.tools.push({ id: 'loose', label: '无模式', cmd: 'cmd.exe', args: ['/c', 'echo'] });
    const r = await hub.actions.execTool('loose', ['evil']).catch((e) => ({ state: 'failed', error: String(e.message) }));
    ok(r.state !== 'done', `应被拒，实际 ${r.state}`);
  });
} finally {
  const failed = results.filter((r) => !r.ok);
  for (const r of results) console.log(`${r.ok ? '✅' : '❌'} ${r.name}`);
  for (const r of failed) console.log(`\n${r.name}\n${r.error}\n`);
  console.log(`\n${results.length - failed.length}/${results.length} 通过`);
  try { await hub?.shutdown(0, 'test'); } catch {}
  await rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
  process.exit(failed.length ? 1 : 0);
}
