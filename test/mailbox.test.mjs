// 任务信箱（2026-11-21）：桌面灵溪把活写进文件，DSH 下次会话读走
import { createMailbox } from '../hub/core/mailbox/index.js';
import { createHub } from '../hub/index.js';
import { mkdtemp, rm, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

const results = [];
async function check(name, fn) {
  try { await fn(); results.push({ ok: true, name }); }
  catch (err) { results.push({ ok: false, name, error: String(err?.message ?? err) }); }
}
const ok = (c, w) => { if (!c) throw new Error(w ?? '应成立'); };
const eq = (a, b, w) => { if (a !== b) throw new Error(`${w ?? ''} 期望 ${JSON.stringify(b)}，实际 ${JSON.stringify(a)}`); };

const dir = await mkdtemp(path.join(tmpdir(), 'mailbox-'));
try {
  await check('写一条 + 读回来', async () => {
    const box = createMailbox({ dir });
    const r = await box.send({ text: '把 src/a.js 里的 x 改成 2' });
    ok(r.ok && r.id, '应返回 id');
    const list = await box.list();
    eq(list.length, 1);
    eq(list[0].text, '把 src/a.js 里的 x 改成 2');
    eq(list[0].state, 'pending');
    eq(list[0].from, 'desk-lingxi');
  });

  await check('空任务要拒绝', async () => {
    const box = createMailbox({ dir });
    let msg = '';
    try { await box.send({ text: '   ' }); } catch (e) { msg = String(e.message); }
    ok(msg.includes('不能是空'), `应报错，实际「${msg}」`);
  });

  await check('urgent / due 会带上', async () => {
    const box = createMailbox({ dir });
    await box.send({ text: '立刻跑一下测试', urgent: true, due: '2026-11-21' });
    const list = await box.list();
    const it = list.find((x) => x.text.includes('测试'));
    ok(it?.urgent === true, 'urgent 应保留');
    eq(it?.due, '2026-11-21');
  });

  await check('坏文件不影响列出', async () => {
    const box = createMailbox({ dir });
    const fs = await import('node:fs/promises');
    await fs.writeFile(path.join(dir, 'task-bad-00000000.json'), '{ 坏', 'utf8');
    const list = await box.list();
    ok(list.length >= 2, '应跳过坏文件，其它照列');
  });

  await check('中枢起来后有信箱，写进去能读到', async () => {
    const data = path.join(dir, 'hubdata');
    const hub = await createHub({
      dataDir: data, adaptersDir: path.resolve('hub/adapters'),
      port: 0, token: 't', skipLock: true, exitOnShutdown: false,
      config: { adapters: {} },
    });
    try {
      const r = await hub.mailbox.send({ text: '改一下提醒面板的宽度' });
      ok(r.ok, '应写成功');
      const list = await hub.mailbox.list();
      ok(list.some((x) => x.text.includes('提醒面板')), '邮箱里应有一条');
      const files = await readdir(path.join(data, 'mailbox'));
      ok(files.some((f) => f.startsWith('task-')), '应落成 task-*.json');
    } finally {
      await hub.shutdown?.().catch(() => {});
    }
  });
} finally {
  const failed = results.filter((r) => !r.ok);
  for (const r of results) console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${r.name}${r.error ? '  ' + r.error : ''}`);
  console.log(`\n${results.length - failed.length}/${results.length} 通过`);
  await rm(dir, { recursive: true, force: true });
  process.exit(failed.length ? 1 : 0);
}
