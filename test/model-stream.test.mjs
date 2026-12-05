// X8：流式（SSE）与首字延迟 —— 本地小模型要「1 秒」靠的就是它
import http from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import OpenAICompatProvider from '../hub/model/openai.js';
import { createFailoverProvider } from '../hub/model/failover.js';

const results = [];
async function check(name, fn) {
  try { await fn(); results.push({ ok: true, name }); }
  catch (err) { results.push({ ok: false, name, error: String(err?.stack ?? err) }); }
}
const ok = (c, w) => { if (!c) throw new Error(w); };
const eq = (a, b, w) => { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${w ?? ''} 期望 ${JSON.stringify(b)}，实际 ${JSON.stringify(a)}`); };

// 假 SSE 服务：按 choice 逐段吐 delta
function makeSseServer({ chunks = ['你', '好', '呀'], status = 200, failAfter = -1 } = {}) {
  const server = http.createServer((req, res) => {
    if (status !== 200) { res.writeHead(status, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ error: 'boom' })); }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    let i = 0;
    const tick = setInterval(() => {
      if (i >= chunks.length || (failAfter >= 0 && i >= failAfter)) {
        clearInterval(tick);
        if (failAfter >= 0) return res.destroy();
        res.write('data: [DONE]\n\n');
        return res.end();
      }
      const delta = chunks[i++];
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: delta } }] })}\n\n`);
    }, 15);
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port })));
}

try {
  await check('流式：逐段回调、拼出全文、只标一次 first', async () => {
    const { server, port } = await makeSseServer({ chunks: ['你', '好', '，', '阿锦'] });
    try {
      const p = new OpenAICompatProvider({ baseUrl: `http://127.0.0.1:${port}`, model: 'm', apiKey: 'k' });
      const seen = [];
      const out = await p.stream({ messages: [{ role: 'user', content: 'hi' }] }, (d) => seen.push(d));
      eq(seen.map((d) => d.delta), ['你', '好', '，', '阿锦']);
      eq(seen.filter((d) => d.first).length, 1);
      eq(out.text, '你好，阿锦');
    } finally { server.close(); }
  });

  await check('流式：HTTP 500 抛 ProviderError，不吞', async () => {
    const { server, port } = await makeSseServer({ status: 500 });
    try {
      const p = new OpenAICompatProvider({ baseUrl: `http://127.0.0.1:${port}`, model: 'm', apiKey: 'k' });
      const err = await p.stream({ messages: [{ role: 'user', content: 'hi' }] }).catch((e) => e);
      ok(err instanceof Error, '应抛错');
      ok(err.kind, `应带 kind，实际 ${err.kind}`);
    } finally { server.close(); }
  });

  await check('主备流式：第一条挂了、一个字没出 → 切第二条', async () => {
    const { server, port } = await makeSseServer({ chunks: ['备', '用'] });
    try {
      const dead = new OpenAICompatProvider({ baseUrl: 'http://127.0.0.1:1', model: 'm', apiKey: 'k' });
      const live = new OpenAICompatProvider({ baseUrl: `http://127.0.0.1:${port}`, model: 'm', apiKey: 'k' });
      const fp = createFailoverProvider({ providers: [dead, live] });
      const seen = [];
      const out = await fp.stream({ messages: [{ role: 'user', content: 'hi' }] }, (d) => seen.push(d.delta));
      eq(out.text, '备用');
      ok(seen.length >= 1, '备用线路应出字');
    } finally { server.close(); }
  });

  await check('主备流式：第一条已经出字后断 → 不重来（不许把半句话念两遍）', async () => {
    const { server, port } = await makeSseServer({ chunks: ['半', '句'], failAfter: 1 });
    try {
      const live = new OpenAICompatProvider({ baseUrl: `http://127.0.0.1:${port}`, model: 'm', apiKey: 'k' });
      const fp = createFailoverProvider({ providers: [live, live] });
      const seen = [];
      const err = await fp.stream({ messages: [{ role: 'user', content: 'hi' }] }, (d) => seen.push(d.delta)).catch((e) => e);
      ok(err instanceof Error, '应抛错');
      ok(seen.length >= 1, '前面应已出字');
    } finally { server.close(); }
  });
} finally {
  await rm(path.join(tmpdir(), 'x8'), { recursive: true, force: true }).catch(() => {});
  const failed = results.filter((r) => !r.ok);
  for (const r of results) console.log(`${r.ok ? '✅' : '❌'} ${r.name}`);
  for (const r of failed) console.log(`\n${r.name}\n${r.error}\n`);
  console.log(`\n${results.length - failed.length}/${results.length} 通过`);
  process.exit(failed.length ? 1 : 0);
}
