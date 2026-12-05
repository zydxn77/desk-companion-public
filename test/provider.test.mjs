// V2 T1.1 / T1.2 契约测试：ModelProvider port + Persona
//
// 验的是「Core 只认这几类错误」和「人格与 provider 无关」，不是供应商行为。
// 全部打本地假 HTTP 服务，不联网、不花钱。
import http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { mkdtemp, rm } from 'node:fs/promises';
import {
  KINDS, ProviderError, classifyStatus,
} from '../hub/ports/model-provider.js';
import { createProvider, MockProvider, OpenAICompatProvider, DeepSeekProvider } from '../hub/model/index.js';
import { DEFAULT_PERSONA, buildPersona, composeSystem } from '../hub/core/persona/index.js';
import { createHub } from '../hub/index.js';

const results = [];
async function check(name, fn) {
  try { await fn(); results.push({ ok: true, name }); console.log(`✅ ${name}`); }
  catch (err) { results.push({ ok: false, name, error: String(err?.stack ?? err) }); console.log(`❌ ${name}\n   ${err?.message ?? err}`); }
}
const ok = (c, w) => { if (!c) throw new Error(w); };
const eq = (a, b, w) => { if (a !== b) throw new Error(`${w ?? ''} 期望 ${b}，实际 ${a}`); };

// 假模型服务：按路径决定行为
function makeServer() {
  const seen = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      const body = raw ? JSON.parse(raw) : {};
      seen.push({ url: req.url, body });
      // 路径形如 /<mode>/chat/completions，取第一段当行为开关
      const mode = String(req.url ?? '/').split('/').filter(Boolean)[0] ?? '';
      if (mode === 'auth') { res.writeHead(401); return res.end('bad key'); }
      if (mode === 'rate') { res.writeHead(429); return res.end('too many'); }
      if (mode === 'boom') { res.writeHead(500); return res.end('boom'); }
      if (mode === 'slow') { setTimeout(() => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ choices: [{ message: { content: '慢' } }] })); }, 800); return; }
      // 头已经发了、body 只写一半就不再写：用来验「读 body 时超时/取消」不被当成坏响应
      if (mode === 'dribble') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.write('{"choices":');
        return;
      }
      if (mode === 'notjson') { res.writeHead(200, { 'content-type': 'text/plain' }); return res.end('<html>不是 JSON</html>'); }
      if (mode === 'nochoices') { res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ ok: true })); }
      if (mode === 'images') {
        // 带图就 400，纯文本就 200：验「图像降级重试一次」
        const last = body.messages?.[body.messages.length - 1];
        if (Array.isArray(last?.content)) { res.writeHead(400); return res.end('no image support'); }
        res.writeHead(200, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ choices: [{ message: { content: '纯文本重试成功' } }], usage: { total_tokens: 7 } }));
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { content: '好。' } }], usage: { total_tokens: 11 } }));
    });
  });
  return { server, seen };
}

