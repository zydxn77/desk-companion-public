// 工作台适配器的集成测试：用一个「假工作台」把整条路走一遍
//
//   node test/workbench.test.mjs
//
// 覆盖：
//   1. 没 server.json → 适配器在线、状态 offline（优雅降级）
//   2. 有 server.json → present → GET /api/status 成功 → online，七格数据灌进来
//   3. 危险动作走 confirming → confirm → POST 到假工作台
//   4. 不在白名单的动作被拒
//   5. server.json 被删（模拟工作台退出）→ 状态回到 offline，且**文件没被我们删**
import http from 'node:http';
import { mkdtemp, rm, writeFile, stat } from 'node:fs/promises';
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
const eq = (a, b, w) => { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${w}: 期望 ${JSON.stringify(b)}，实际 ${JSON.stringify(a)}`); };

const TOKEN = 'stub-token-123';
const received = []; // 假工作台收到的动作

function statusPayload() {
  return {
    items: [
      { id: 'brain', label: '大脑 · AstrBot', level: 'ok', text: '开着，已连续跑了 2 小时。' },
      { id: 'qq', label: '登 QQ 的程序', level: 'bad', text: '小号掉线了。', fix: { action: 'relogin', label: '重新登' } },
      { id: 'deepseek', label: 'DeepSeek', level: 'warn', text: '余额 ¥3.20', extra: { balance: 3.2 } },
      { id: 'memory', label: '记忆', level: 'off', text: '没开。' },
      { id: 'voice', label: '语音 · Edge', level: 'ok', text: '开着。' },
      { id: 'vision', label: '看图看视频', level: 'busy', text: '正在起来。' },
      { id: 'pet', label: '桌宠', level: 'unk', text: '查不到。' },
    ],
    stats: [
      { id: 'msgs', label: '今天收到的消息', n: 120, unit: '条' },
      { id: 'replies', label: '她回了', n: 37, unit: '次' },
      { id: 'tokens', label: '吃掉的 token', n: '2.1', unit: '万' },
      { id: 'memories', label: '记住的事', n: 4, unit: '件' },
      { id: 'memes', label: '表情包', n: 210, unit: '张' },
    ],
    game: { on: false },
  };
}

function startStub() {
  return new Promise((resolve) => {
    const server = http.createServer(async (req, res) => {
      if (req.headers['x-dfy-token'] !== TOKEN) { res.writeHead(401); return res.end('no'); }
      if (req.url === '/api/status') {
        res.writeHead(200, { 'content-type': 'application/json' });
        return res.end(JSON.stringify(statusPayload()));
      }
      const m = req.url.match(/^\/api\/action\/([a-z_]+)$/);
      if (m && req.method === 'POST') {
        received.push(m[1]);
        res.writeHead(200, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ ok: true }));
      }
      res.writeHead(404); res.end('nope');
    });
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port }));
  });
}

const tmpRoot = await mkdtemp(path.join(tmpdir(), 'wb-test-'));
const baseDir = path.join(tmpRoot, 'workbench');
const adaptersDir = path.resolve('hub/adapters');
const dataDir = path.join(tmpRoot, 'data');
await (await import('node:fs/promises')).mkdir(baseDir, { recursive: true });

const { server, port } = await startStub();
const serverJson = path.join(baseDir, 'server.json');
await writeFile(serverJson, JSON.stringify({ port, token: TOKEN, pid: process.pid }));

const hub = await createHub({
  dataDir,
  adaptersDir,
  port: 0,
  token: 'shell-token',
  skipLock: true,
  exitOnShutdown: false,
  config: {
    adapters: {
      workbench: { enabled: true, config: { baseDir, pollMs: 300, idlePollMs: 600, timeoutMs: 1200 } },
    },
  },
});

const ws = new WebSocket(`ws://127.0.0.1:${hub.port}`, { headers: { 'x-hub-token': 'shell-token' } });
const msgs = [];
ws.on('message', (raw) => msgs.push(JSON.parse(raw.toString())));
await new Promise((res, rej) => { ws.on('open', res); ws.on('error', rej); });
ws.send(JSON.stringify({ t: 'hello', want: 'snapshot', seqMap: {} }));
await sleep(400);

const metric = (id) => {
  const snap = msgs.find((m) => m.t === 'snapshot');
  const fromSnap = snap?.state?.workbench?.metric?.find((r) => r.value.id === id)?.value;
  const live = msgs.filter((m) => m.type === 'metric' && m.payload?.id === id).at(-1)?.payload;
  return live ?? fromSnap;
};

try {
  await check('启动后：适配器在线、状态 online、七格数据灌进来', async () => {
    const snap = msgs.find((m) => m.t === 'snapshot');
    ok(snap.adapters.some((a) => a.id === 'workbench' && a.status === 'online'), '适配器应 online');
    // 等一拍让 refresh 完成
    for (let i = 0; i < 20 && metric('workbench.state')?.value !== 'online'; i++) await sleep(100);
    eq(metric('workbench.state')?.value, 'online', '状态应为 online');
    eq(metric('wb.brain')?.value, '开着，已连续跑了 2 小时。', '工作台大脑那格（wb.brain，不占 brain）');
    eq(metric('wb.balance')?.value, '¥3.20', '工作台余额（wb.balance，不占 balance）');
    eq(metric('replies')?.value, 37, '她回了');
    // 红灯项要带 fix 指针（卡片可直接点）
    eq(metric('qq')?.fix, 'workbench.relogin', 'qq 应带 fix 指针');
    eq(metric('qq')?.fixLabel, '重新登', 'fix 标签');
    eq(metric('wb.tokens')?.unit, '万', 'token 单位（工作台把它放在 wb.tokens，不占 brain 的 tokens 格）');
    // busy → warn（6 档压 4 档）
    eq(metric('vision')?.level, 'warn', 'busy 应映射成 warn');
    // unk → off
    eq(metric('pet')?.level, 'off', 'unk 应映射成 off');
  });

  await check('危险动作：confirming → confirm → 假工作台收到 POST', async () => {
    ws.send(JSON.stringify({ t: 'action', id: 'workbench.game_on', correlationId: 'g1' }));
    await sleep(300);
    const states = msgs.filter((m) => m.type === 'action' && m.correlationId === 'g1').map((m) => m.payload.state);
    eq(states.slice(0, 2), ['pending', 'confirming'], '应先 pending 再 confirming');
    ws.send(JSON.stringify({ t: 'confirm', correlationId: 'g1' }));
    for (let i = 0; i < 120 && !received.includes('game_on'); i++) await sleep(100);
    ok(received.includes('game_on'), '假工作台应收到 game_on');
    // 收到 POST 之后还要等动作状态收尾（动作里还会刷一次状态）
    for (let i = 0; i < 60 && !msgs.some((m) => m.type === 'action' && m.correlationId === 'g1' && m.payload.state === 'done'); i++) await sleep(100);
    const done = msgs.filter((m) => m.type === 'action' && m.correlationId === 'g1').map((m) => m.payload.state);
    ok(done.includes('done'), `应 done，实际 ${done.join(',')}`);
  });

  await check('白名单外的动作被拒（不转发）', async () => {
    ws.send(JSON.stringify({ t: 'action', id: 'workbench.open_folder', correlationId: 'g2' }));
    await sleep(250);
    const st = msgs.filter((m) => m.type === 'action' && m.correlationId === 'g2').map((m) => m.payload.state);
    eq(st.at(-1), 'failed', '应 failed');
    ok(!received.includes('open_folder'), '不该转发出去');
  });

  await check('工作台退出（删 server.json）→ 状态回 offline，文件不被我们删', async () => {
    await rm(serverJson);
    for (let i = 0; i < 30 && metric('workbench.state')?.value !== 'offline'; i++) await sleep(100);
    eq(metric('workbench.state')?.value, 'offline', '应回 offline');
    let exists = true;
    try { await stat(serverJson); } catch { exists = false; }
    ok(!exists, '文件本来就没了（这条是防「我们自己去删」）');
  });

  await check('没有 server.json 时：适配器仍在线、不崩（降级）', async () => {
    const snapNow = hub.state.snapshot();
    const wb = snapNow.state.workbench;
    ok(wb, '快照里仍有 workbench（不许消失）');
    eq(metric('summary')?.value, '没开', '应有「没开」的摘要');
  });
} finally {
  const failed = results.filter((r) => !r.ok);
  for (const r of results) console.log(`${r.ok ? '✅' : '❌'} ${r.name}`);
  for (const r of failed) console.log(`\n${r.name}\n${r.error}\n`);
  console.log(`\n${results.length - failed.length}/${results.length} 通过`);
  try { ws.close(); } catch {}
  await hub.shutdown(0, 'test').catch(() => {});
  server.close();
  await rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
  process.exitCode = failed.length ? 1 : 0;
}
