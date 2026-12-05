// 联网搜索 —— V2 之后「感官」第一样
//
// 目标：让她能查当前信息（新闻/价格/文档版本），而不是只凭训练数据。
// 边界：
//   * 只读外网；不写任何文件、不动机器；
//   * 走 ActionManager 的 exec.run（有审计、有终态、有配额）；
//   * 2026-12-05：自动链按 config.hub.json 的 channels[].priority 升序决定，默认
//     Firecrawl（POST /v2/search，免 key 可用、description 自带正文片段）
//     → MCP free-search（免 key，代理内多引擎兜底）
//     → DeepSeek Search API（付费；402 余额不足直接停手）。
//   * 老通道 Tavily/Bocha/Bing/DDG 仍留在代码里，只有显式指定或配置里启用才走。
// 结果形状固定：{ ok, provider, query, items:[{title,url,snippet}], ms }

import { readFileSync } from 'node:fs';
import path from 'node:path';

const DEFAULT_MAX = 5;
const DEFAULT_TIMEOUT = 8000;

// 2026-12-01：DeepSeek Search API（DSH 的 web_search 走的就是这条）。
//   POST https://api.deepseek.com/v1/tools/search
//   计费 $0.75/千次成功请求（≈¥0.0054/次），只有 200 且有结果才算；
//   402 = 余额不足，这条必须单独报，不能被 auto 静默换成抓取。
const DEEPSEEK_SEARCH_URL = 'https://api.deepseek.com/v1/tools/search';

// 2026-12-05：Firecrawl v2 搜索。无 key 也能用（限流更低），有 key 走 Bearer 提额。
// 响应 { success, data: { web: [{url,title,description,category,position}] }, creditsUsed }。
const FIRECRAWL_SEARCH_URL = 'https://api.firecrawl.dev/v2/search';

function err(message, code) {
  const e = new Error(message);
  e.code = code;
  return e;
}

// DDG 的结果链接是 //duckduckgo.com/l/?uddg=<encoded>，要还原
function unddg(href) {
  try {
    const u = new URL(href, 'https://duckduckgo.com');
    const target = u.searchParams.get('uddg');
    if (target) return decodeURIComponent(target);
    return u.href;
  } catch { return ''; }
}

function decodeEntities(s) {
  return String(s ?? '')
    .replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim();
}

// DuckDuckGo HTML 结果页（无 key）
export function parseDdg(html = '') {
  const items = [];
  const re = /<a[^>]*class="[^"]*result__a[^"]*"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/g;
  let m = null;
  while ((m = re.exec(html)) !== null) {
    const url = unddg(m[1]);
    const title = decodeEntities(m[2]);
    if (!url || !title) continue;
    items.push({ title, url, snippet: '' });
    if (items.length >= 10) break;
  }
  // 摘要：按出现顺序贴到对应条目
  const snippets = [...html.matchAll(/class="[^"]*result__snippet[^"]*"[^>]*>([\s\S]*?)<\/a>/g)].map((x) => decodeEntities(x[1]));
  snippets.forEach((s, i) => { if (items[i]) items[i].snippet = s; });
  return items;
}

