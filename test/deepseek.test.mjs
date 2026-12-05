// DeepSeek Search / Fetch 通道测试（不联网，全部注入 fetchImpl）
// 覆盖：结果映射 / auto 优先 deepseek / 402 不许静默回退成抓取 / fetch 的 URL 校验与截断
import { parseDeepseek, makeSearch } from '../hub/core/search/index.js';
import { makeFetch } from '../hub/core/fetch/index.js';

const results = [];
async function check(name, fn) {
  try { await fn(); results.push({ ok: true, name }); console.log(`✅ ${name}`); }
  catch (err) { results.push({ ok: false, name, error: String(err?.stack ?? err) }); console.log(`❌ ${name}\n   ${err?.message ?? err}`); }
}
const ok = (c, w) => { if (!c) throw new Error(w); };
const eq = (a, b, w) => { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${w ?? ''} 期望 ${JSON.stringify(b)}，实际 ${JSON.stringify(a)}`); };

const silentLog = { info() {}, warn() {}, error() {}, write() {} };
const noBus = { emitFromHub() {} };
const KEY = 'sk-test-not-real';

const SEARCH_JSON = {
  results: [
    {
      rerank_score: 2.94,
      title: '怀旧服开服公告',
      url: 'https://mxdc.web.sdo.com/news?id=1',
      snippet: '短摘要',
      summary: '长摘要：正式开服时间 2026年8月3日14:00。',
      date: '2026-07-30T16:00:00+00:00',
      site_name: 'sdo.com',
    },
    { title: '', url: '', snippet: '', summary: '' },
  ],
};

const okJson = (body = SEARCH_JSON) => ({ ok: true, status: 200, json: async () => body });

try {
  await check('parseDeepseek：summary 进 snippet、空 url 被滤掉、日期与站点保留', async () => {
    const items = parseDeepseek(SEARCH_JSON);
    eq(items.length, 1);
    eq(items[0].title, '怀旧服开服公告');
    ok(items[0].snippet.includes('2026年8月3日'), items[0].snippet);
    eq(items[0].publishedAt, '2026-07-30T16:00:00+00:00');
    eq(items[0].site, 'sdo.com');
    eq(parseDeepseek({}).length, 0);
    eq(parseDeepseek({ results: [] }).length, 0);
  });

  await check('auto：没接 MCP 时配了 deepseek key 就走它，不发其他请求', async () => {
    const calls = [];
    const fetchImpl = async (url) => { calls.push(String(url)); return okJson(); };
    const s = makeSearch({ config: { deepseekKey: KEY, deepseekKeyFile: '', channels: [{ name: 'deepseek', priority: 1 }] }, log: silentLog, bus: noBus, fetchImpl });
    const r = await s.search({ query: '冒险岛 怀旧服' });
    eq(r.provider, 'deepseek');
    eq(calls.length, 1);
    ok(calls[0].includes('/v1/tools/search'), calls[0]);
  });

  await check('deepseek 402：报余额不足，且不拿 bing 的抓取冒充结果', async () => {
    const calls = [];
    const fetchImpl = async (url) => {
      calls.push(String(url));
      if (String(url).includes('/v1/tools/search')) return { ok: false, status: 402, json: async () => ({ error: { message: 'insufficient balance' } }) };
      return { ok: true, status: 200, text: async () => '<li class="b_algo"><h2><a href="https://x">x</a></h2><p>y</p></li>' };
    };
    const s = makeSearch({ config: { deepseekKey: KEY, channels: [{ name: 'deepseek', priority: 1 }] }, log: silentLog, bus: noBus, fetchImpl });
    let caught = null;
    try { await s.search({ query: '任意' }); } catch (e) { caught = e; }
    ok(caught, '应该抛错');
    eq(caught.code, 'SEARCH_FAILED');
    ok(String(caught.message).includes('402'), caught.message);
    eq(calls.length, 1, '402 之后不该再试别的通道');
  });

  await check('deepseek 空结果：记 SEARCH_EMPTY；没接 MCP 时不再拿 HTML 抓取冒充结果', async () => {
    const calls = [];
    const fetchImpl = async (url) => {
      calls.push(String(url));
      if (String(url).includes('/v1/tools/search')) return okJson({ results: [] });
      return { ok: true, status: 200, text: async () => '<li class="b_algo"><h2><a href="https://x.com/a">兜底</a></h2><p>y</p></li>' };
    };
    const s = makeSearch({ config: { deepseekKey: KEY, channels: [{ name: 'deepseek', priority: 1 }] }, log: silentLog, bus: noBus, fetchImpl });
    let caught = null;
    try { await s.search({ query: '冷门词' }); } catch (e) { caught = e; }
    eq(caught?.code, 'SEARCH_FAILED');
    ok(String(caught?.message).includes('没给出结果'), caught?.message);
    eq(calls.length, 1, '空结果也不该退回抓取页');
  });

  await check('quota 计数与 config 自述', async () => {
    const s = makeSearch({ config: { deepseekKey: KEY, dailyQuota: 2 }, log: silentLog, bus: noBus, fetchImpl: async () => okJson() });
    await s.search({ query: 'a' });
    eq(s.quota().count, 1);
    eq(s.config().hasDeepseek, true);
    await s.search({ query: 'b' });
    let caught = null;
    try { await s.search({ query: 'c' }); } catch (e) { caught = e; }
    eq(caught?.code, 'SEARCH_QUOTA');
  });

  await check('fetch：正常取回 markdown，标题与字数对得上', async () => {
    const fetchImpl = async (url, init) => {
      ok(String(url).includes('/v1/tools/fetch'), url);
      const body = JSON.parse(init.body);
      eq(body.url, 'https://example.com/a');
      ok(String(init.headers.authorization).includes('Bearer'));
      return { ok: true, status: 200, json: async () => ({ title: '示例', content: '# 标题\n\n正文' }) };
    };
    const f = makeFetch({ config: { deepseekKey: KEY }, log: silentLog, fetchImpl });
    const page = await f.fetchPage('https://example.com/a');
    eq(page.title, '示例');
    eq(page.chars, '# 标题\n\n正文'.length);
    eq(page.truncated, false);
  });

  await check('fetch：超长内容按 maxChars 截断并标注', async () => {
    const long = 'x'.repeat(2000);
    const f = makeFetch({ config: { deepseekKey: KEY, maxChars: 600 }, log: silentLog, fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ title: 't', content: long }) }) });
    const page = await f.fetchPage('https://example.com/b');
    eq(page.truncated, true);
    eq(page.chars, 2000);
    ok(page.content.includes('已截到 600'), page.content.slice(-40));
  });

  await check('fetch：URL 校验（非 http / 带账号密码 / 空）', async () => {
    const f = makeFetch({ config: { deepseekKey: KEY }, log: silentLog, fetchImpl: async () => { throw new Error('不该发请求'); } });
    for (const [url, code] of [['', 'EMPTY_URL'], ['file:///C:/x', 'BAD_URL'], ['https://u:p@example.com/', 'BAD_URL'], ['not a url', 'BAD_URL']]) {
      let caught = null;
      try { await f.fetchPage(url); } catch (e) { caught = e; }
      eq(caught?.code, code, `${url || '(空)'} 应报 ${code}`);
    }
  });

  await check('fetch：404 / 402 / 空正文 分别报清楚，不说成"成功"', async () => {
    const mk = (status, body) => makeFetch({ config: { deepseekKey: KEY }, log: silentLog, fetchImpl: async () => ({ ok: status === 200, status, json: async () => body }) });
    const cases = [[mk(404, {}), 'FETCH_EMPTY'], [mk(402, {}), 'FETCH_BALANCE'], [mk(200, { title: 't', content: '   ' }), 'FETCH_EMPTY']];
    for (const [f, code] of cases) {
      let caught = null;
      try { await f.fetchPage('https://example.com/c'); } catch (e) { caught = e; }
      eq(caught?.code, code);
    }
  });

  await check('fetch：没配 key 直接拒，不发请求', async () => {
    const f = makeFetch({ config: { deepseekKey: '', deepseekKeyFile: '' }, log: silentLog, fetchImpl: async () => { throw new Error('不该发请求'); } });
    let caught = null;
    try { await f.fetchPage('https://example.com/d'); } catch (e) { caught = e; }
    eq(caught?.code, 'FETCH_NO_KEY');
  });
} finally {
  const bad = results.filter((r) => !r.ok);
  console.log(`\n${results.length - bad.length}/${results.length} 通过`);
  if (bad.length) process.exitCode = 1;
}
