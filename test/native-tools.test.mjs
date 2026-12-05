// 原生 tool calling 端到端测试（2026-11-24）
//
// 验的是新通道：模型回 message.tool_calls → core 真执行工具 → 结果以 tool 消息回灌 → 再答。
// 复用 tools.test.mjs 的搭法：本地假 HTTP 服务 + createHub，不联网、不花钱。
// 老的文本标记协议由 tools.test.mjs 守着，这份只管新路。
import http from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createHub } from '../hub/index.js';
import { normalizeToolSpecs, extractToolCalls, repairToolCallNames } from '../hub/ports/model-provider.js';
import { CONTRACTS } from '../hub/core/action/contract.js';

const results = [];
async function check(name, fn) {
  try { await fn(); results.push({ ok: true, name }); console.log(`✅ ${name}`); }
  catch (err) { results.push({ ok: false, name, error: String(err?.stack ?? err) }); console.log(`❌ ${name}\n   ${err?.message ?? err}`); }
}
const ok = (c, w) => { if (!c) throw new Error(w); };

// 假模型：第一轮给 tool_calls（要调 echo），回灌轮给正文。
// 会把收到的 messages 存下来，用来断言协议形状（tool_call_id 配对、顺序）。
const seen = [];
const stub = http.createServer(async (req, res) => {
  let body = '';
  for await (const c of req) body += c;
  const parsed = JSON.parse(body || '{}');
  seen.push(parsed);
  const hasToolResult = (parsed.messages ?? []).some((m) => m.role === 'tool');
  let message;
  if (!hasToolResult) {
    message = {
      role: 'assistant',
      content: null,
      tool_calls: [{ id: 'call_e2e_1', type: 'function', function: { name: 'echo', arguments: '{"arg1":"native-ok"}' } }],
    };
  } else {
    const toolMsg = parsed.messages.find((m) => m.role === 'tool');
    message = { role: 'assistant', content: `跑完了：${String(toolMsg?.content ?? '').includes('native-ok') ? 'native-ok' : '(没拿到结果)'}` };
  }
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ choices: [{ message }], usage: { total_tokens: 13 } }));
});
await new Promise((r) => stub.listen(0, '127.0.0.1', r));
const stubPort = stub.address().port;
const tmpRoot = await mkdtemp(path.join(tmpdir(), 'native-tools-test-'));
let hub = null;

