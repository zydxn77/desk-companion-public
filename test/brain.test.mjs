// brain 测试：mock driver 验通路；LIVE=1 时用真 DeepSeek 说一句
//
//   node test/brain.test.mjs
//   $env:LIVE='1'; node test/brain.test.mjs
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import WebSocket from 'ws';
import { createHub } from '../hub/index.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
async function check(name, fn) {
  try { await fn(); results.push({ ok: true, name }); }
  catch (err) { results.push({ ok: false, name, error: String(err?.stack ?? err) }); }
}
const ok = (c, w) => { if (!c) throw new Error(w); };

const tmpRoot = await mkdtemp(path.join(tmpdir(), 'brain-test-'));
const LIVE = process.env.LIVE === '1';
const KEY_FILE = 'I:\\dafeiyu\\private\\deepseek-key.txt';

let hub = null;
let ws = null;
const msgs = [];

try {
  hub = await createHub({
    dataDir: path.join(tmpRoot, 'data'),
    adaptersDir: path.resolve('hub/adapters'),
    port: 0,
    token: 't',
    skipLock: true,
    exitOnShutdown: false,
    config: {
      adapters: {
        brain: {
          enabled: true,
          config: LIVE
            ? { driver: 'openai-compat', apiKeyFile: KEY_FILE, model: 'deepseek-chat', storageDir: path.join(tmpRoot, 'brain'), historyLimit: 6 }
            : { driver: 'mock', storageDir: path.join(tmpRoot, 'brain'), historyLimit: 6 },
        },
      },
    },
  });

  ws = new WebSocket(`ws://127.0.0.1:${hub.port}`, { headers: { 'x-hub-token': 't' } });
  ws.on('message', (raw) => msgs.push(JSON.parse(raw.toString())));
  await new Promise((res, rej) => { ws.on('open', res); ws.on('error', rej); });
  ws.send(JSON.stringify({ t: 'hello', want: 'snapshot', seqMap: {} }));
  await sleep(300);

  await check('启动后：信息卡「大脑」那格是开的', async () => {
    const snap = msgs.find((m) => m.t === 'snapshot');
    const brain = snap.state.brain.metric.find((r) => r.value.id === 'brain');
    ok(brain, '应有 brain 指标');
    ok(brain.value.level === 'ok', `应 ok，实际 ${brain.value.level}`);
  });

  await check('chat：回一条 notice{chat:true}，correlationId 对得上', async () => {
    ws.send(JSON.stringify({ t: 'action', id: 'chat', correlationId: 'q1', payload: { text: LIVE ? '用一句话说明你在。' : '在吗' } }));
    for (let i = 0; i < (LIVE ? 120 : 20); i++) {
      if (msgs.some((m) => m.type === 'notice' && m.correlationId === 'q1')) break;
      await sleep(250);
    }
    const reply = msgs.find((m) => m.type === 'notice' && m.correlationId === 'q1');
    ok(reply, '应有回话');
    ok(reply.payload.chat === true, 'notice 应带 chat:true');
    ok(reply.payload.text && reply.payload.text.length > 0, '应有文字');
    console.log(`   回话：${reply.payload.text.slice(0, 80)}`);
    const done = msgs.find((m) => m.type === 'action' && m.correlationId === 'q1' && m.payload.state === 'done');
    ok(done, '动作应以 done 收尾');
  });

  await check('历史落盘：chat.jsonl 里有一问一答', async () => {
    const raw = await readFile(path.join(tmpRoot, 'brain', 'chat.jsonl'), 'utf8');
    const lines = raw.trim().split('\n').map((l) => JSON.parse(l));
    ok(lines.some((l) => l.role === 'user'), '应有 user 行');
    ok(lines.some((l) => l.role === 'assistant'), '应有 assistant 行');
  });

  await check('空文本被拒', async () => {
    ws.send(JSON.stringify({ t: 'action', id: 'chat', correlationId: 'q2', payload: {} }));
    await sleep(400);
    const failed = msgs.find((m) => m.type === 'action' && m.correlationId === 'q2' && m.payload.state === 'failed');
    ok(failed, '空文本应 failed');
  });
} finally {
  const failed = results.filter((r) => !r.ok);
  for (const r of results) console.log(`${r.ok ? '✅' : '❌'} ${r.name}`);
  for (const r of failed) console.log(`\n${r.name}\n${r.error}\n`);
  console.log(`\n${results.length - failed.length}/${results.length} 通过`);
  try { ws?.close(); } catch {}
  try { await hub?.shutdown(0, 'test'); } catch {}
  await rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
  process.exit(failed.length ? 1 : 0);
}