// Bing 的 HTML 结果页（无 key；国内可达，DDG 常被墙）
export function parseBing(html = '') {
  const items = [];
  const blocks = String(html).split('class="b_algo"').slice(1);
  for (const b of blocks) {
    const head = b.match(/<h2[^>]*>[\s\S]*?<a[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/);
    if (!head) continue;
    const url = String(head[1] ?? '');
    const title = decodeEntities(head[2]);
    if (!url.startsWith('http') || !title) continue;
    const snip = b.match(/<p[^>]*>([\s\S]*?)<\/p>/);
    items.push({ title, url, snippet: decodeEntities(snip ? snip[1] : '') });
    if (items.length >= 10) break;
  }
  return items;
}

// Tavily：POST /search（要 key）
export function parseTavily(json = {}) {
  const rows = Array.isArray(json?.results) ? json.results : [];
  return rows.slice(0, 10).map((r) => ({
    title: String(r.title ?? '').slice(0, 200),
    url: String(r.url ?? ''),
    snippet: String(r.content ?? '').replace(/\s+/g, ' ').slice(0, 300),
  })).filter((x) => x.url);
}

// Bocha：中文搜索（要 key）
export function parseBocha(json = {}) {
  const rows = json?.data?.webPages?.value
    ?? json?.data?.web_pages
    ?? json?.webPages?.value
    ?? json?.data?.results
    ?? [];
  return (Array.isArray(rows) ? rows : []).slice(0, 10).map((r) => ({
    title: String(r.name ?? r.title ?? '').slice(0, 200),
    url: String(r.url ?? r.link ?? ''),
    snippet: String(r.snippet ?? r.summary ?? r.content ?? '').replace(/\s+/g, ' ').slice(0, 300),
  })).filter((x) => x.url);
}

// DeepSeek：中文/英文都熟，每条带 summary（600–800 字，给模型读的），比 snippet 顶用
export function parseDeepseek(json = {}) {
  const rows = Array.isArray(json?.results) ? json.results : [];
  return rows.slice(0, 10).map((r) => ({
    title: String(r?.title ?? '').slice(0, 200),
    url: String(r?.url ?? ''),
    // snippet 直接取 summary：她的模型读的是这个字段
    snippet: String(r?.summary || r?.snippet || '').replace(/\s+/g, ' ').slice(0, 400),
    summary: String(r?.summary ?? '').replace(/\s+/g, ' ').slice(0, 900),
    publishedAt: r?.date ?? null,
    site: r?.site_name ?? null,
    score: typeof r?.rerank_score === 'number' ? r.rerank_score : null,
  })).filter((x) => x.url);
}

// MCP free-search 的 web_search 返回 Markdown：
//   - [标题](https://...) (2026-12-04) [score 2.4 · authority 3] — 摘要 (站点)
// 这里只取标题/链接/摘要；质量标记与置信度是给模型读正文用的，不塞进搜索结果条目。
export function parseMcpSearch(text = '') {
  const items = [];
  const re = /^- \[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)([^\n]*)$/gm;
  let m = null;
  while ((m = re.exec(String(text))) !== null) {
    let tail = m[3]
      .replace(/^\s*\([^)]*\)/, '')
      .replace(/^\s*\[[^\]]*\]/, '')
      .trim();
    const dash = tail.indexOf('—');
    const snippet = (dash >= 0 ? tail.slice(dash + 1) : tail).trim().replace(/\s+/g, ' ').slice(0, 400);
    items.push({ title: m[1].trim(), url: m[2], snippet });
    if (items.length >= 10) break;
  }
  return items;
}

// Firecrawl v2：{ success, data: { web: [{url,title,description,category,position}] }, creditsUsed }
// description 常带页面正文开头（markdown），比普通摘要信息量大；这里按统一形状收口。
export function parseFirecrawl(json = {}) {
  if (json?.success === false) return [];
  const rows = json?.data?.web ?? json?.data?.news ?? [];
  return (Array.isArray(rows) ? rows : []).slice(0, 10).map((r) => ({
    title: String(r?.title ?? '').slice(0, 200),
    url: String(r?.url ?? ''),
    snippet: String(r?.description ?? '').replace(/\s+/g, ' ').slice(0, 400),
    category: r?.category ?? null,
    position: Number(r?.position) || null,
  })).filter((x) => x.url);
}

// key 文件（private/ 在 .gitignore 里，不进仓库）；读不到就当没配，别崩
function readKeyFile(file) {
  if (!file) return '';
  try {
    const raw = readFileSync(path.isAbsolute(file) ? file : path.resolve(process.cwd(), file), 'utf8');
    return raw.replace(/^\uFEFF/u, '').split(/\r?\n/u)[0].trim();
  } catch {
    return '';
  }
}

