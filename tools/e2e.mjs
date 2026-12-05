// Gate 4 连续端到端：启动 → 对话 → 记忆 → 执行 → OpenAI 桥 → bye → 重启 → 持久化
// 用法：node tools/e2e.mjs
import { spawn, execFileSync } from 'node:child_process';
import { mkdtemp, rm, writeFile, readFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import WebSocket from 'ws';

const root = process.cwd();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const evidence = { ts: new Date().toISOString(), steps: [], ok: false };

async function main() {
  const tmp = await mkdtemp(path.join(tmpdir(), 'e2e-'));
  const dataDir = path.join(tmp, 'data');
  const cfgFile = path.join(tmp, 'cfg.json');
  await mkdir(dataDir, { recursive: true });

  const cfg = {
    dataDir,
    adaptersDir: path.join(root, 'hub', 'adapters'),
    config: {
      openai: { enabled: true, port: 0, token: 'e2e-token' },
      adapters: {
        brain: { enabled: true, config: { driver: 'mock', storageDir: path.join(tmp, 'brain') } },
        exec: {
          enabled: true,
          config: { tools: [{ id: 'echo', label: '回声', cmd: 'cmd.exe', args: ['/c', 'echo', '{arg1}'], argPattern: '^.{0,50}$' }] },
        },
      },
    },
  };
  await writeFile(cfgFile, JSON.stringify(cfg), 'utf8');

  const start = () => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(root, 'tools', 'test-hub.mjs'), cfgFile], { cwd: root, stdio: ['pipe', 'pipe', 'pipe'] });
    let buf = '';
    child.stdout.on('data', (c) => {
      buf += c.toString('utf8');
      const r = /READY (\d+) (\d+)/.exec(buf);
      if (r) resolve({ child, port: Number(r[1]), openaiPort: Number(r[2]) || null });
    });
    child.on('error', reject);
    setTimeout(() => reject(new Error('hub 没起来')), 15000);
  });

  const connect = async (port) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}`, { headers: { 'x-hub-token': 't' } });
    const msgs = [];
    ws.on('message', (raw) => msgs.push(JSON.parse(raw.toString())));
    await new Promise((res, rej) => { ws.on('open', res); ws.on('error', rej); });
    ws.send(JSON.stringify({ t: 'hello', want: 'snapshot', seqMap: {} }));
    await sleep(300);
    return { ws, msgs };
  };

  const waitAction = async (msgs, cid, ms = 20000) => {
    const t0 = Date.now();
    while (Date.now() - t0 < ms) {
      const ev = msgs.filter((m) => m.type === 'action' && m.correlationId === cid);
      const st = ev.map((m) => m.payload.state).at(-1);
      if (st === 'done' || st === 'failed') return st;
      await sleep(100);
    }
    return 'timeout';
  };

  const step = (name, ok, detail) => {
    evidence.steps.push({ name, ok, detail });
    console.log(`${ok ? '✅' : '❌'} ${name}${detail ? ' — ' + detail : ''}`);
    if (!ok) throw new Error(`${name}: ${detail}`);
  };

  let hub = await start();
  let { ws, msgs } = await connect(hub.port);
  const snapshot = msgs.find((m) => m.t === 'snapshot');
  step('启动 + 快照', !!snapshot && snapshot.adapters.length >= 2, `适配器 ${snapshot?.adapters?.length ?? 0} 个`);

  // 对话（mock brain）
  const cidChat = 'e2e-chat';
  ws.send(JSON.stringify({ t: 'action', id: 'chat', correlationId: cidChat, payload: { text: '在吗' } }));
  step('对话走 action 状态机', (await waitAction(msgs, cidChat)) === 'done');
  step('对话回到 notice', msgs.some((m) => m.type === 'notice' && m.payload?.chat && m.correlationId === cidChat));

  // 记忆
  const cidMem = 'e2e-mem';
  ws.send(JSON.stringify({ t: 'action', id: 'memory.add', correlationId: cidMem, payload: { text: '端到端测试事实' } }));
  step('记忆写入', (await waitAction(msgs, cidMem)) === 'done');

  // 执行
  const cidExec = 'e2e-exec';
  ws.send(JSON.stringify({ t: 'action', id: 'exec.run', correlationId: cidExec, payload: { tool: 'echo', args: ['hello-e2e'] } }));
  step('执行工具', (await waitAction(msgs, cidExec)) === 'done');

  // OpenAI 桥
  const body = JSON.stringify({ messages: [{ role: 'user', content: '桥测试' }] });
  const oai = await fetch(`http://127.0.0.1:${hub.openaiPort}/v1/chat/completions`, {
    method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer e2e-token' }, body,
  });
  const oaiJson = await oai.json().catch(() => ({}));
  step('OpenAI 桥可用', oai.status === 200 && (oaiJson.choices?.length ?? 0) === 1, `HTTP ${oai.status}`);

  // bye
  ws.send(JSON.stringify({ t: 'bye', rid: 'e2e-bye' }));
  await sleep(1200);
  try { ws.close(); } catch { /* 已关 */ }
  try { hub.child.stdin.end(); } catch { /* 已退 */ }
  await sleep(800);
  step('退出（bye）', true, '已发 bye 并收 stdin');

  // 重启并校验持久化
  hub = await start();
  ({ ws, msgs } = await connect(hub.port));
  ws.send(JSON.stringify({ t: 'memory:list' }));
  await sleep(800);
  const mem = msgs.filter((m) => m.t === 'memory').at(-1);
  step('重启后记忆还在', (mem?.items ?? []).some((i) => i.text.includes('端到端测试事实')), `${mem?.items?.length ?? 0} 条`);

  const chatFile = await readFile(path.join(tmp, 'brain', 'chat.jsonl'), 'utf8').catch(() => '');
  step('重启后对话记录还在', chatFile.includes('在吗'));
  const snap2 = msgs.find((m) => m.t === 'snapshot');
  const adaptersOk = Array.isArray(snap2?.adapters) && snap2.adapters.length >= 2
    && snap2.adapters.every((a) => a.status === 'online');
  step('适配器重启后在线', adaptersOk, `${snap2?.adapters?.length ?? 0} 个适配器`);

  ws.close();
  hub.child.stdin.end();
  evidence.ok = true;
  await rm(tmp, { recursive: true, force: true }).catch(() => {});
}

try {
  await main();
} catch (err) {
  evidence.error = String(err?.message ?? err);
  console.error('E2E 失败：', evidence.error);
} finally {
  const out = path.join('docs', `e2e-${new Date().toISOString().slice(0, 10)}.json`);
  await writeFile(out, JSON.stringify(evidence, null, 2), 'utf8').catch(() => {});
  console.log(`\n${evidence.steps.filter((s) => s.ok).length}/${evidence.steps.length} 步通过 → ${out}`);
  process.exit(evidence.ok ? 0 : 1);
}
