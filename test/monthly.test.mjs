// 月结测试：把上个月的日结合并成 source=monthly 的事实
import http from 'node:http';
import { mkdtemp, rm, mkdir, writeFile } from 'node:fs/promises';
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
  const content = sys.includes('月结') ? '["这个月他一直在赶报告，压力大"]' : '嗯。';
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content } }] }));
});
await new Promise((r) => stub.listen(0, '127.0.0.1', r));
const stubPort = stub.address().port;

const tmpRoot = await mkdtemp(path.join(tmpdir(), 'monthly-'));
const storage = path.join(tmpRoot, 'brain');
await mkdir(storage, { recursive: true });
const now = Date.now();
const facts = [
  { id: 'f1', ts: now - 5 * 86400000, source: 'daily', text: '周四要交报告' },
  { id: 'f2', ts: now - 6 * 86400000, source: 'daily', text: '他说熬到两点' },
  { id: 'f3', ts: now - 7 * 86400000, source: 'daily', text: '我提醒他早睡' },
].map((o) => JSON.stringify(o)).join('\n') + '\n';
await writeFile(path.join(storage, 'facts.jsonl'), facts, 'utf8');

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
          config: { driver: 'openai-compat', baseUrl: `http://127.0.0.1:${stubPort}`, model: 'x', storageDir: storage },
        },
      },
    },
  });
  const brain = hub.registry.get('brain').instance;

  await check('月结：上个月的日结合并成 source=monthly', async () => {
    brain._monthlyForce = true;   // 测试不等真实 1 号
    await brain._maybeMonthly();
    const hit = brain.memoryList().find((i) => i.source === 'monthly');
    ok(hit, `应有 monthly 事实，实际 ${JSON.stringify(brain.memoryList().map((i) => i.source))}`);
    ok(hit.text.includes('报告') || hit.text.includes('压力'), `内容应来自日结，实际 ${hit.text}`);
  });

  await check('月结幂等：同月不重复', async () => {
    const before = brain.memoryList().length;
    await brain._maybeMonthly();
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
