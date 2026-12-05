// MCP 客户端（2026-11-20）：起进程、握手、列工具、调一次；起不来时要说清原因
import { createHub } from '../hub/index.js';
import { createMcpClient } from '../hub/core/mcp/client.js';
import WebSocket from 'ws';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

const results = [];
async function check(name, fn) {
  try { await fn(); results.push({ ok: true, name }); }
  catch (err) { results.push({ ok: false, name, error: String(err?.message ?? err) }); }
}
const ok = (c, w) => { if (!c) throw new Error(w ?? '应成立'); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 一个最小的假 MCP 服务器：initialize / tools/list / tools/call
const FAKE = `
let buf = '';
process.stdin.on('data', (d) => {
  buf += d.toString('utf8');
  let i;
  while ((i = buf.indexOf('\\n')) >= 0) {
    const line = buf.slice(0, i).trim();
    buf = buf.slice(i + 1);
    if (!line) continue;
    let m;
    try { m = JSON.parse(line); } catch { continue; }
    const reply = (result) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result }) + '\\n');
    if (m.method === 'initialize') reply({ protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'fake', version: '1' } });
    else if (m.method === 'tools/list') reply({ tools: [{ name: 'echo', description: '回声', inputSchema: { type: 'object', properties: { text: { type: 'string' } } } }] });
    else if (m.method === 'tools/call') reply({ content: [{ type: 'text', text: 'echo:' + String(m.params?.arguments?.text ?? '') }] });
  }
});
setInterval(() => {}, 1000);
`;

const dir = await mkdtemp(path.join(tmpdir(), 'mcp-test-'));
const fakePath = path.join(dir, 'fake-mcp.mjs');
await writeFile(fakePath, FAKE, 'utf8');
const nodeExe = process.execPath;

try {
  await check('单客户端：握手 → 列工具 → 调一次', async () => {
    const c = createMcpClient({ name: 'fake', command: nodeExe, args: [fakePath] });
    const tools = await c.tools();
    ok(tools.length === 1 && tools[0].name === 'echo', '应有一个 echo 工具');
    const r = await c.callTool('echo', { text: '你好' });
    ok(r.text === 'echo:你好', `实际 ${r.text}`);
    c.stop();
  });

  await check('起不来：报错里有原因，不挂起', async () => {
    const c = createMcpClient({ name: 'bad', command: path.join(dir, '不存在.exe'), args: [], requestTimeoutMs: 3000 });
    let msg = '';
    try { await c.tools(); } catch (err) { msg = String(err?.message ?? err); }
    ok(msg.length > 0, '应抛错');
    c.stop();
  });

  // 走中枢：配置里的服务器要能被 mcp_tools / mcp_call 用到（直接走 manager，不走 WS 广播）
  const hub = await createHub({
    dataDir: path.join(dir, 'data'),
    adaptersDir: path.resolve('hub/adapters'),
    port: 0, token: 't', skipLock: true, exitOnShutdown: false,
    config: {
      adapters: {},
      mcp: { servers: [{ name: 'fake', command: nodeExe, args: [fakePath] }] },
    },
  });
  try {
    await check('中枢：mcp_tools 能看到服务器与工具', async () => {
      const all = await hub.mcp.listAll();
      const fake = all.find((x) => x.server === 'fake');
      ok(fake, '应有 fake 服务器');
      ok(fake.tools.some((t) => t.name === 'echo' && t.params.includes('text')), 'echo 应带 text 参数');
    });

    await check('中枢：mcp_call 真调到了假服务器', async () => {
      const r = await hub.mcp.call('fake', 'echo', { text: 'hi' });
      ok(r.text === 'echo:hi', `实际 ${r.text}`);
    });

    await check('中枢：mcp 目录能进提示（prompt）', async () => {
      const p = hub.mcp.prompt();
      ok(p.includes('fake') && p.includes('echo'), '提示里应有服务器与工具名');
    });
  } finally {
    await hub.shutdown?.().catch(() => {});
  }
} finally {
  const failed = results.filter((r) => !r.ok);
  for (const r of results) console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${r.name}${r.error ? '  ' + r.error : ''}`);
  console.log(`\n${results.length - failed.length}/${results.length} 通过`);
  await rm(dir, { recursive: true, force: true });
  process.exit(failed.length ? 1 : 0);
}
