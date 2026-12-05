// 「看历史」回归：中枢从 chat.jsonl 读、按会话过滤、限条数，且在 WS 上有 fetchChatHistory 回包
import { mkdtemp, rm, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import WebSocket from 'ws';
import { createHub } from '../hub/index.js';

const results = [];
async function check(name, fn) {
  try { await fn(); results.push({ ok: true, name }); }
  catch (err) { results.push({ ok: false, name, error: String(err?.stack ?? err) }); }
}
const ok = (c, w) => { if (!c) throw new Error(w); };

const tmp = await mkdtemp(path.join(tmpdir(), 'history-'));
const dataDir = path.join(tmp, 'data');
await mkdir(path.join(dataDir, 'brain'), { recursive: true });
const rows = [
  { ts: '2026-11-12T10:00:00.000Z', role: 'user', text: '在吗', channel: 'desktop', session: 'desktop' },
  { ts: '2026-11-12T10:00:05.000Z', role: 'assistant', text: '嗯，在。', channel: 'desktop', session: 'desktop' },
  { ts: '2026-11-12T10:01:00.000Z', role: 'user', text: '群里问一句', channel: 'qq', session: 'qq:group:123' },
  { ts: '2026-11-12T10:02:00.000Z', role: 'assistant', text: '桌面第三条', channel: 'desktop', session: 'desktop' },
];
await writeFile(
  path.join(dataDir, 'brain', 'chat.jsonl'),
  rows.map((r) => JSON.stringify(r)).join('\n') + '\n{这不是 JSON，应被跳过}\n',
  'utf8',
);

let hub = null;
let ws = null;
try {
  hub = await createHub({
    dataDir,
    adaptersDir: path.resolve('hub/adapters'),
    port: 0, token: 't', skipLock: true, exitOnShutdown: false,
    config: { adapters: {} },
  });
  await new Promise((r) => setTimeout(r, 400));

  await check('按会话过滤：只回桌面的三条，QQ 群那条不串', async () => {
    const list = await hub.gateway.readChatHistory({ session: 'desktop' });
    ok(list.length === 3, `应 3 条，实际 ${list.length}`);
    ok(list.every((e) => e.session === 'desktop'), '不该混进 QQ 会话');
    ok(list.map((e) => e.text).join('|') === '在吗|嗯，在。|桌面第三条', '顺序或内容不对');
  });

  await check('限条数：limit 只拿最近的', async () => {
    const list = await hub.gateway.readChatHistory({ session: 'desktop', limit: 2 });
    ok(list.length === 2, `应 2 条，实际 ${list.length}`);
    ok(list[1].text === '桌面第三条', '应取最近的，实际 ' + list[1]?.text);
  });

  await check('坏行被跳过，不清空整份历史', async () => {
    const list = await hub.gateway.readChatHistory({});
    ok(list.length === 4, `坏行应被跳过、留 4 条，实际 ${list.length}`);
    ok(list.every((e) => e.role === 'user' || e.role === 'assistant'), 'role 只能两类');
  });

  await check('WS：fetchChatHistory 有 chatHistory 回包（带 rid）', async () => {
    ws = new WebSocket(`ws://127.0.0.1:${hub.port}`, { headers: { 'x-hub-token': 't' } });
    await new Promise((res, rej) => { ws.once('open', res); ws.once('error', rej); });
    ws.send(JSON.stringify({ t: 'hello', want: 'snapshot' }));
    const reply = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('3 秒没等到 chatHistory')), 3000);
      ws.on('message', (raw) => {
        const m = JSON.parse(raw.toString());
        if (m.t === 'chatHistory') { clearTimeout(timer); resolve(m); }
      });
      ws.send(JSON.stringify({ t: 'fetchChatHistory', rid: 'r-hist', session: 'desktop', limit: 60 }));
    });
    ok(reply.rid === 'r-hist', 'rid 应原样带回');
    ok(Array.isArray(reply.entries) && reply.entries.length === 3, `应 3 条，实际 ${reply.entries?.length}`);
    ok(reply.entries[0].text === '在吗', '内容不对');
  });
} finally {
  try { ws?.close(); } catch { /* 已关 */ }
  try { await hub?.shutdown(0, 'test'); } catch { /* 已退 */ }
  await rm(tmp, { recursive: true, force: true }).catch(() => {});
  const failed = results.filter((r) => !r.ok);
  for (const r of results) console.log(`${r.ok ? '✅' : '❌'} ${r.name}`);
  for (const r of failed) console.log(`\n${r.name}\n${r.error}\n`);
  console.log(`\n${results.length - failed.length}/${results.length} 通过`);
  process.exit(failed.length ? 1 : 0);
}
