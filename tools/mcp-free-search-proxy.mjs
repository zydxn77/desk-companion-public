#!/usr/bin/env node
// dsh-free-search 的 MCP 瘦身代理（2026-12-04）
//
// 为什么要有这一层：上游 dsh-free-search 的 MCP 面有 12 个工具，
// 而中枢的 mcp.prompt() 会把已加载服务器的**每个工具名和参数**都写进提示词。
// 12 个里我们只用得上 3 个，剩下的每条都在吃上下文，还会把模型往重复能力上带
// （天气、缓存、引擎体检这些中枢自己有或根本不需要）。
//
// 做法：原样转发 JSON-RPC，只在 tools/list 的回复上把工具表裁成白名单。
// 不碰 initialize / tools/call / 通知，上游怎么回就怎么回。
//
// 上游路径可用 FREE_SEARCH_MCP 覆盖（默认读 DSH desktop profile 里的安装位置）。

import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';

const UPSTREAM = process.env.FREE_SEARCH_MCP
  || `${process.env.USERPROFILE}\\.dsh\\profiles\\desktop\\node_modules\\dsh-free-search\\bin\\mcp.js`;

// 留给灵溪的三个：搜、读正文、按平台搜。加工具就改这一行。
const ALLOW = new Set(['web_search', 'web_fetch', 'platform_search']);

const child = spawn(process.execPath, [UPSTREAM], {
  stdio: ['pipe', 'pipe', 'inherit'],
  windowsHide: true,
  env: process.env,
});

child.on('error', (err) => {
  process.stderr.write(`free-search proxy: 上游起不来：${String(err?.message ?? err)}\n`);
  process.exit(1);
});
child.on('exit', (code) => {
  process.stderr.write(`free-search proxy: 上游退出（code=${code}）\n`);
  process.exit(code ?? 0);
});

// 记下「哪个 id 是 tools/list」，收到回复时才知道要不要裁
const toolsListIds = new Set();

const stdinLines = createInterface({ input: process.stdin, crlfDelay: Infinity });
stdinLines.on('line', (line) => {
  const text = line.trim();
  if (!text) return;
  try {
    const msg = JSON.parse(text);
    if (msg?.method === 'tools/list' && msg.id != null) toolsListIds.add(msg.id);
  } catch { /* 解析不了就原样转发，让上游按协议报错 */ }
  child.stdin.write(`${text}\n`);
});
stdinLines.on('close', () => {
  try { child.stdin.end(); } catch { /* 忽略 */ }
});

const outLines = createInterface({ input: child.stdout, crlfDelay: Infinity });
outLines.on('line', (line) => {
  const text = line.trim();
  if (!text) return;
  let msg;
  try { msg = JSON.parse(text); } catch { process.stdout.write(`${text}\n`); return; }
  if (msg?.id != null && toolsListIds.delete(msg.id) && Array.isArray(msg?.result?.tools)) {
    const kept = msg.result.tools.filter((t) => ALLOW.has(t?.name));
    process.stderr.write(`free-search proxy: tools/list ${msg.result.tools.length} → ${kept.length}\n`);
    msg.result.tools = kept;
  }
  process.stdout.write(`${JSON.stringify(msg)}\n`);
});

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => { try { child.kill(); } catch { /* 忽略 */ } process.exit(0); });
}