try {
  // —— 纯函数：工具清单转换 / tool_calls 解析 ——
  await check('normalizeToolSpecs：按 id 转 OpenAI function，带契约的取 input', () => {
    const specs = [
      { id: 'memory_add', label: '记一下', desc: '加事实', danger: false },
      { id: 'echo', label: '回声', danger: false },
      { id: 'echo', label: '重复', danger: false },
    ];
    const tools = normalizeToolSpecs(specs, (id) => CONTRACTS[id]?.input ?? null);
    ok(tools.length === 2, `去重后应 2 条，实际 ${tools.length}`);
    ok(tools[0].type === 'function', 'type 应是 function');
    ok(tools[0].function.name === 'memory_add', '名字应是 id');
    ok(tools[0].function.parameters.required?.includes('text'), '应带 B6 契约的 required');
    ok(tools[0].function.description.includes('记一下'), '描述应带 label');
    ok(tools[1].function.parameters.type === 'object', '没契约的给空 object');
  });

  await check('extractToolCalls：解析 arguments、容忍非字符串、坏 JSON 单独记 error', () => {
    const calls = extractToolCalls([
      { id: 'c1', type: 'function', function: { name: 'echo', arguments: '{"a":1}' } },
      { id: 'c2', type: 'function', function: { name: 'x', arguments: { b: 2 } } },
      { id: 'c3', type: 'function', function: { name: 'y', arguments: '{bad' } },
      { type: 'function', function: { name: '' } },
    ]);
    ok(calls.length === 3, `应 3 条，实际 ${calls.length}`);
    ok(calls[0].arguments.a === 1, '字符串 JSON 要 parse');
    ok(calls[1].arguments.b === 2, '对象参数照收');
    ok(calls[2].error, '坏 JSON 要记 error');
  });

  await check('repairToolCallNames：只纠正能唯一命中的大小写差异，认不出/歧义保持原样', () => {
    const specs = [{ id: 'echo' }, { id: 'memory_add' }];
    const fixed = repairToolCallNames([
      { id: 'a', name: 'ECHO', arguments: {} },
      { id: 'b', name: 'Memory_ADD', arguments: {} },
      { id: 'c', name: 'no_such_tool', arguments: {} },
    ], specs);
    ok(fixed[0].name === 'echo', 'ECHO 应纠正到 echo');
    ok(fixed[1].name === 'memory_add', '大小写混合也应纠正');
    ok(fixed[2].name === 'no_such_tool', '不存在的工具名保持原样，不瞎猜');
    const ambiguous = repairToolCallNames([{ name: 'FOO' }], [{ id: 'foo' }, { id: 'FOO' }]);
    ok(ambiguous[0].name === 'FOO', '两个工具仅差大小写时视为歧义，不纠正');
    ok(repairToolCallNames([{ name: 'echo' }], [])[0].name === 'echo', '没有可用工具清单时原样返回');
  });

  await check('请求带 tools 字段（OpenAI function 格式）', async () => {
    hub = await createHub({
      dataDir: path.join(tmpRoot, 'data'),
      adaptersDir: path.resolve('hub/adapters'),
      port: 0, token: 't', skipLock: true, exitOnShutdown: false,
      config: {
        adapters: {
          brain: { enabled: true, config: { driver: 'openai-compat', baseUrl: `http://127.0.0.1:${stubPort}`, model: 'x', storageDir: path.join(tmpRoot, 'brain'), toolsEnabled: true } },
          exec: { enabled: true, config: { tools: [
            { id: 'echo', label: '回声', cmd: process.execPath, args: ['-e', 'process.stdout.write("native-ok")'], argPattern: '^.{0,50}$' },
          ] } },
        },
      },
    });
    await new Promise((r) => setTimeout(r, 500));
    await hub.registry.askBrain('跑一下', { channel: 'desktop', session: 'desktop' });
    ok(seen.length >= 2, `应有首轮+回灌至少 2 次请求，实际 ${seen.length}`);
    const first = seen[0];
    ok(Array.isArray(first.tools) && first.tools.length > 0, '首轮请求要带 tools 数组');
    ok(first.tools.some((t) => t.function?.name === 'echo'), 'tools 里要有 echo');
    ok(first.tool_choice === 'auto', 'tool_choice 应是 auto');
  });

  await check('tool_calls → 真执行 echo → tool 消息回灌 → 回答带结果', async () => {
    const reply = await hub.registry.askBrain('再跑一下', { channel: 'desktop', session: 'desktop' });
    ok(reply.includes('native-ok'), `回答应带工具输出，实际：${reply}`);
    ok(!reply.includes('[[run:'), '不该残留文本标记');
  });

  await check('回灌协议：assistant.tool_calls 与 tool.tool_call_id 配对，且排在 user 之后', async () => {
    const round = [...seen].reverse().find((r) => (r.messages ?? []).some((m) => m.role === 'tool'));
    ok(round, '应有带 tool 消息的请求');
    const msgs = round.messages;
    const u = msgs.findIndex((m) => m.role === 'user');
    const a = msgs.findIndex((m) => m.role === 'assistant' && Array.isArray(m.tool_calls));
    const t = msgs.findIndex((m) => m.role === 'tool');
    ok(u >= 0 && a > u && t > a, `顺序应 user<assistant(tool_calls)<tool，实际 u=${u} a=${a} t=${t}`);
    ok(msgs[t].tool_call_id === msgs[a].tool_calls[0].id, 'tool_call_id 要配对');
  });

  await check('原生通道出错时退回文本协议（端点 400 且没 tools 能力）', async () => {
    // openai.js 对 400 会去掉 tools 重发；这里用另一个假服务只认纯文本，验证老标记仍可用。
    const legacy = http.createServer(async (req, res) => {
      let body = '';
      for await (const c of req) body += c;
      const parsed = JSON.parse(body || '{}');
      // 故意不认 tools：见到就 400
      if (parsed.tools) { res.writeHead(400); return res.end('no tools'); }
      const hasResult = (parsed.messages ?? []).some((m) => String(m.content ?? '').includes('【回声 的结果】'));
      const content = hasResult ? '跑完了：legacy-ok' : '[[run:echo|legacy-ok]]';
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content } }] }));
    });
    await new Promise((r) => legacy.listen(0, '127.0.0.1', r));
    const h2 = await createHub({
      dataDir: path.join(tmpRoot, 'data2'),
      adaptersDir: path.resolve('hub/adapters'),
      port: 0, token: 't', skipLock: true, exitOnShutdown: false,
      config: {
        adapters: {
          brain: { enabled: true, config: { driver: 'openai-compat', baseUrl: `http://127.0.0.1:${legacy.address().port}`, model: 'x', storageDir: path.join(tmpRoot, 'brain2'), toolsEnabled: true } },
          exec: { enabled: true, config: { tools: [
            { id: 'echo', label: '回声', cmd: process.execPath, args: ['-e', 'process.stdout.write("legacy-ok")'], argPattern: '^.{0,50}$' },
          ] } },
        },
      },
    });
    await new Promise((r) => setTimeout(r, 500));
    const reply = await h2.registry.askBrain('跑一下', { channel: 'desktop', session: 'desktop' });
    ok(reply.includes('legacy-ok'), `老协议应仍可用，实际：${reply}`);
    await h2.shutdown(0, 'test');
    legacy.close();
  });
} finally {
  try { await hub?.shutdown(0, 'test'); } catch { /* 忽略 */ }
  await new Promise((r) => stub.close(r));
  await rm(tmpRoot, { recursive: true, force: true });
}

const pass = results.filter((r) => r.ok).length;
console.log(`\n${pass}/${results.length} 通过`);
if (pass !== results.length) process.exitCode = 1;
