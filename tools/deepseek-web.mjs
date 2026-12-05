// deepseek-web.mjs —— 把 DSH 那套 web_search / web_fetch 挖出来的薄封装
//
// 对应 DSH 的 provider `deepseek-search-api`（见 @deepseek-ai/dsh-web-deepseek-api）：
//   Search  POST https://api.deepseek.com/v1/tools/search
//   Fetch   POST https://api.deepseek.com/v1/tools/fetch
// 同一个 Bearer，与 DeepSeek 模型共用一个 key。
//
// 计费：$0.75 / 1000 次成功请求（≈ ¥0.0054/次）。只有 HTTP 200 且有结果才计费，
// 空结果、失败、超时都不算。Search 与 Fetch 分开限流（100 / 25 QPS，账号级）。
//
// key 从 private/deepseek-key.txt 读（private/ 在 .gitignore 里，不进仓库）；
// 也可用环境变量 DEEPSEEK_KEY_FILE 指定别的路径。

import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const KEY_FILE = process.env.DEEPSEEK_KEY_FILE || path.join(ROOT, 'private', 'deepseek-key.txt');
const BASE = process.env.DEEPSEEK_TOOLS_BASE || 'https://api.deepseek.com/v1/tools';

let cachedKey = null;
function apiKey() {
  if (cachedKey) return cachedKey;
  let raw = '';
  try { raw = readFileSync(KEY_FILE, 'utf8'); } catch (e) {
    throw new Error(`读不到 key 文件：${KEY_FILE}（${e?.code ?? e?.message}）`);
  }
  const line = raw.replace(/^\uFEFF/u, '').split(/\r?\n/u)[0].trim();
  if (!line) throw new Error(`key 文件是空的：${KEY_FILE}`);
  cachedKey = line;
  return line;
}

async function post(pathname, body, { timeoutMs = 20000 } = {}) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const r = await fetch(BASE + pathname, {
      method: 'POST',
      redirect: 'error',
      signal: ctl.signal,
      headers: {
        authorization: `Bearer ${apiKey()}`,
        'content-type': 'application/json',
        accept: 'application/json',
      },
      body: JSON.stringify(body),
    });
    const text = await r.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* 下面统一报 */ }
    if (!r.ok) {
      const detail = json?.error?.message ?? json?.message ?? text.slice(0, 300);
      // 402 = 余额不足，单独标出来，别混进"没结果"
      const e = new Error(`HTTP ${r.status}：${String(detail).trim()}`);
      e.status = r.status;
      e.balance = r.status === 402;
      throw e;
    }
    if (json === null) throw new Error('返回不是 JSON');
    return json;
  } catch (e) {
    if (e?.name === 'AbortError') throw new Error(`超时（${timeoutMs}ms）`);
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

// 搜索。query 支持 site: / lang: / after: / before: / "精确短语" / -排除
export async function search(query, { count = 8, needContent = false, oriQuestion, localization } = {}) {
  const q = String(query ?? '').trim();
  if (!q) throw new Error('搜索词是空的');
  const body = {
    query: Array.from(q).slice(0, 128).join(''),
    count: Math.max(1, Math.min(50, Number(count) || 8)),
    need_content: !!needContent,
  };
  if (oriQuestion) body.ori_question = Array.from(String(oriQuestion).trim()).slice(0, 128).join('');
  if (localization) body.localization = String(localization);
  const json = await post('/search', body);
  const rows = Array.isArray(json?.results) ? json.results : [];
  return rows.map((r) => ({
    title: String(r?.title ?? ''),
    url: String(r?.url ?? ''),
    snippet: String(r?.snippet ?? ''),
    summary: String(r?.summary ?? ''),
    content: String(r?.content ?? ''),
    date: r?.date ?? null,
    site: r?.site_name ?? null,
    score: typeof r?.rerank_score === 'number' ? r.rerank_score : null,
  }));
}

// 读一页正文，返回 markdown
export async function fetchPage(url, { timeoutMs = 30000 } = {}) {
  const u = String(url ?? '').trim();
  if (!/^https?:\/\//iu.test(u)) throw new Error(`不是 http(s) 链接：${u}`);
  const json = await post('/fetch', { url: u }, { timeoutMs });
  return { title: String(json?.title ?? ''), content: String(json?.content ?? '') };
}

// 命令行：
//   node tools/deepseek-web.mjs search "博查 定价" --count 5
//   node tools/deepseek-web.mjs fetch https://example.com
if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  const [kind, ...rest] = process.argv.slice(2);
  const flags = new Map();
  const words = [];
  for (let i = 0; i < rest.length; i++) {
    if (rest[i].startsWith('--')) { flags.set(rest[i].slice(2), rest[i + 1] ?? ''); i++; } else words.push(rest[i]);
  }
  const arg = words.join(' ');
  const run = async () => {
    if (kind === 'search') {
      const items = await search(arg, { count: Number(flags.get('count') ?? 8), needContent: flags.get('content') === '1' });
      if (!items.length) return { ok: true, count: 0, note: '没有结果（不计费）' };
      return { ok: true, count: items.length, items };
    }
    if (kind === 'fetch') {
      const page = await fetchPage(arg);
      return { ok: true, title: page.title, chars: page.content.length, content: page.content };
    }
    return { ok: false, error: '用法：deepseek-web.mjs search <词> [--count 5] [--content 1] | fetch <url>' };
  };
  run().then((r) => {
    console.log(JSON.stringify(r, null, 2));
    process.exit(r.ok ? 0 : 1);
  }, (e) => {
    console.log(JSON.stringify({ ok: false, error: String(e?.message ?? e) }, null, 2));
    process.exit(1);
  });
}