const { server, seen } = makeServer();
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}`;
const mk = (mode, extra = {}) => new OpenAICompatProvider({ baseUrl: `${base}/${mode}`, model: 'test-model', apiKey: 'k', ...extra });

const catchErr = async (p) => { try { await p; return null; } catch (e) { return e; } };

try {
  // —— 分类 ——
  await check('分类：401/403→auth，429→rate_limit，5xx→model_unavailable，400→model_unavailable', async () => {
    eq(classifyStatus(401), KINDS.AUTH);
    eq(classifyStatus(403), KINDS.AUTH);
    eq(classifyStatus(429), KINDS.RATE_LIMIT);
    eq(classifyStatus(500), KINDS.MODEL_UNAVAILABLE);
    eq(classifyStatus(400), KINDS.MODEL_UNAVAILABLE);
  });

  await check('正常：拿到 text 与 usage', async () => {
    const r = await mk('ok').complete({ messages: [{ role: 'user', content: '在吗' }] });
    eq(r.text, '好。');
    eq(r.usage.totalTokens, 11);
  });

  await check('401 → ProviderError(auth)，不可重试', async () => {
    const e = await catchErr(mk('auth').complete({ messages: [{ role: 'user', content: 'x' }] }));
    ok(e instanceof ProviderError, '应是 ProviderError');
    eq(e.kind, KINDS.AUTH);
    eq(e.status, 401);
    eq(e.retryable, false);
  });

  await check('429 → ProviderError(rate_limit)，可重试', async () => {
    const e = await catchErr(mk('rate').complete({ messages: [{ role: 'user', content: 'x' }] }));
    eq(e?.kind, KINDS.RATE_LIMIT);
    eq(e.retryable, true);
  });

  await check('500 → ProviderError(model_unavailable)', async () => {
    const e = await catchErr(mk('boom').complete({ messages: [{ role: 'user', content: 'x' }] }));
    eq(e?.kind, KINDS.MODEL_UNAVAILABLE);
  });

  await check('超时 → ProviderError(timeout)', async () => {
    const e = await catchErr(mk('slow').complete({ messages: [{ role: 'user', content: 'x' }], timeoutMs: 120 }));
    eq(e?.kind, KINDS.TIMEOUT);
    eq(e.retryable, true);
  });

  await check('调用方取消 → ProviderError(aborted)', async () => {
    const ac = new AbortController();
    ac.abort();
    const e = await catchErr(mk('slow').complete({ messages: [{ role: 'user', content: 'x' }], signal: ac.signal, timeoutMs: 5000 }));
    eq(e?.kind, KINDS.ABORTED);
    eq(e.retryable, false);
  });

  await check('200 但回的不是 JSON → bad_response', async () => {
    const e = await catchErr(mk('notjson').complete({ messages: [{ role: 'user', content: 'x' }] }));
    eq(e?.kind, KINDS.BAD_RESPONSE);
  });

  await check('响应体读到一半超时 → timeout（不是 bad_response）', async () => {
    const e = await catchErr(mk('dribble').complete({ messages: [{ role: 'user', content: 'x' }], timeoutMs: 200 }));
    eq(e?.kind, KINDS.TIMEOUT);
  });

  await check('响应体读到一半被取消 → aborted（不是 bad_response）', async () => {
    const ac = new AbortController();
    const p = mk('dribble').complete({ messages: [{ role: 'user', content: 'x' }], signal: ac.signal, timeoutMs: 5000 });
    setTimeout(() => ac.abort(), 120);
    const e = await catchErr(p);
    eq(e?.kind, KINDS.ABORTED);
  });

  await check('200 但没有 choices → bad_response', async () => {
    const e = await catchErr(mk('nochoices').complete({ messages: [{ role: 'user', content: 'x' }] }));
    eq(e?.kind, KINDS.BAD_RESPONSE);
  });

  await check('带图被 400 时降级成纯文本重试一次', async () => {
    const before = seen.length;
    const r = await mk('images').complete({
      messages: [{ role: 'user', content: [{ type: 'text', text: '看图' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } }] }],
    });
    eq(r.text, '纯文本重试成功');
    ok(seen.length - before === 2, `应有两次请求，实际 ${seen.length - before}`);
    ok(Array.isArray(seen[before].body.messages.at(-1).content), '第一次应带图');
    ok(typeof seen[before + 1].body.messages.at(-1).content === 'string', '第二次应是纯文本');
  });

  await check('maxTokens > 0 才发 max_tokens', async () => {
    const before = seen.length;
    await mk('ok').complete({ messages: [{ role: 'user', content: 'x' }], maxTokens: 1024 });
    eq(seen[before].body.max_tokens, 1024, 'max_tokens');
    const before2 = seen.length;
    await mk('ok').complete({ messages: [{ role: 'user', content: 'x' }], maxTokens: 0 });
    ok(!('max_tokens' in seen[before2].body), '0 时不该发 max_tokens');
  });

  // —— 工厂与 mock ——
  await check('工厂：driver=mock → Mock；baseUrl=deepseek → DeepSeek；其余 → OpenAI 兼容', async () => {
    ok(createProvider({ driver: 'mock' }) instanceof MockProvider, 'mock');
    ok(createProvider({ driver: 'openai-compat', baseUrl: 'https://api.deepseek.com' }) instanceof DeepSeekProvider, 'deepseek');
    ok(createProvider({ driver: 'openai-compat', baseUrl: 'http://127.0.0.1:1234/v1' }) instanceof OpenAICompatProvider, 'local');
  });

  await check('Mock provider：不联网，回「前缀 + 最后一句用户话」', async () => {
    const r = await new MockProvider().complete({ messages: [{ role: 'user', content: '在吗' }] });
    ok(r.text.startsWith('（mock）我听见了：'), r.text);
    ok(r.text.includes('在吗'), r.text);
    eq(r.usage.totalTokens, 0);
  });

  await check('DeepSeek 有 balance()，普通 OpenAI 兼容没有', async () => {
    ok(typeof new DeepSeekProvider({}).balance === 'function', 'deepseek 应有 balance');
    ok(typeof new OpenAICompatProvider({}).balance !== 'function', 'openai 不该有 balance');
  });

  // —— 人格（T1.2）——
  await check('人格：空字符串按「没配」处理，回落到默认人格', async () => {
    ok(buildPersona({ persona: '' }).includes('灵溪'), '空串应回落 DEFAULT_PERSONA');
    ok(buildPersona({}).includes('灵溪'), '没配也应回落');
    eq(buildPersona({}), DEFAULT_PERSONA);
  });

  await check('人格：渠道覆盖层叠在后面，渠道之间互不影响', async () => {
    const persona = '底人格';
    const personas = { qq: 'QQ 场合：更短。', desktop: '桌面场合：可以多说。' };
    ok(buildPersona({ persona, personas }, 'qq').endsWith('QQ 场合：更短。'));
    ok(buildPersona({ persona, personas }, 'desktop').endsWith('桌面场合：可以多说。'));
    eq(buildPersona({ persona, personas }, 'other'), persona, '没覆盖层的渠道应只有底人格');
  });

  await check('系统提示：composeSystem 只出一条、空段丢掉、顺序不变', async () => {
    const s = composeSystem(['人格', '', '工具', null, '记忆']);
    eq(s, '人格\n\n工具\n\n记忆');
    eq(composeSystem(['', null]), '');
  });

  // —— Core 侧：错误分类能穿过 brain ——
  const tmpRoot = await mkdtemp(path.join(tmpdir(), 'provider-test-'));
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
              driver: 'openai-compat',
              baseUrl: `${base}/auth`,
              model: 'test-model',
              storageDir: path.join(tmpRoot, 'brain'),
              timeoutMs: 5000,
            },
          },
        },
      },
    });
    await new Promise((r) => setTimeout(r, 600));

    await check('Core 侧：401 透到 askBrain 时是 ProviderError(auth)，文案不泄漏给上层判断', async () => {
      const e = await catchErr(hub.registry.askBrain('在吗', { channel: 'desktop', session: 'desktop' }));
      ok(e instanceof ProviderError, `应是 ProviderError，实际 ${e?.name ?? e}`);
      eq(e.kind, KINDS.AUTH);
    });
  } finally {
    try { await hub?.shutdown(0, 'test'); } catch {}
    await rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
  }
} finally {
  const failed = results.filter((r) => !r.ok);
  for (const r of failed) console.log(`\n${r.name}\n${r.error}\n`);
  console.log(`\n${results.length - failed.length}/${results.length} 通过`);
  server.close();
  setTimeout(() => process.exit(failed.length ? 1 : 0), 100);
}
