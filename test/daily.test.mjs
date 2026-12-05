// 日结测试：把昨天的对话压成 source=daily 的事实
import http from 'node:http';
import { mkdtemp, rm, readFile, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createHub } from '../hub/index.js';

const results = [];
async function check(name, fn) {
  try { await fn(); results.push({ ok: true, name }); }
  catch (err) { results.push({ ok: false, name, error: String(err?.stack ?? err) }); }
}
const ok = (c, w) => { if (!c) throw new Error(w); };

const stub = http.createServer(async (req, res) => {
  let body = '';
  for await (const c of req) body += c;
  const parsed = JSON.parse(body || '{}');
  const sys = String(parsed.messages?.[0]?.content ?? '');
  const content = sys.includes('日结') ? '["周四要交报告，他压力不小"]' : '嗯。';
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content } }] }));
});
await new Promise((r) => stub.listen(0, '127.0.0.1', r));
const stubPort = stub.address().port;

const tmpRoot = await mkdtemp(path.join(tmpdir(), 'daily-'));
const storage = path.join(tmpRoot, 'brain');
const y = new Date(Date.now() - 86400000);
const yKey = y.toISOString().slice(0, 10);
await mkdir(storage, { recursive: true });
await writeFile(path.join(storage, 'chat.jsonl'), [
  { ts: `${yKey}T10:00:00.000Z`, role: 'user', text: '明天要交报告', channel: 'desktop', session: 'desktop' },
  { ts: `${yKey}T10:00:05.000Z`, role: 'assistant', text: '写完再睡。', channel: 'desktop', session: 'desktop' },
  { ts: `${yKey}T11:00:00.000Z`, role: 'user', text: '可能得熬到两点', channel: 'desktop', session: 'desktop' },
  { ts: `${yKey}T11:00:06.000Z`, role: 'assistant', text: '别熬太狠。', channel: 'desktop', session: 'desktop' },
].map((o) => JSON.stringify(o)).join('\n') + '\n', 'utf8');

let hub = null;
try {
  hub = await createHub({
    dataDir: path.join(tmpRoot, 'data'),
    adaptersDir: path.resolve('hub/adapters'),
    port: 0,
    token: 't',
    skipLock: true,
    exitOnShutdown: false,
    config: {
      adapters: {
        brain: {
          enabled: true,
          config: {
            driver: 'openai-compat', baseUrl: `http://127.0.0.1:${stubPort}`, model: 'x',
            storageDir: storage, dailySummaryHour: 0, dailySummaryMinMessages: 2,
          },
        },
      },
    },
  });

  await check('日结：昨天的对话被压成 source=daily 的事实', async () => {
    const brain = hub.registry.get('brain').instance;
    await brain._maybeDaily();
    const items = brain.memoryList();
    const hit = items.find((i) => i.source === 'daily');
    ok(hit, `应有 daily 事实，实际 ${JSON.stringify(items.map((i) => i.source))}`);
    ok(hit.text.includes('报告'), `内容应来自昨天对话，实际 ${hit.text}`);
  });

  await check('日结幂等：同一天不会重复写', async () => {
    const brain = hub.registry.get('brain').instance;
    const before = brain.memoryList().length;
    await brain._maybeDaily();
    ok(brain.memoryList().length === before, '第二次不该新增');
  });
} finally {
  const failed = results.filter((r) => !r.ok);
  for (const r of results) console.log(`${r.ok ? '✅' : '❌'} ${r.name}`);
  for (const r of failed) console.log(`\n${r.name}\n${r.error}\n`);
  console.log(`\n${results.length - failed.length}/${results.length} 通过`);
  try { await hub?.shutdown(0, 'test'); } catch {}
  stub.close();
  await rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
  process.exit(failed.length ? 1 : 0);
}
