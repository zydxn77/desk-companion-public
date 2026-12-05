// 真机探针：确认当前模型端点是否支持原生 tool calling，以及 port 层的降级/回灌是否真的工作。
//
//   node tools/live-tools-probe.mjs              # 探测 brain 当前生效的配置
//   node tools/live-tools-probe.mjs deepseek     # 探测某个 preset（ark/deepseek/ollama/lmstudio）
//
// 只发两三次短请求，几分钱。不打印密钥，不写日志。
// 退出码：0 探测完成（支持或明确不支持）；1 请求失败；2 配置/密钥缺失。
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createProvider } from '../hub/model/index.js';
import { ProviderError } from '../hub/ports/model-provider.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const cfg = JSON.parse(await readFile(path.join(ROOT, 'config', 'hub.json'), 'utf8'));
const brain = cfg.adapters?.brain?.config ?? {};
const presetName = process.argv[2];
if (presetName && !brain.presets?.[presetName]) {
  console.error(`没有 preset：${presetName}（可选：${Object.keys(brain.presets ?? {}).join(', ')}）`);
  process.exit(2);
}
const conf = { ...brain, ...(presetName ? brain.presets[presetName] : {}) };
// 环境变量可覆盖 endpoint，方便拿本地假服务自检脚本本身（不花真钱）。
const baseUrl = String(process.env.DESK_PROBE_BASE_URL ?? conf.baseUrl ?? '').trim().replace(/\/+$/, '');
const model = String(process.env.DESK_PROBE_MODEL ?? conf.model ?? '').trim();
const noKey = Boolean(conf.noKey);
const keyFile = String(conf.apiKeyFile ?? '').trim().replace(/\\/g, '/');

if (!baseUrl || !model) { console.error('配置缺少 baseUrl / model'); process.exit(2); }
let apiKey = '';
if (!noKey) {
  if (!keyFile) { console.error('配置缺少 apiKeyFile'); process.exit(2); }
  const p = path.isAbsolute(keyFile) ? keyFile : path.join(ROOT, keyFile);
  apiKey = (await readFile(p, 'utf8')).trim();
}

const TOOLS = [{
  type: 'function',
  function: {
    name: 'echo',
    description: '把用户给的 text 原样返回',
    parameters: {
      type: 'object',
      properties: { text: { type: 'string', description: '要原样返回的文字' } },
      required: ['text'],
    },
  },
}];
const USER = { role: 'user', content: '请调用 echo 工具，text 参数填 "hello"。只调工具，不要自己回答。' };
const TIMEOUT = 60_000;

// 第一段：裸 HTTP。openai.js 会吞掉 400/404/422 再降级，所以这里直接问端点一句，
// 才能区分「端点不支持」和「端点支持但模型不想调」。
async function rawProbe() {
  const res = await fetch(`${baseUrl}/chat/completions`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
    },
    body: JSON.stringify({
      model, messages: [USER], tools: TOOLS, tool_choice: 'auto',
      temperature: 0, max_tokens: 128,
    }),
    signal: AbortSignal.timeout(TIMEOUT),
  });
  const body = await res.text();
  let data = null;
  try { data = JSON.parse(body); } catch { /* 非 JSON 错误原样截断带上 */ }
  const msg = data?.choices?.[0]?.message ?? {};
  return {
    status: res.status,
    acceptsTools: res.ok,
    toolCalls: Array.isArray(msg.tool_calls) ? msg.tool_calls.map((c) => ({
      id: c?.id, name: c?.function?.name, arguments: c?.function?.arguments,
    })) : [],
    text: String(msg.content ?? '').slice(0, 200),
    error: res.ok ? null : (data?.error ?? body.slice(0, 200)),
  };
}

// 第二段：走真实 port，验 normalizeToolSpecs → complete → extractToolCalls → 回灌。
async function portProbe() {
  const p = createProvider({
    driver: conf.driver ?? 'openai-compat',
    baseUrl, model, apiKey,
    ...(noKey ? { noKey: true } : {}),
  });
  const t0 = Date.now();
  const out = await p.complete({
    messages: [USER], tools: TOOLS, temperature: 0,
    maxTokens: 128, timeoutMs: TIMEOUT,
  });
  const calls = Array.isArray(out.toolCalls) ? out.toolCalls : [];
  const result = {
    ms: Date.now() - t0,
    text: String(out.text ?? '').slice(0, 200),
    toolCalls: calls.map((c) => ({ id: c.id, name: c.name, arguments: c.arguments })),
    totalTokens: out.usage?.totalTokens ?? 0,
    fallback: calls.length === 0, // 端点拒了 tools 时 openai.js 去掉字段重发，就会走到这
  };

  // 模型真调了工具 → 再发一轮带 tool 结果，确认回灌不会 400
  if (calls.length) {
    const assistantMsg = {
      role: 'assistant', content: null,
      tool_calls: calls.map((c) => ({
        id: c.id, type: 'function',
        function: { name: c.name, arguments: JSON.stringify(c.arguments ?? {}) },
      })),
    };
    const toolMsg = {
      role: 'tool', tool_call_id: calls[0].id,
      content: JSON.stringify({ ok: true, echo: 'hello' }),
    };
    const follow = await p.complete({
      messages: [USER, assistantMsg, toolMsg], tools: TOOLS,
      temperature: 0, maxTokens: 128, timeoutMs: TIMEOUT,
    });
    result.followup = {
      ms: Date.now() - t0 - result.ms,
      text: String(follow.text ?? '').slice(0, 200),
      totalTokens: follow.usage?.totalTokens ?? 0,
      ok: Boolean(follow.text),
    };
  }
  return result;
}

let raw = null;
try {
  raw = await rawProbe();
  const port = await portProbe();
  const verdict = raw.acceptsTools
    ? (port.toolCalls.length ? '原生 tool calling 可用' : '端点收 tools，但模型这轮没调用工具（提示词/模型意愿问题，不是协议问题）')
    : (port.fallback ? '端点不认 tools，port 已自动降级到文本协议' : '端点不认 tools，且降级未生效——需要排查');
  console.log(JSON.stringify({
    endpoint: { baseUrl, model, preset: presetName ?? '(当前生效配置)' },
    raw,
    port,
    verdict,
  }, null, 2));
  process.exit(verdict.startsWith('端点不认 tools，且降级未生效') ? 1 : 0);
} catch (err) {
  const e = err instanceof ProviderError ? err.toJSON() : { name: err?.name, message: String(err?.message ?? err) };
  console.error(JSON.stringify({
    endpoint: { baseUrl, model, preset: presetName ?? '(当前生效配置)' },
    raw, ok: false, error: e,
  }, null, 2));
  process.exit(1);
}
