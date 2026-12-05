// B5 最小版：故障注入 —— 主 provider 挂了对话不崩，但配置错（auth）必须吵
import http from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createHub } from '../hub/index.js';
import { ProviderError } from '../hub/ports/model-provider.js';

const results = [];
async function check(name, fn) {
  try { await fn(); results.push({ ok: true, name }); }
  catch (err) { results.push({ ok: false, name, error: String(err?.stack ?? err) }); }
}
const ok = (c, w) => { if (!c) throw new Error(w); };
const eq = (a, b, w) => { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${w ?? ''} 期望 ${JSON.stringify(b)}，实际 ${JSON.stringify(a)}`); };

const tmp = await mkdtemp(path.join(tmpdir(), 'b5-test-'));
let mode = 'ok';      // ok | 500 | 401 | timeout
const stub = http.createServer(async (req, res) => {
  let body = '';
  for await (const c of req) body += c;
  if (mode === '500') { res.writeHead(500, { 'content-type': 'application/json' }); res.end('{"error":"boom"}'); return; }
  if (mode === '401') { res.writeHead(401, { 'content-type': 'application/json' }); res.end('{"error":"bad key"}'); return; }
  if (mode === 'timeout') {
    // 故意不回，等客户端超时
    setTimeout(() => { try { res.writeHead(200); res.end('{}'); } catch { /* 已断 */ } }, 9000);
    return;
  }
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: '嗯，我在。' } }], usage: { total_tokens: 12 } }));
});
await new Promise((r) => stub.listen(0, '127.0.0.1', r));

let hub = null;
try {
  hub = await createHub({
    dataDir: path.join(tmp, 'data'),
    adaptersDir: path.resolve('hub/adapters'),
    port: 0, token: 't', skipLock: true, exitOnShutdown: false,
    config: {
      adapters: {
        brain: {
          enabled: true,
          config: {
            driver: 'openai-compat',
            baseUrl: `http://127.0.0.1:${stub.address().port}`,
            model: 'x',
            storageDir: path.join(tmp, 'brain'),
            timeoutMs: 5000,
          },
        },
      },
    },
  });
  await new Promise((r) => setTimeout(r, 600));

  await check('正常：回话、token 记账按 chat 用途落盘', async () => {
    const r = await hub.registry.askBrain('在吗', { channel: 'desktop', session: 'desktop' });
    ok(r.includes('我在'), `正常应回话，实际：${r}`);
    const brain = hub.registry.get('brain').instance;
    const st = brain._policy.stats();
    ok(st.usage.chat > 0, 'chat 用途应记到 token');
  });

  await check('5xx：对话不崩，给保守回话（不编内容）', async () => {
    mode = '500';
    const r = await hub.registry.askBrain('在吗', { channel: 'desktop', session: 'desktop' });
    ok(typeof r === 'string' && r.length > 0, '要有一句回话');
    ok(r.includes('不猜'), `应是保守回话，实际：${r}`);
    ok(!r.includes('我在'), '不该装没事继续答');
  });

  await check('超时：同样降级，不悬挂', async () => {
    mode = 'timeout';
    const t0 = Date.now();
    const r = await hub.registry.askBrain('在吗', { channel: 'desktop', session: 'desktop' });
    ok(r.includes('不猜'), `超时也应保守回话，实际：${r}`);
    ok(Date.now() - t0 < 9000, '要在超时上限内返回');
  });

  await check('401：配置错不许被降级吃掉，照原样抛 ProviderError(auth)', async () => {
    mode = '401';
    let err = null;
    try { await hub.registry.askBrain('在吗', { channel: 'desktop', session: 'desktop' }); } catch (e) { err = e; }
    ok(err instanceof ProviderError, `应是 ProviderError，实际 ${err?.name ?? err}`);
    eq(err.kind, 'auth', '错误类型');
  });
} finally {
  try { await hub?.shutdown(0, 'test'); } catch { /* 已退 */ }
  try { stub.close(); } catch { /* 忽略 */ }
  await rm(tmp, { recursive: true, force: true }).catch(() => {});
  const failed = results.filter((r) => !r.ok);
  for (const r of results) console.log(`${r.ok ? '✅' : '❌'} ${r.name}`);
  for (const r of failed) console.log(`\n${r.name}\n${r.error}\n`);
  console.log(`\n${results.length - failed.length}/${results.length} 通过`);
  process.exit(failed.length ? 1 : 0);
}
