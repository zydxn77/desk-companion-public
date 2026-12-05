// 真机探针：用真密钥打一次真模型，验 ModelProvider port（V2 T1.1）
//
// 只发一句话、只花几分钱；失败就非零退出。
//   node tools/live-provider-probe.mjs
// 这个文件不打印密钥，也不把密钥写进日志。
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createProvider } from '../hub/model/index.js';
import { ProviderError } from '../hub/ports/model-provider.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const keyFile = path.join(ROOT, 'private', 'deepseek-key.txt');
const apiKey = (await readFile(keyFile, 'utf8')).trim();
if (!apiKey) { console.error('没读到密钥'); process.exit(2); }

const p = createProvider({
  driver: 'openai-compat',
  baseUrl: 'https://api.deepseek.com',
  model: 'deepseek-chat',
  apiKey,
});

const t0 = Date.now();
try {
  const out = await p.complete({
    messages: [{ role: 'user', content: '只回两个字：通过' }],
    maxTokens: 32,
    temperature: 0,
    timeoutMs: 60000,
  });
  const ms = Date.now() - t0;
  console.log(JSON.stringify({
    provider: p.id,
    ok: true,
    ms,
    model: out.model,
    text: out.text,
    totalTokens: out.usage.totalTokens,
  }, null, 2));
} catch (err) {
  const e = err instanceof ProviderError ? err.toJSON() : { name: err?.name, message: String(err?.message ?? err) };
  console.error(JSON.stringify({ provider: p.id, ok: false, ms: Date.now() - t0, error: e }, null, 2));
  process.exit(1);
}
