// MCP 服务器管理：按配置起若干个客户端，把它们的工具摊平成她能调的动作
//
//   mcp_tools                          —— 看每个服务器有哪些工具、要什么参数
//   mcp_call|server|tool|{json}        —— 调一次
//
// 起进程是**惰性**的：中枢启动时只记配置，第一次真要用才 spawn，
// 免得某个 MCP 起不来把启动过程拖住。

import { createMcpClient } from './client.js';

export function createMcpManager({ servers = [], log = () => {} } = {}) {
  const clients = new Map();
  const toolsByServer = new Map();

  for (const s of servers) {
    if (!s?.name || !s?.command) continue;
    clients.set(s.name, createMcpClient({ ...s, log }));
  }

  async function load(name) {
    const c = clients.get(name);
    if (!c) throw new Error(`没有这个 MCP 服务器：${name}（有：${[...clients.keys()].join('、') || '无'}）`);
    if (!toolsByServer.has(name)) toolsByServer.set(name, await c.tools());
    return toolsByServer.get(name);
  }

  async function loadAll() {
    const out = {};
    await Promise.allSettled([...clients.keys()].map(async (n) => { out[n] = await load(n); }));
    return out;
  }

  async function listAll() {
    await loadAll();
    const out = [];
    for (const [name, list] of toolsByServer) {
      out.push({
        server: name,
        tools: list.map((t) => ({
          name: t.name,
          desc: String(t.description ?? '').slice(0, 200),
          params: Object.keys(t.inputSchema?.properties ?? {}),
        })),
      });
    }
    for (const name of clients.keys()) {
      if (!out.some((x) => x.server === name)) out.push({ server: name, tools: [], error: '没起来' });
    }
    return out;
  }

  async function call(server, tool, argsObj = {}) {
    const c = clients.get(server);
    if (!c) throw new Error(`没有这个 MCP 服务器：${server}`);
    return c.callTool(tool, argsObj);
  }

  // 给「工具提示」用的一行目录：只列已经加载过的，没加载就不占字
  function prompt() {
    const parts = [];
    for (const [name, list] of toolsByServer) {
      const items = list
        .map((t) => `${t.name}(${Object.keys(t.inputSchema?.properties ?? {}).join(',')})`)
        .join('；');
      parts.push(`${name}: ${items}`);
    }
    if (!parts.length) return '';
    return [
      '【MCP 服务器】',
      ...parts,
      '要用时输出：[[run:mcp_call|服务器名|工具名|{"参数名":值}]]；参数不确定就先 [[run:mcp_tools|服务器名]]。',
    ].join('\n');
  }

  function stopAll() { for (const c of clients.values()) c.stop(); }

  return { names: () => [...clients.keys()], load, loadAll, listAll, call, prompt, stopAll };
}

export default createMcpManager;
