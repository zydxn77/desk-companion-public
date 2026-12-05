// 首字延迟探针（X8）：量 TTFT 与吞吐，本地/云端都能测
//
//   node tools/model-probe.mjs                                   # 用 config/hub.json 里的模型配置
//   node tools/model-probe.mjs --base-url http://127.0.0.1:1234/v1 --model qwen3-4b-instruct --runs 3
//   node tools/model-probe.mjs --prompt "用一句话说今天天气" --runs 3
//
// 「1 秒响应」看的是 **TTFT**（第一个字出现的时间），不是整段生成完。
// 这个探针只读、不发消息、不进上下文。

import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { createProvider } from '../hub/model/index.js';

const argv = process.argv.slice(2);
const arg = (f, d = '') => {
  const i = argv.indexOf(f);
  return i >= 0 ? (argv[i + 1] ?? d) : d;
};

const root = path.resolve(import.meta.dirname, '..');
const cfg = JSON.parse(await readFile(path.join(root, 'config', 'hub.json'), 'utf8'));
const bc = cfg.adapters?.brain?.config ?? {};

const baseUrl = arg('--base-url', bc.baseUrl ?? 'https://api.deepseek.com');
const model = arg('--model', bc.model ?? 'deepseek-chat');
const runs = Math.max(1, Math.min(5, Number(arg('--runs', '3')) || 3));
const prompt = arg('--prompt', '用一句话回答：现在几点了？不要解释。');
const maxTokens = Number(arg('--max-tokens', '64')) || 64;

let apiKey = arg('--api-key', '');
if (!apiKey) {
  const keyFile = path.resolve(root, arg('--api-key-file', bc.apiKeyFile ?? 'private/deepseek-key.txt'));
  apiKey = (await readFile(keyFile, 'utf8').catch(() => '')).trim();
}

const driver = /api\.deepseek\.com/.test(baseUrl) ? 'openai-compat' : 'openai-compat';
const provider = createProvider({ driver, baseUrl, model, apiKey, timeoutMs: 60_000 });

const rows = [];
for (let i = 0; i < runs; i++) {
  const t0 = performance.now();
  let firstAt = null;
  const messages = [{ role: 'user', content: prompt }];
  try {
    const out = await provider.stream({ messages, model, maxTokens, temperature: 0.3 }, (d) => {
      if (firstAt == null && d.delta) firstAt = performance.now() - t0;
    });
    const total = performance.now() - t0;
    rows.push({ run: i + 1, ttftMs: firstAt == null ? null : Math.round(firstAt), totalMs: Math.round(total), chars: out.text.length, text: out.text.slice(0, 40) });
  } catch (err) {
    rows.push({ run: i + 1, error: String(err?.message ?? err), kind: err?.kind ?? null });
  }
}

const good = rows.filter((r) => r.ttftMs != null);
const avg = (xs) => (xs.length ? Math.round(xs.reduce((a, b) => a + b, 0) / xs.length) : null);
console.log(JSON.stringify({
  baseUrl,
  model,
  runs,
  ttftMs: { avg: avg(good.map((r) => r.ttftMs)), min: good.length ? Math.min(...good.map((r) => r.ttftMs)) : null },
  totalMs: { avg: avg(good.map((r) => r.totalMs)) },
  rows,
}, null, 2));
