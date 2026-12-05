// 网页正文抓取 —— 感官第七样，补「搜索之后想细看那一条」的那一步
//
// 走 DeepSeek Fetch API（DSH 的 web_fetch 同源）：
//   POST https://api.deepseek.com/v1/tools/fetch   { url }  →  { title, content(markdown) }
// 计费 $0.75/千次成功请求，只有拿到页面内容才算；404 = 取不到正文，不计费。
//
// 边界：
//   * 只读，不执行页面脚本、不带 cookie、不跟登录态；
//   * 只认 http/https，拒绝带用户名密码的 URL；
//   * 内容截断到 maxChars（默认 8000），免得一次把上下文塞满。

import { readFileSync } from 'node:fs';
import path from 'node:path';

const FETCH_URL = 'https://api.deepseek.com/v1/tools/fetch';
const DEFAULT_MAX_CHARS = 8000;
const DEFAULT_TIMEOUT = 30000;

function err(message, code) {
  const e = new Error(message);
  e.code = code;
  return e;
}

function readKeyFile(file) {
  if (!file) return '';
  try {
    const raw = readFileSync(path.isAbsolute(file) ? file : path.resolve(process.cwd(), file), 'utf8');
    return raw.replace(/^\uFEFF/u, '').split(/\r?\n/u)[0].trim();
  } catch {
    return '';
  }
}

export function makeFetch({ config = {}, log, fetchImpl = globalThis.fetch } = {}) {
  const cfg = {
    enabled: true,
    deepseekKey: '',
    deepseekKeyFile: '',
    maxChars: DEFAULT_MAX_CHARS,
    timeoutMs: DEFAULT_TIMEOUT,
    ...config,
  };
  const apiKey = String(cfg.deepseekKey || process.env.DEEPSEEK_API_KEY || readKeyFile(cfg.deepseekKeyFile) || '');
  if (cfg.deepseekKeyFile && !apiKey) log?.warn?.('fetch', `DeepSeek key 没读到：${cfg.deepseekKeyFile}`);

  function assertReady() {
    if (!cfg.enabled) throw err('网页抓取被关掉了', 'FETCH_DISABLED');
    if (!apiKey) throw err('没配 DeepSeek key（search.deepseekKeyFile），抓不了正文', 'FETCH_NO_KEY');
  }

  function checkUrl(raw) {
    const u = String(raw ?? '').trim();
    if (u.length === 0) throw err('链接是空的', 'EMPTY_URL');
    if (u.length > 8192) throw err('链接太长（>8192 字）', 'URL_TOO_LONG');
    let parsed;
    try { parsed = new URL(u); } catch { throw err(`不是合法链接：${u.slice(0, 120)}`, 'BAD_URL'); }
    if (!/^https?:$/u.test(parsed.protocol)) throw err(`只认 http/https，收到 ${parsed.protocol}`, 'BAD_URL');
    if (!parsed.hostname) throw err('链接里没有主机名', 'BAD_URL');
    if (parsed.username || parsed.password) throw err('链接里不许带用户名密码', 'BAD_URL');
    return parsed.toString();
  }

  async function fetchPage(rawUrl) {
    assertReady();
    const url = checkUrl(rawUrl);
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), Number(cfg.timeoutMs) || DEFAULT_TIMEOUT);
    let r;
    try {
      r = await fetchImpl(FETCH_URL, {
        method: 'POST',
        redirect: 'error',
        signal: ctl.signal,
        headers: {
          'content-type': 'application/json',
          accept: 'application/json',
          authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify({ url }),
      });
    } catch (e) {
      if (e?.name === 'AbortError') throw err(`抓取超时（${cfg.timeoutMs}ms）`, 'FETCH_TIMEOUT');
      throw err(`抓取失败：${String(e?.message ?? e)}`, 'FETCH_NETWORK');
    } finally {
      clearTimeout(timer);
    }

    if (r.status === 402) throw err('DeepSeek 余额不足（HTTP 402），去平台充值', 'FETCH_BALANCE');
    if (r.status === 403) throw err('这一页被安全策略拒了（HTTP 403）', 'FETCH_BLOCKED');
    if (r.status === 404) throw err('取不到可用正文（HTTP 404）：页面打不开、被站点策略拦、类型不支持或没有可提取的内容', 'FETCH_EMPTY');
    if (!r.ok) throw err(`DeepSeek HTTP ${r.status}`, 'FETCH_HTTP');

    let json = null;
    try { json = await r.json(); } catch { throw err('返回不是 JSON', 'FETCH_BAD_BODY'); }
    const title = String(json?.title ?? '');
    const full = String(json?.content ?? '');
    if (!full.trim()) throw err('这一页没有可提取的正文（不计费）', 'FETCH_EMPTY');
    const max = Math.max(500, Number(cfg.maxChars) || DEFAULT_MAX_CHARS);
    const cut = full.length > max;
    return {
      ok: true,
      url,
      title,
      content: cut ? `${full.slice(0, max)}\n\n…（原文 ${full.length} 字，已截到 ${max}）` : full,
      chars: full.length,
      truncated: cut,
    };
  }

  return { fetchPage, config: () => ({ enabled: cfg.enabled, hasKey: !!apiKey, maxChars: cfg.maxChars }) };
}
