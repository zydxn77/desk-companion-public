// Gate 6.15：诊断必须能回答六问（拿一条真实动作验）
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createHub } from '../hub/index.js';
import { buildDiag } from '../hub/diag.js';

const results = [];
async function check(name, fn) {
  try { await fn(); results.push({ ok: true, name }); }
  catch (err) { results.push({ ok: false, name, error: String(err?.stack ?? err) }); }
}
const ok = (c, w) => { if (!c) throw new Error(w); };

const tmp = await mkdtemp(path.join(tmpdir(), 'diag-'));
const dataDir = path.join(tmp, 'data');
let hub = null;
try {
  hub = await createHub({
    dataDir,
    adaptersDir: path.resolve('hub/adapters'),
    port: 0, token: 't', exitOnShutdown: false,
    config: {
      adapters: {
        exec: { enabled: true, config: { tools: [{ id: 'boom', label: '必失败', cmd: 'cmd.exe', args: ['/c', 'exit', '2'], argPattern: '^.{0,10}$' }] } },
      },
    },
  });
  await hub.actions.execTool('boom', []);
  const text = await buildDiag({ registry: hub.registry, bus: hub.bus, log: hub.log, memos: hub.memos, dataDir });

  await check('六问都能答出来', async () => {
    for (const marker of ['1) 谁触发', '2) 执行了什么', '3) 为什么允许/拒绝', '4) 是否真执行', '5) 是否重试/重放', '6) 终态与失败原因']) {
      ok(text.includes(marker), `缺「${marker}」`);
    }
  });

  await check('六问有实际内容（不是占位）', async () => {
    ok(/origin=(shell|brain|hub)/.test(text), '应带 origin');
    ok(/decision=(allowed|denied)/.test(text), '应带 decision');
    ok(/state=(done|failed)/.test(text), '应带 state');
    ok(/params=.*boom/.test(text), '应带参数摘要（含 boom）');
  });
} finally {
  try { await hub?.shutdown(0, 'test'); } catch { /* 已退 */ }
  await rm(tmp, { recursive: true, force: true }).catch(() => {});
  const failed = results.filter((r) => !r.ok);
  for (const r of results) console.log(`${r.ok ? '✅' : '❌'} ${r.name}`);
  for (const r of failed) console.log(`\n${r.name}\n${r.error}\n`);
  console.log(`\n${results.length - failed.length}/${results.length} 通过`);
  process.exit(failed.length ? 1 : 0);
}
