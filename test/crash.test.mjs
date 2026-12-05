// Gate 2/4：崩溃恢复 —— 执行中杀掉中枢，重启后必须标 unknown 且不自动重试
import { spawn } from 'node:child_process';
import { mkdtemp, rm, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import WebSocket from 'ws';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
async function check(name, fn) {
  try { await fn(); results.push({ ok: true, name }); }
  catch (err) { results.push({ ok: false, name, error: String(err?.stack ?? err) }); }
}
const ok = (c, w) => { if (!c) throw new Error(w); };

const root = process.cwd();
const tmpRoot = await mkdtemp(path.join(tmpdir(), 'crash-'));
const dataDir = path.join(tmpRoot, 'data');
const cfgFile = path.join(tmpRoot, 'cfg.json');

await writeFile(cfgFile, JSON.stringify({
  dataDir,
  adaptersDir: path.join(root, 'hub', 'adapters'),
  config: {
    adapters: {
      exec: {
        enabled: true,
        config: { tools: [{ id: 'slow', label: '慢工具', cmd: 'cmd.exe', args: ['/c', 'ping', '-n', '8', '127.0.0.1'] }] },
      },
    },
  },
}), 'utf8');

function startHub() {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(root, 'tools', 'test-hub.mjs'), cfgFile], {
      cwd: root,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let buf = '';
    child.stdout.on('data', (c) => {
      buf += c.toString('utf8');
      const m = /PORT (\d+)/.exec(buf);
      if (m) resolve({ child, port: Number(m[1]) });
    });
    child.on('error', reject);
    setTimeout(() => reject(new Error('中枢没起来')), 15000);
  });
}

async function connect(port) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}`, { headers: { 'x-hub-token': 't' } });
  const msgs = [];
  ws.on('message', (r) => msgs.push(JSON.parse(r.toString())));
  await new Promise((res, rej) => { ws.on('open', res); ws.on('error', rej); });
  ws.send(JSON.stringify({ t: 'hello', want: 'snapshot', seqMap: {} }));
  await sleep(300);
  return { ws, msgs };
}

let hub = null;
let hub2 = null;
let ws = null;

try {
  hub = await startHub();
  ({ ws } = await connect(hub.port));

  await check('请求一个慢动作，等它进 executing', async () => {
    const cid = 'crash-1';
    ws.send(JSON.stringify({ t: 'action', id: 'exec.run', correlationId: cid, payload: { tool: 'slow', args: [] } }));
    for (let i = 0; i < 60; i++) {
      const raw = await readFile(path.join(dataDir, 'actions.jsonl'), 'utf8').catch(() => '');
      if (raw.includes('"executing"')) return;
      await sleep(150);
    }
    throw new Error('没进 executing');
  });

  await check('执行中强杀中枢，记录停在 executing/accepted', async () => {
    hub.child.kill('SIGKILL');
    await sleep(700);
    const raw = await readFile(path.join(dataDir, 'actions.jsonl'), 'utf8');
    const lines = raw.split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((x) => x.correlationId === 'crash-1');
    const last = lines.at(-1);
    ok(['accepted', 'executing'].includes(last.state), `最后状态应为未终态，实际 ${last.state}`);
  });

  await check('重启后自动标 unknown，且没有新的 executing/done', async () => {
    const before = (await readFile(path.join(dataDir, 'actions.jsonl'), 'utf8')).split('\n').filter(Boolean).length;
    hub2 = await startHub();
    await sleep(1200);
    const raw = await readFile(path.join(dataDir, 'actions.jsonl'), 'utf8');
    const all = raw.split('\n').filter(Boolean).map((l) => JSON.parse(l));
    const appended = all.slice(before);
    ok(appended.some((l) => l.correlationId === 'crash-1' && l.state === 'unknown'), `重启后应追加 unknown，实际 ${JSON.stringify(appended)}`);
    ok(!appended.some((l) => l.state === 'executing' || l.state === 'done'), `重启后不该再有 executing/done，实际 ${JSON.stringify(appended.map((a) => a.state))}`);
  });
} finally {
  const failed = results.filter((r) => !r.ok);
  for (const r of results) console.log(`${r.ok ? '✅' : '❌'} ${r.name}`);
  for (const r of failed) console.log(`\n${r.name}\n${r.error}\n`);
  console.log(`\n${results.length - failed.length}/${results.length} 通过`);
  try { ws?.close(); } catch {}
  try { hub?.child.kill('SIGKILL'); } catch {}
  try { hub2?.child.kill('SIGKILL'); } catch {}
  await rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
  process.exit(failed.length ? 1 : 0);
}
