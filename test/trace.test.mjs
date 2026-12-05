// B4 traceId 贯穿契约测试：入口生成 → 日志/审计串联 → 1→N 扇出 → 封套不变
import http from 'node:http';
import WebSocket from 'ws';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createHub } from '../hub/index.js';

const results = [];
async function check(name, fn) {
  try { await fn(); results.push({ ok: true, name }); }
  catch (err) { results.push({ ok: false, name, error: String(err?.stack ?? err) }); }
}
const ok = (c, w) => { if (!c) throw new Error(w); };
const eq = (a, b, w) => { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${w ?? ''} 期望 ${JSON.stringify(b)}，实际 ${JSON.stringify(a)}`); };

const tmp = await mkdtemp(path.join(tmpdir(), 'trace-test-'));
const dataDir = path.join(tmp, 'data');
let hub = null;
let ws = null;

// 桩模型：第一次回 [[run:echo|hello]]，回灌那轮给正文
const stub = http.createServer(async (req, res) => {
  let body = '';
  for await (const c of req) body += c;
  const parsed = JSON.parse(body || '{}');
  const sys = (parsed.messages ?? []).filter((m) => m.role === 'system').map((m) => String(m.content ?? '')).join('\n');
  const content = sys.includes('【回声 的结果】') ? '结果是 hello。' : '跑一下。\n[[run:echo|hello]]';
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content } }] }));
});
await new Promise((r) => stub.listen(0, '127.0.0.1', r));

const auditRows = async () => {
  try {
    const raw = await readFile(path.join(dataDir, 'actions.jsonl'), 'utf8');
    return raw.split('\n').filter(Boolean).map((l) => JSON.parse(l));
  } catch { return []; }
};
const logText = async () => {
  try {
    const names = await readdir(path.join(dataDir, 'logs'));
    let s = '';
    for (const n of names) s += await readFile(path.join(dataDir, 'logs', n), 'utf8');
    return s;
  } catch { return ''; }
};

try {
  hub = await createHub({
    dataDir,
    adaptersDir: path.resolve('hub/adapters'),
    port: 0, token: 't', skipLock: true, exitOnShutdown: false,
    config: {
      adapters: {
        brain: {
          enabled: true,
          config: { driver: 'openai-compat', baseUrl: `http://127.0.0.1:${stub.address().port}`, model: 'x', storageDir: path.join(tmp, 'brain') },
        },
        exec: {
          enabled: true,
          config: { tools: [{ id: 'echo', label: '回声', cmd: 'cmd.exe', args: ['/c', 'echo', '{arg1}'], argPattern: '^.{0,50}$' }] },
        },
      },
    },
  });
  await new Promise((r) => setTimeout(r, 600));

  await check('一轮对话：工具动作的审计行带同一个 traceId（且不是 correlationId）', async () => {
    const reply = await hub.registry.askBrain('跑一下', { channel: 'desktop', session: 'desktop' });
    ok(reply.includes('hello'), `回答应带工具结果，实际：${reply}`);
    const rows = (await auditRows()).filter((r) => r.id === 'exec.run');
    ok(rows.length >= 1, '应有 exec.run 的审计行');
    const ids = [...new Set(rows.map((r) => r.traceId).filter(Boolean))];
    eq(ids.length, 1, `同一轮只应有一个 traceId，实际 ${JSON.stringify(ids)}`);
    ok(/^turn-/.test(ids[0]), `turn 入口生成的 traceId 该是 turn- 前缀，实际 ${ids[0]}`);
    ok(rows.every((r) => r.correlationId !== r.traceId), 'traceId 不能拿 correlationId 顶');
    // 同一 correlationId 的三个状态（accepted/executing/终态）共享它
    const byCid = new Map();
    for (const r of rows) {
      if (!byCid.has(r.correlationId)) byCid.set(r.correlationId, new Set());
      byCid.get(r.correlationId).add(r.traceId);
    }
    for (const [cid, set] of byCid) eq([...set], [ids[0]], `correlationId ${cid} 的 traceId 应一致`);
  });

  await check('日志里能用同一个 traceId 找到这一轮', async () => {
    const text = await logText();
    const m = /turn-[0-9a-f-]{36}/.exec(text);
    ok(m, '日志里应有 turn-… 的 traceId');
    const rows = (await auditRows()).filter((r) => r.id === 'exec.run' && r.traceId);
    ok(rows.some((r) => text.includes(r.traceId)), '审计里的 traceId 应能在日志里找到（同一 id 串得起来）');
  });

  await check('壳的动作请求：没有 traceId 时网关补一个 act-…', async () => {
    ws = new WebSocket(`ws://127.0.0.1:${hub.port}`, { headers: { 'x-hub-token': 't' } });
    await new Promise((res, rej) => { ws.once('open', res); ws.once('error', rej); });
    ws.send(JSON.stringify({ t: 'hello', want: 'snapshot' }));
    await new Promise((r) => setTimeout(r, 300));
    const cid = 'shell-cid-1';
    ws.send(JSON.stringify({ t: 'action', id: 'hub/capabilities', payload: {}, correlationId: cid }));
    // 等终态
    await new Promise((resolve) => {
      const t = setTimeout(resolve, 4000);
      ws.on('message', (raw) => {
        const m = JSON.parse(raw.toString());
        if (m.type === 'action' && m.correlationId === cid && ['done', 'failed'].includes(m.payload?.state)) { clearTimeout(t); resolve(); }
      });
    });
    const rows = (await auditRows()).filter((r) => r.correlationId === cid);
    ok(rows.length >= 1, '应有审计行');
    ok(rows.every((r) => /^act-/.test(String(r.traceId ?? ''))), `壳发起的动作应带 act- 前缀 traceId，实际 ${rows[0]?.traceId}`);
  });

  await check('1→N 扇出：同一 traceId 下多个动作各有自己的 correlationId', async () => {
    const traceId = 'turn-fanout-0001';
    for (const cid of ['fan-1', 'fan-2']) {
      await hub.actions.request({ id: 'hub/capabilities', payload: {}, correlationId: cid, origin: 'shell', requestMeta: { traceId } });
    }
    const rows = (await auditRows()).filter((r) => r.traceId === traceId);
    const cids = [...new Set(rows.map((r) => r.correlationId))];
    eq(cids.sort(), ['fan-1', 'fan-2'], '两个动作各有 correlationId');
    ok(rows.every((r) => r.traceId === traceId), '共享同一个 traceId');
  });

  await check('封套不变：对外的事件 payload 里没有 traceId', async () => {
    const seen = [];
    const off = hub.bus.subscribe((e) => { if (e?.type === 'action') seen.push(e); });
    await hub.actions.request({ id: 'hub/capabilities', payload: {}, correlationId: 'env-check', origin: 'shell', requestMeta: { traceId: 'tr-envelope' } });
    await new Promise((r) => setTimeout(r, 200));
    off();
    ok(seen.length > 0, '应收到 action 事件');
    ok(seen.every((e) => !('traceId' in (e.payload ?? {}))), 'payload 里不该出现 traceId');
    ok(seen.every((e) => e.correlationId), 'correlationId 仍要原样在');
  });
} finally {
  try { ws?.close(); } catch { /* 已关 */ }
  try { await hub?.shutdown(0, 'test'); } catch { /* 已退 */ }
  try { stub.close(); } catch { /* 忽略 */ }
  await rm(tmp, { recursive: true, force: true }).catch(() => {});
  const failed = results.filter((r) => !r.ok);
  for (const r of results) console.log(`${r.ok ? '✅' : '❌'} ${r.name}`);
  for (const r of failed) console.log(`\n${r.name}\n${r.error}\n`);
  console.log(`\n${results.length - failed.length}/${results.length} 通过`);
  process.exit(failed.length ? 1 : 0);
}
