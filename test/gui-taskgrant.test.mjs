// X11：任务授权 —— 一件事开、做完关；动作有上限；关掉后权限不残留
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
const eq = (a, b, w) => { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${w ?? ''} 期望 ${JSON.stringify(b)}，实际 ${JSON.stringify(a)}`); };

const tmp = await mkdtemp(path.join(tmpdir(), 'gui-task-'));
try {
  const hub = await createHub({
    dataDir: path.join(tmp, 'data'),
    adaptersDir: path.resolve('hub/adapters'),
    port: 0, token: 't', skipLock: true, exitOnShutdown: false,
    config: { adapters: {} },
  });
  try {
    await check('开：六个桌面/看屏能力各一条授权，任务有上限', async () => {
      const g = hub.guiSession;
      ok(!g.active(), '一开始不该有任务授权');
      const cur = await g.open({ note: '帮我在记事本里写一行' });
      ok(cur.grants.length === 6, `应有 6 条授权，实际 ${cur.grants.length}`);
      ok(g.active(), '开完应处于激活');
      ok(cur.note.includes('记事本'), 'note 应记住这句话');
      let last;
      for (let i = 0; i < 12; i++) last = g.tick();
      ok(last.ok, '12 次以内应允许');
      const over = g.tick();
      ok(!over.ok, '第 13 次应被挡');
    });

    await check('关：撤销干净，权限库里不残留', async () => {
      const g = hub.guiSession;
      await g.close();
      ok(!g.active(), '关完不激活');
      const file = path.join(tmp, 'data', 'permissions.json');
      const rows = JSON.parse(await readFile(file, 'utf8').catch(() => '[]'));
      const gui = rows.filter((r) => String(r.capability).startsWith('desktop.'));
      eq(gui.length, 0, '桌面授权应全部撤销');
    });

    await check('再开：不会叠加两份', async () => {
      const g = hub.guiSession;
      const a = await g.open({ note: '第一件' });
      const b = await g.open({ note: '第二件' });
      ok(a === b, '已激活时再开应返回同一份');
      await g.close();
    });
  } finally {
    await hub.shutdown(0, 't').catch(() => {});
  }
} finally {
  await rm(tmp, { recursive: true, force: true }).catch(() => {});
  const failed = results.filter((r) => !r.ok);
  for (const r of results) console.log(`${r.ok ? '✅' : '❌'} ${r.name}`);
  for (const r of failed) console.log(`\n${r.name}\n${r.error}\n`);
  console.log(`\n${results.length - failed.length}/${results.length} 通过`);
  process.exit(failed.length ? 1 : 0);
}
