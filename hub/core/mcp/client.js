// 一个最小的 MCP stdio 客户端（2026-11-20）
//
// 只做三件事：起进程、发请求、收回复。协议是 JSON-RPC 2.0，一行一条。
// 不引 SDK：hub 是零依赖的 ESM，MCP 的 stdio 形态本身很简单。
//
// 边界：
//   · 每次请求带超时，超时就 reject，不挂住整轮对话；
//   · 子进程退出 → 所有在途请求一起 reject，并把 client 作废，下次自动重起；
//   · stderr 只留最后 2KB，报错时能说清「为什么没起来」。

import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';

export function createMcpClient({
  name,
  command,
  args = [],
  env = {},
  requestTimeoutMs = 60_000,
  log = () => {},
}) {
  let child = null;
  let nextId = 1;
  let ready = null;           // Promise<tools[]>
  let stderrTail = '';
  const pending = new Map();  // id -> { resolve, reject, timer }

  function settle(id, msg) {
    const slot = pending.get(id);
    if (!slot) return;
    pending.delete(id);
    clearTimeout(slot.timer);
    if (msg.error) slot.reject(Object.assign(new Error(msg.error.message ?? 'MCP 报错'), { code: msg.error.code }));
    else slot.resolve(msg.result);
  }

  function failAll(reason) {
    for (const [, slot] of pending) {
      clearTimeout(slot.timer);
      slot.reject(new Error(reason));
    }
    pending.clear();
  }

  function send(method, params) {
    if (!child) return Promise.reject(new Error(`${name} 没起来`));
    const id = nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`${name} 的 ${method} 超时（${requestTimeoutMs}ms）`));
      }, requestTimeoutMs);
      pending.set(id, { resolve, reject, timer });
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n', (err) => {
        if (err) { clearTimeout(timer); pending.delete(id); reject(err); }
      });
    });
  }

  function notify(method, params) {
    if (!child) return;
    try { child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n'); } catch { /* 忽略 */ }
  }

  function start() {
    if (ready) return ready;
    ready = new Promise((resolve, reject) => {
      try {
        child = spawn(command, args, {
          stdio: ['pipe', 'pipe', 'pipe'],
          env: { ...process.env, ...env },
          windowsHide: true,
        });
      } catch (err) {
        ready = null;
        reject(new Error(`${name} 起不来：${String(err?.message ?? err)}`));
        return;
      }
      child.stderr.on('data', (d) => { stderrTail = (stderrTail + d.toString('utf8')).slice(-2000); });
      child.on('error', (err) => {
        log('warn', `MCP ${name} 进程错误：${String(err?.message ?? err)}`);
        child = null; ready = null;
        reject(err);
      });
      child.on('exit', (code) => {
        log('warn', `MCP ${name} 退出了（code=${code}）`);
        child = null; ready = null;
        failAll(`${name} 退出了（code=${code}）`);
      });
      createInterface({ input: child.stdout }).on('line', (line) => {
        const s = line.trim();
        if (!s) return;
        let msg;
        try { msg = JSON.parse(s); } catch { return; }
        if (msg.id != null && pending.has(msg.id)) settle(msg.id, msg);
      });

      send('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'lingxi-hub', version: '1.0.0' } })
        .then(() => {
          notify('notifications/initialized', {});
          return send('tools/list', {});
        })
        .then((r) => resolve(r?.tools ?? []))
        .catch((err) => {
          ready = null;
          reject(new Error(`${name} 握手失败：${String(err?.message ?? err)}${stderrTail ? ' / ' + stderrTail.slice(-300) : ''}`));
        });
    });
    return ready;
  }

  async function tools() { return start(); }

  async function callTool(toolName, argsObj = {}) {
    await start();
    const r = await send('tools/call', { name: toolName, arguments: argsObj ?? {} });
    const text = (r?.content ?? []).map((c) => c.text ?? '').join('\n');
    return { ok: !r?.isError, text, raw: r };
  }

  function stop() {
    if (!child) return;
    try { child.kill(); } catch { /* 忽略 */ }
    child = null; ready = null;
  }

  return { name, start, tools, callTool, stop, stderr: () => stderrTail };
}