export function makeSearch({ config = {}, log, bus, now = () => Date.now(), fetchImpl = globalThis.fetch } = {}) {
  const cfg = {
    enabled: true,
    provider: 'auto',
    tavilyKey: '',
    bochaKey: '',
    deepseekKey: '',
    deepseekKeyFile: '',
    // Firecrawl v2 搜索：无 key 可用（限流更低），有 key 走 Bearer 提额
    firecrawlKey: '',
    firecrawlKeyFile: '',
    // 通道优先级：[{name, priority, enabled}]，priority 小的先试；空则用内置默认顺序
    channels: [],
    // MCP 免费搜索：中枢注入调用口，名字/工具名来自 config.hub.json 的 mcp.servers
    mcpServer: 'free-search',
    mcpTool: 'web_search',
    mcpSearch: null,
    dailyQuota: 60,
    timeoutMs: DEFAULT_TIMEOUT,
    maxResults: DEFAULT_MAX,
    ...config,
  };
  const tavilyKey = String(cfg.tavilyKey || process.env.TAVILY_API_KEY || '');
  const bochaKey = String(cfg.bochaKey || process.env.BOCHA_API_KEY || '');
  // 与 DeepSeek 模型共用一把 key；优先配置里的明文，其次环境变量，最后读 private/ 下的文件
  const deepseekKey = String(cfg.deepseekKey || process.env.DEEPSEEK_API_KEY || readKeyFile(cfg.deepseekKeyFile) || '');
  if (cfg.deepseekKeyFile && !deepseekKey) log?.warn?.('search', `DeepSeek key 没读到：${cfg.deepseekKeyFile}`);
  // Firecrawl 无 key 也能搜，所以这里读不到不告警，只是少一层限流余量。
  const firecrawlKey = String(cfg.firecrawlKey || process.env.FIRECRAWL_API_KEY || readKeyFile(cfg.firecrawlKeyFile) || '');
  let usage = { date: '', count: 0 };

  function bumpQuota() {
    const day = new Date(now()).toISOString().slice(0, 10);
    if (usage.date !== day) usage = { date: day, count: 0 };
    usage.count += 1;
    if (usage.count === Number(cfg.dailyQuota)) {
      log?.warn?.('search', `今天搜索到上限了（${cfg.dailyQuota} 次）`);
    }
    bus?.emitFromHub?.({
      type: 'metric',
      payload: { id: 'search.count', label: '今日搜索', value: usage.count, unit: '次', level: usage.count >= Number(cfg.dailyQuota) ? 'warn' : 'ok' },
    });
  }

  function assertQuota() {
    const day = new Date(now()).toISOString().slice(0, 10);
    if (usage.date !== day) usage = { date: day, count: 0 };
    if (usage.count >= Number(cfg.dailyQuota)) {
      throw err(`今天的搜索配额用完了（${cfg.dailyQuota} 次）`, 'SEARCH_QUOTA');
    }
  }

  async function withTimeout(fn) {
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), Number(cfg.timeoutMs) || DEFAULT_TIMEOUT);
    try { return await fn(ctl.signal); } finally { clearTimeout(t); }
  }

  async function viaDdg(query, count) {
    const r = await withTimeout((signal) => fetchImpl(`https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`, {
      signal,
      headers: {
        'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131 Safari/537.36',
        accept: 'text/html',
      },
    }));
    if (!r.ok) throw err(`DuckDuckGo HTTP ${r.status}`, 'SEARCH_HTTP');
    const html = await r.text();
    return parseDdg(html).slice(0, count);
  }

  async function viaBing(query, count) {
    const r = await withTimeout((signal) => fetchImpl(`https://cn.bing.com/search?q=${encodeURIComponent(query)}&setlang=zh-Hans`, {
      signal,
      headers: {
        'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131 Safari/537.36',
        accept: 'text/html',
      },
    }));
    if (!r.ok) throw err(`Bing HTTP ${r.status}`, 'SEARCH_HTTP');
    return parseBing(await r.text()).slice(0, count);
  }

  async function viaTavily(query, count) {
    const r = await withTimeout((signal) => fetchImpl('https://api.tavily.com/search', {
      method: 'POST',
      signal,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ api_key: tavilyKey, query, max_results: count, search_depth: 'basic' }),
    }));
    if (!r.ok) throw err(`Tavily HTTP ${r.status}`, 'SEARCH_HTTP');
    return parseTavily(await r.json()).slice(0, count);
  }

  async function viaBocha(query, count) {
    const r = await withTimeout((signal) => fetchImpl('https://api.bochaai.com/v1/web-search', {
      method: 'POST',
      signal,
      headers: { 'content-type': 'application/json', authorization: `Bearer ${bochaKey}` },
      body: JSON.stringify({ query, count, freshness: 'noLimit', summary: true }),
    }));
    if (!r.ok) throw err(`Bocha HTTP ${r.status}`, 'SEARCH_HTTP');
    return parseBocha(await r.json()).slice(0, count);
  }

  // MCP 免费搜索代理：上游自己会在多个免 key 引擎间兜底，这边不再叠 HTML 抓取。
  async function viaMcp(query, count) {
    const r = await cfg.mcpSearch(
      { query, max_results: count, engine: 'auto' },
      { server: cfg.mcpServer, tool: cfg.mcpTool },
    );
    const text = typeof r === 'string' ? r : String(r?.text ?? r?.content ?? '');
    if (r?.ok === false || /^(Error|MCP error)\b/i.test(text) && !/^- \[/m.test(text)) {
      throw err(`MCP ${cfg.mcpServer} 搜索失败：${text.slice(0, 200)}`, 'SEARCH_MCP');
    }
    if (/No results found/i.test(text)) throw err('MCP 搜索没给出结果', 'SEARCH_EMPTY');
    return parseMcpSearch(text).slice(0, count);
  }

  async function viaDeepseek(query, count) {
    const r = await withTimeout((signal) => fetchImpl(DEEPSEEK_SEARCH_URL, {
      method: 'POST',
      signal,
      redirect: 'error',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json',
        authorization: `Bearer ${deepseekKey}`,
      },
      body: JSON.stringify({ query, count, need_content: false }),
    }));
    // 402 = 余额不足：这条单独立码，调用方据此停手，不拿抓取的结果冒充
    if (r.status === 402) throw err('DeepSeek 余额不足（HTTP 402），去平台充值再搜', 'SEARCH_BALANCE');
    if (!r.ok) throw err(`DeepSeek HTTP ${r.status}`, 'SEARCH_HTTP');
    return parseDeepseek(await r.json()).slice(0, count);
  }

  // Firecrawl v2：无 key 也能调（限流更低），有 key 就带 Bearer 提额。
  // 不请求 scrapeOptions：搜索本身已经带 description 正文片段，再抓正文会拖慢自动链。
  async function viaFirecrawl(query, count) {
    const headers = { 'content-type': 'application/json', accept: 'application/json' };
    if (firecrawlKey) headers.authorization = `Bearer ${firecrawlKey}`;
    const r = await withTimeout((signal) => fetchImpl(FIRECRAWL_SEARCH_URL, {
      method: 'POST',
      signal,
      headers,
      body: JSON.stringify({ query, limit: count }),
    }));
    if (r.status === 402) throw err('Firecrawl 额度不足（HTTP 402）', 'SEARCH_BALANCE');
    if (!r.ok) throw err(`Firecrawl HTTP ${r.status}`, 'SEARCH_HTTP');
    const json = await r.json();
    if (json?.success === false) throw err(`Firecrawl 返回失败：${json?.error ?? '未知'}`, 'SEARCH_API');
    return parseFirecrawl(json).slice(0, count);
  }

  async function search({ query = '', count = cfg.maxResults } = {}) {
    if (!cfg.enabled) throw err('联网搜索被关掉了', 'SEARCH_DISABLED');
    const q = String(query ?? '').trim().slice(0, 200);
    if (!q) throw err('搜索词是空的', 'EMPTY_QUERY');
    assertQuota();
    bumpQuota();

    const n = Math.max(1, Math.min(10, Number(count) || DEFAULT_MAX));
    const wanted = String(cfg.provider || 'auto');
    const hasMcp = typeof cfg.mcpSearch === 'function';
    // 12-05：按 channels[].priority 升序决定顺序（数字小先试）。没配 channels 时用
    // 内置默认：Firecrawl（免 key）→ MCP free-search → DeepSeek（付费兜底）。
    // provider 显式指定时只走那一条（老脚本/测试还能用 ddg/bing）。
    const available = {
      firecrawl: true, mcp: hasMcp, deepseek: !!deepseekKey,
      tavily: !!tavilyKey, bocha: !!bochaKey, bing: true, ddg: true,
    };
    const prio = (c) => (Number.isFinite(Number(c?.priority)) ? Number(c.priority) : 99);
    let order;
    if (wanted !== 'auto') order = [wanted];
    else if (Array.isArray(cfg.channels) && cfg.channels.length) {
      order = cfg.channels
        .filter((c) => c && c.enabled !== false && available[String(c.name)])
        .sort((a, b) => prio(a) - prio(b))
        .map((c) => String(c.name));
    } else order = ['firecrawl', hasMcp && 'mcp', deepseekKey && 'deepseek'].filter(Boolean);
    if (!order.length) throw err('搜索没有可用通道：检查 config.hub.json 的 search.channels', 'SEARCH_NO_PROVIDER');
    const t0 = now();
    const errors = [];
    for (const p of order) {
      try {
        let items = [];
        if (p === 'firecrawl') items = await viaFirecrawl(q, n);
        else if (p === 'mcp') items = await viaMcp(q, n);
        else if (p === 'deepseek') items = await viaDeepseek(q, n);
        else if (p === 'tavily') items = await viaTavily(q, n);
        else if (p === 'bocha') items = await viaBocha(q, n);
        else if (p === 'bing') items = await viaBing(q, n);
        else if (p === 'ddg') items = await viaDdg(q, n);
        else throw err(`不认识的搜索通道：${p}`, 'SEARCH_PROVIDER');
        if (!items.length) throw err(`${p} 没给出结果`, 'SEARCH_EMPTY');
        return { ok: true, provider: p, query: q, items, ms: now() - t0 };
      } catch (e) {
        errors.push(`${p}: ${String(e?.message ?? e)}`);
        log?.warn?.('search', `通道 ${p} 失败：${String(e?.message ?? e)}`);
        // 余额不足是"账上的事"，再往下试只会把 bing 的抓取结果装成正常答案
        if (e?.code === 'SEARCH_BALANCE') break;
      }
    }
    throw err(`搜索全部失败（${errors.join('；')}）`, 'SEARCH_FAILED');
  }

  return { search, quota: () => ({ ...usage }), config: () => ({
    provider: cfg.provider,
    // Firecrawl 无 key 也可用，所以这里恒为 true；hasFirecrawlKey 只反映限流余量。
    hasFirecrawl: true, hasFirecrawlKey: !!firecrawlKey,
    hasMcp: typeof cfg.mcpSearch === 'function',
    hasTavily: !!tavilyKey, hasBocha: !!bochaKey, hasDeepseek: !!deepseekKey,
    channels: Array.isArray(cfg.channels) ? cfg.channels.map((c) => ({ ...c })) : [],
    dailyQuota: cfg.dailyQuota,
  }) };
}
