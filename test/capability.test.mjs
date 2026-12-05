// V2 T2.3 契约测试：执行能力分级 + 确认暂存 + 副作用收口
//
// 验的是治理边界，不是功能：
//   1. 只有声明了 capabilities:['exec'] 的适配器才拿得到执行钥匙；
//   2. 没声明的适配器调 execTool/confirmTool/cancelTool 一律 CAPABILITY_DENIED（不是静默可用）；
//   3. 同一会话再排一个危险动作，旧的确认必须被撤（不留 60 秒的后门）；
//   4. send_qq 这种副作用工具是一条「工具」，走的是同一条执行路（不在别处开后门）。
import path from 'node:path';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { createHub } from '../hub/index.js';
import { PendingConfirms, isConfirmReply } from '../hub/core/action/confirm.js';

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

try {
  await check('PendingConfirms：再排一个会把旧的撤掉（onOverwrite 收到旧条目）', async () => {
    const seen = [];
    const p = new PendingConfirms({ onOverwrite: (old, session) => seen.push([session, old.cid]) });
    p.hold('desktop', { cid: 'c1' });
    p.hold('desktop', { cid: 'c2' });
    eq(seen, [['desktop', 'c1']], '旧的那条要被告知');
    eq(p.peek('desktop').cid, 'c2', '新的应顶上');
    eq(p.size, 1);
  });

  await check('PendingConfirms：take 一次就没了；onOverwrite 抛错不影响新的一条', async () => {
    const p = new PendingConfirms({ onOverwrite: () => { throw new Error('撤销失败'); } });
    p.hold('s', { cid: 'a' });
    p.hold('s', { cid: 'b' });
    eq(p.peek('s').cid, 'b');
    eq(p.take('s').cid, 'b');
    eq(p.peek('s'), null);
  });

  await check('确认谓词：整句才算，否定与犹豫一律不算', async () => {
    for (const y of ['确认', '好的', '可以', '执行吧', '行']) ok(isConfirmReply(y), y);
    for (const n of ['好像不行', '可以吗', '先别', '算了', '确认一下']) ok(!isConfirmReply(n), n);
  });

  const tmpRoot = await mkdtemp(path.join(tmpdir(), 'capability-'));
  let hub = null;
  try {
    hub = await createHub({
      dataDir: path.join(tmpRoot, 'data'),
      adaptersDir: path.resolve('hub/adapters'),
      port: 0, token: 't', skipLock: true, exitOnShutdown: false,
      config: {
        adapters: {
          brain: { enabled: true, config: { driver: 'mock', storageDir: path.join(tmpRoot, 'brain') } },
          qq: { enabled: true, config: { port: 8898, allowUsers: [], allowGroups: [] } },
          exec: { enabled: true, config: { tools: [{ id: 'echo', label: '回声', cmd: 'cmd.exe', args: ['/c', 'echo', 'hi'], allowAnyArgs: true }] } },
        },
      },
    });
    await new Promise((r) => setTimeout(r, 700));

    await check('声明了 capabilities 的 brain：execTool 可用（不报 CAPABILITY_DENIED）', async () => {
      const ctx = hub.registry.get('brain').ctx;
      eq(typeof ctx.execTool, 'function', 'execTool');
      eq(typeof ctx.confirmTool, 'function', 'confirmTool');
      eq(typeof ctx.cancelTool, 'function', 'cancelTool');
      // 用一个不存在的工具试：应报「没有这个工具」，而不是授权错误
      let err = null;
      try { await ctx.execTool('不存在的工具', []); } catch (e) { err = e; }
      ok(err && /没有这个工具/.test(err.message), `应报没有这个工具，实际 ${err?.message}`);
    });

    await check('没声明的 qq：execTool / confirmTool / cancelTool 全部 CAPABILITY_DENIED', async () => {
      const ctx = hub.registry.get('qq').ctx;
      throwsCode(() => ctx.execTool('echo', []), 'CAPABILITY_DENIED', 'execTool');
      throwsCode(() => ctx.confirmTool('c1'), 'CAPABILITY_DENIED', 'confirmTool');
      throwsCode(() => ctx.cancelTool('c1'), 'CAPABILITY_DENIED', 'cancelTool');
    });

    await check('副作用收口：send_qq 是一条工具（同一个白名单、同一条执行路）', async () => {
      const tools = hub.registry.listTools();
      ok(tools.some((t) => t.id === 'send_qq'), `send_qq 应在工具清单里，实际 ${tools.map((t) => t.id).join(',')}`);
      const tool = tools.find((t) => t.id === 'send_qq');
      ok(tool.desc && /\[\[run:send_qq/.test(tool.desc), '给模型的说明里应写清调用写法');
      // 2026-11-14 复核 #8：外发不可撤回，必须是危险动作（要人确认），不能 danger:false
      eq(tool.danger, true, 'send_qq 必须是危险动作');
    });

    await check('收口检查：exec 适配器没有执行钥匙（工具提供者 ≠ 执行者）', async () => {
      const ctx = hub.registry.get('exec')?.ctx;
      if (!ctx) return;   // 这个用例的配置里没开 exec 就跳过
      throwsCode(() => ctx.execTool('echo', []), 'CAPABILITY_DENIED', 'exec 自己也不该能执行');
    });
  } finally {
    try { await hub?.shutdown(0, 'test'); } catch {}
    await rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
  }
} finally {
  const failed = results.filter((r) => !r.ok);
  for (const r of failed) console.log(`\n${r.name}\n${r.error}\n`);
  console.log(`\n${results.length - failed.length}/${results.length} 通过`);
  process.exit(failed.length ? 1 : 0);
}
