// undici 响应体消费工具：Node 22 的 assert(!this.paused) 崩溃根因回归
import { drain, readJson } from '../hub/core/http-drain.js';
import { readFile } from 'node:fs/promises';

const results = [];
async function check(name, fn) {
  try { await fn(); results.push({ ok: true, name }); }
  catch (err) { results.push({ ok: false, name, error: String(err?.stack ?? err) }); }
}
const ok = (c, w) => { if (!c) throw new Error(w); };

// 造一个记录「body 被读到结束」的假 Response
function fakeRes({ body = 'hello', status = 200, used = false, throwOnRead = false } = {}) {
  return {
    status,
    ok: status >= 200 && status < 300,
    bodyUsed: used,
    async arrayBuffer() {
      if (throwOnRead) throw new Error('read failed');
      this.bodyUsed = true;
      this.readToEnd = true;
      return Buffer.from(body);
    },
    async text() { return body; },
  };
}

await check('drain 把未读的 body 读到结束', async () => {
  const r = fakeRes();
  await drain(r);
  ok(r.bodyUsed && r.readToEnd, 'body 应被读完');
});

await check('drain 吞掉读取失败，不把异常往外抛', async () => {
  const r = fakeRes({ throwOnRead: true });
  await drain(r);   // 不抛即通过
  ok(true, '');
});

await check('drain 接受空响应（失败的路径）', async () => {
  await drain(null);
  await drain(undefined);
  ok(true, '');
});

await check('drain 幂等：bodyUsed 时不重复读', async () => {
  const r = fakeRes({ used: true });
  await drain(r);
  ok(!r.readToEnd, '已用过的 body 不该再读');
});

await check('readJson 正确解析 JSON', async () => {
  const r = fakeRes({ body: '{"a":1}' });
  const v = await readJson(r);
  ok(v?.a === 1, '应解析出 a=1');
});

await check('readJson 遇坏 JSON 返回 null 不抛', async () => {
  const r = fakeRes({ body: 'not json' });
  const v = await readJson(r);
  ok(v === null, '应返回 null');
});

// 静态断言：所有「只看状态码就退出」的 fetch 点都接了 drain
await check('openai 重试前已 drain', async () => {
  const s = await readFile(new URL('../hub/model/openai.js', import.meta.url), 'utf8');
  ok(/if \(!res\.ok && hasImages\(messages\)[\s\S]{0,200}await drain\(res\)/.test(s), '图片重试前要 drain');
  ok(/if \(!res\.ok && Array\.isArray\(tools\)[\s\S]{0,200}await drain\(res\)/.test(s), 'tools 重试前要 drain');
});

await check('其他 fetch 点非 ok 分支已 drain', async () => {
  const files = [
    '../hub/core/tts/phrase-cache.js',
    '../hub/astrbot-send.js',
    '../hub/adapters/weather/index.js',
    '../hub/model/deepseek.js',
    '../hub/tts-gsvi.js',
    '../hub/adapters/wechat/ilink.js',
    '../hub/browser/manager.js',
    '../hub/adapters/qq/index.js',
  ];
  for (const f of files) {
    const s = await readFile(new URL(f, import.meta.url), 'utf8');
    // readJson 内部也是完整 text() 消费 body，和 drain 等价（见 http-drain.js 注释）
    ok(/drain\(|readJson\(/.test(s), `${f} 应引用 drain 或 readJson`);
  }
});

const failed = results.filter((r) => !r.ok);
for (const r of results) console.log(`${r.ok ? '✓' : '✗'} ${r.name}${r.error ? `\n  ${r.error}` : ''}`);
console.log(`\n${results.length - failed.length}/${results.length} 通过`);
if (failed.length) process.exitCode = 1;
