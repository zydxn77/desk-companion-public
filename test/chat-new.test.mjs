// X12：换一页 —— 清内存不够，旧 chat.jsonl 必须一起存档，否则重载又回来带她
import { mkdtemp, rm, readFile, writeFile, readdir } from 'node:fs/promises';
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

const tmp = await mkdtemp(path.join(tmpdir(), 'chat-new-'));
try {
  const dir = path.join(tmp, 'brain');
  const hub = await createHub({
    dataDir: path.join(tmp, 'data'), adaptersDir: path.resolve('hub/adapters'),
    port: 0, token: 't', skipLock: true, exitOnShutdown: false,
    config: { adapters: { brain: { enabled: true, config: { driver: 'mock', storageDir: dir } } } },
  });
  try {
    const brain = hub.registry.get('brain').instance;
    await brain.reply('第一句', { channel: 'desktop', session: 'desktop' });
    await brain.reply('第二句', { channel: 'desktop', session: 'desktop' });
    const before = await readFile(path.join(dir, 'chat.jsonl'), 'utf8').catch(() => '');
    ok(before.includes('第一句'), '动手前应有历史');

    await check('换一页：旧档案改名，内存清空', async () => {
      await brain.clearHistory();
      eq(brain._sessions.size, 0, '内存历史应清空');
      const files = await readdir(dir);
      ok(!files.includes('chat.jsonl'), '旧 chat.jsonl 应已改名');
      ok(files.some((f) => /^chat-archive-\d+\.jsonl$/.test(f)), `应有存档文件，实际 ${files.join(',')}`);
      const archived = await readFile(path.join(dir, files.find((f) => f.startsWith('chat-archive-'))), 'utf8');
      ok(archived.includes('第一句'), '存档里应保留旧内容');
    });

    await check('换页后：新的一句不会带出旧历史', async () => {
      await brain.reply('新的一页', { channel: 'desktop', session: 'desktop' });
      const raw = await readFile(path.join(dir, 'chat.jsonl'), 'utf8');
      ok(raw.includes('新的一页'), '新对话应写进新的 chat.jsonl');
      ok(!raw.includes('第一句'), '新文件里不该有旧句子');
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
