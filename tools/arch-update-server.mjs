#!/usr/bin/env node
// 架构图页面的「更新架构图」按钮触发的本地服务。
// POST /update -> 跑 tools/update-architecture.mjs，返回 JSON 结果。
// 只监听 127.0.0.1，不对外网开放。
import http from 'node:http';
import { spawnSync } from 'node:child_process';

const PORT = 17889;
const UPDATE_SCRIPT = 'I:/desk-companion/tools/update-architecture.mjs';
const REPO = 'I:/desk-companion';

function send(res, code, data) {
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Cache-Control': 'no-store',
  });
  res.end(JSON.stringify(data));
}

const server = http.createServer((req, res) => {
  if (req.method === 'OPTIONS') return send(res, 200, {});

  if (req.method === 'GET' && req.url === '/status') {
    return send(res, 200, { ok: true, service: 'arch-update', port: PORT });
  }

  if (req.method === 'POST' && req.url === '/update') {
    const r = spawnSync(process.execPath, [UPDATE_SCRIPT], {
      encoding: 'utf8', cwd: REPO, timeout: 300000, maxBuffer: 30 * 1024 * 1024,
    });
    const text = (r.stdout || '') + '\n' + (r.stderr || '');
    let parsed = null;
    const i = text.indexOf('{');
    if (i >= 0) { try { parsed = JSON.parse(text.slice(i)); } catch (_) {} }
    if (r.status === 0 && parsed && parsed.ok) return send(res, 200, parsed);
    return send(res, 500, { ok: false, error: (parsed && parsed.error) || text.slice(-2000) || `exit ${r.status}` });
  }

  send(res, 404, { ok: false, error: 'not found' });
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`架构图更新服务已启动: http://127.0.0.1:${PORT}/update`);
});
server.on('error', (err) => {
  console.error('架构图更新服务启动失败:', err.message);
  process.exit(1);
});
