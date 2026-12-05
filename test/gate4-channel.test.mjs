// Gate 4.3：渠道隔离（桌面 / QQ 的会话历史不串）
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createHub } from '../hub/index.js';

const results = [];
async function check(name, fn) {
  try { await fn(); results.push({ ok: true, name }); }
  catch (err) { results.push({ ok: false, name, error: String(err?.stack ?? err) }); }
}
const ok = (c, w) => { if (!c) throw new Error(w); };

const tmp = await mkdtemp(path.join(tmpdir(), 'channel-'));
let hub = null;
try {
  hub = await createHub({
    dataDir: path.join(tmp, 'data'),
    adaptersDir: path.resolve('hub/adapters'),
    port: 0, token: 't', skipLock: true, exitOnShutdown: false,
    config: {
      adapters: {
        brain: { enabled: true, config: { driver: 'mock', storageDir: path.join(tmp, 'brain') } },
      },
    },
  });
  await new Promise((r) => setTimeout(r, 400));
  const brain = hub.registry.get('brain').instance;

  await hub.registry.askBrain('桌面端说的话', { channel: 'desktop', session: 'desktop' });
  await hub.registry.askBrain('QQ 里说的话', { channel: 'qq', session: 'qq-12345678901' });
  await hub.registry.askBrain('桌面端第二句', { channel: 'desktop', session: 'desktop' });

  await check('两个渠道各有一份会话', async () => {
    const sessions = brain._sessions;
    ok(sessions.has('desktop'), '应有 desktop 会话');
    ok(sessions.has('qq-12345678901'), '应有 qq 会话');
    ok(sessions.size >= 2, `至少两份，实际 ${sessions.size}`);
  });

  await check('历史不串：桌面里没有 QQ 的话，反之亦然', async () => {
    const d = JSON.stringify(brain._sessions.get('desktop'));
    const q = JSON.stringify(brain._sessions.get('qq-12345678901'));
    ok(d.includes('桌面端'), '桌面会话应有桌面内容');
    ok(!d.includes('QQ 里说的话'), '桌面会话不该混入 QQ 内容');
    ok(q.includes('QQ 里说的话'), 'QQ 会话应有 QQ 内容');
    ok(!q.includes('桌面端'), 'QQ 会话不该混入桌面内容');
  });

  await check('同一渠道第二句沿用同一份历史', async () => {
    const d = JSON.stringify(brain._sessions.get('desktop'));
    ok(d.includes('桌面端第二句'), '第二句应在桌面会话里');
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
