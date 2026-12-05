// 工具执行测试：白名单 / 危险确认 / 参数模式 / origin / 审计
import http from 'node:http';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createHub } from '../hub/index.js';

const results = [];
async function check(name, fn) {
  try { await fn(); results.push({ ok: true, name }); }
  catch (err) { results.push({ ok: false, name, error: String(err?.stack ?? err) }); }
}
const ok = (c, w) => { if (!c) throw new Error(w); };

const stub = http.createServer(async (req, res) => {
  let body = '';
  for await (const c of req) body += c;
  const parsed = JSON.parse(body || '{}');
  const lastUser = [...(parsed.messages ?? [])].reverse().find((m) => m.role === 'user')?.content ?? '';
  let content = '嗯。';
  if (lastUser.includes('跑一下')) content = '我跑一下。\n[[run:echo|hello]]';
  if (lastUser.includes('删掉')) content = '要删吗？\n[[run:rm|危险目标]]';
  // T2.4（工具结果回灌）：带着「【回声 的结果】」这一轮，真模型会按结果作答。
  // 这里也照做 —— 否则回灌那轮会原样再喊一次 [[run:]]，测的就不是回灌了。
  const toolResult = (parsed.messages ?? [])
    .filter((m) => m.role === 'system')
    .map((m) => String(m.content ?? ''))
    .find((c) => c.includes('【回声 的结果】'));
  if (toolResult) content = `跑完了：${toolResult.includes('hello') ? 'hello' : '(没内容)'}`;
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content } }] }));
});
await new Promise((r) => stub.listen(0, '127.0.0.1', r));
const stubPort = stub.address().port;

const tmpRoot = await mkdtemp(path.join(tmpdir(), 'tools-test-'));
let hub = null;

try {
  hub = await createHub({
    dataDir: path.join(tmpRoot, 'data'),
    adaptersDir: path.resolve('hub/adapters'),
    port: 0, token: 't', skipLock: true, exitOnShutdown: false,
    config: {
      adapters: {
        brain: { enabled: true, config: { driver: 'openai-compat', baseUrl: `http://127.0.0.1:${stubPort}`, model: 'x', storageDir: path.join(tmpRoot, 'brain') } },
        exec: {
          enabled: true,
          config: {
            tools: [
              { id: 'echo', label: '回声', cmd: 'cmd.exe', args: ['/c', 'echo', '{arg1}'], argPattern: '^.{0,50}$', desc: '把参数打回来' },
              { id: 'rm', label: '危险示例', cmd: 'cmd.exe', args: ['/c', 'echo', 'danger-{arg1}'], danger: true, argPattern: '^.{0,50}$' },
              { id: 'digits', label: '只收数字', cmd: 'cmd.exe', args: ['/c', 'echo', '{arg1}'], argPattern: '^[0-9]+$' },
              // GBK 输出（中文 Windows 的 powershell/cmd 默认编码）
              { id: 'gbk', label: 'GBK 输出', cmd: process.execPath, args: ['-e', 'process.stdout.write(Buffer.from([0xD6,0xD0,0xCE,0xC4]))'], allowAnyArgs: true },
            ],
          },
        },
      },
    },
  });
  await new Promise((r) => setTimeout(r, 600));

  await check('普通工具：模型输出 [[run:]] → 真执行并把结果带回来', async () => {
    const reply = await hub.registry.askBrain('跑一下', { channel: 'desktop', session: 'desktop' });
    // T2.4 起，执行结果会回灌给模型再答一轮 —— 所以断言「结果进了回答」，
    // 而不是断言那句拼接过的「（已执行 …）」还在（它现在只是回灌失败时的退路）。
    ok(reply.includes('hello'), `回答应带上工具输出，实际：${reply}`);
    ok(!reply.includes('[[run:'), `回灌那一轮不许再留工具标记，实际：${reply}`);
  });

  await check('危险工具：先要确认，不直接执行', async () => {
    const reply = await hub.registry.askBrain('把那个删掉', { channel: 'desktop', session: 'desktop' });
    ok(reply.includes('确认'), `应要求确认，实际：${reply}`);
    ok(!reply.includes('已执行'), '不该直接执行');
  });

  await check('回「确认」之后才真的跑', async () => {
    const reply = await hub.registry.askBrain('确认', { channel: 'desktop', session: 'desktop' });
    ok(reply.includes('执行完了'), `应执行完成，实际：${reply}`);
    ok(reply.includes('danger-'), `应带工具输出，实际：${reply}`);
  });

  await check('白名单外工具被拒（不执行）', async () => {
    const r = await hub.actions.execTool('nope', []).catch((e) => ({ state: 'failed', error: String(e.message) }));
    ok(r.state !== 'done', '应失败');
  });

  await check('参数不符合 argPattern 时拒绝执行', async () => {
    const bad = await hub.actions.execTool('digits', ['../etc/passwd']);
    ok(bad.state !== 'done', '应被参数模式拒绝');
    const good = await hub.actions.execTool('digits', ['123']);
    ok(good.state === 'done', '合规参数应放行');
  });

  await check('set-volume 只接受 0-100（线上配置，999 被拒）', async () => {
    const cfg = JSON.parse(await readFile(path.resolve('config/hub.json'), 'utf8'));
    const tool = (cfg.adapters.exec.config.tools ?? []).find((t) => t.id === 'set-volume');
    ok(tool, 'config/hub.json 里应有 set-volume 工具');
    const re = new RegExp(tool.argPattern);
    for (const bad of ['999', '-1', '1000', '7.5', 'abc']) ok(!re.test(bad), `应拒绝 ${bad}`);
    for (const good of ['0', '1', '50', '99', '100']) ok(re.test(good), `应接受 ${good}`);
  });

  await check('GBK 输出按 GBK 解（不再是一串 ◆）', async () => {
    const r = await hub.actions.execTool('gbk', []);
    ok(r.state === 'done', `应执行成功，实际 ${r.state} ${r.error ?? ''}`);
    ok(r.result?.stdout === '中文', `应解出「中文」，实际「${r.result?.stdout}」`);
  });

  await check('伪造 origin 被拒', async () => {
    let err = null;
    try {
      await hub.actions.request({ id: 'exec.run', target: 'exec', payload: { tool: 'echo', args: ['x'] }, correlationId: 'evil-1', origin: 'admin' });
    } catch (e) { err = e; }
    ok(err && /非法 origin/.test(err.message), '应拒绝非法 origin，实际 ' + (err?.message ?? '没报错'));
  });

  await check('Gate 2：壳通道发 exec.run 也不能绕过危险确认（2026-11-13 复核）', async () => {
    // 模拟 hub/gateway.js 的 #onActionRequest：不透传 danger，origin 默认 shell
    const cid = 'shell-cid-1';
    const r = await hub.actions.request({ id: 'exec.run', payload: { tool: 'rm', args: ['危险目标'] }, correlationId: cid, origin: 'shell' });
    ok(r.state === 'confirming', `危险工具应进 confirming，实际 ${r.state}`);
    hub.actions.cancel(cid);   // 清掉 60 秒确认定时器，别把测试挂住
  });

  await check('Gate 2：LLM 工具确实进了 ActionManager（审计里 exec.run + origin=brain + 参数）', async () => {
    const raw = await readFile(path.join(tmpRoot, 'data', 'actions.jsonl'), 'utf8');
    const lines = raw.split('\n').filter(Boolean).map((l) => JSON.parse(l));
    const execs = lines.filter((l) => l.id === 'exec.run');
    ok(execs.length >= 3, `应有 exec.run 三段记录，实际 ${execs.length}`);
    ok(execs.some((l) => l.state === 'accepted'), '应有 accepted');
    ok(execs.some((l) => l.state === 'done'), '应有 done');
    const real = execs.filter((l) => l.state !== 'denied' && l.origin !== 'shell');
    ok(real.every((l) => l.origin === 'brain'), '真实执行的记录 origin 应为 brain');
    ok(execs.some((l) => l.origin === 'shell' && l.state === 'confirming'), '壳通道的 danger 工具应留下 confirming 记录');
    ok(execs.some((l) => l.params && l.params.includes('echo')), '应记参数摘要');
  });

  // V2 T2.1：resolver 签出的请求身份要真的落进审计（否则「意图 → 执行」这条链是断的）
  await check('T2.1：审计里有 requestId / idempotencyKey / intentKey，能追回是哪条意图', async () => {
    const raw = await readFile(path.join(tmpRoot, 'data', 'actions.jsonl'), 'utf8');
    const rows = raw.split('\n').filter(Boolean).map((l) => JSON.parse(l));
    const done = rows.find((r) => r.id === 'exec.run' && r.state === 'done');
    ok(done, '应有 done 的执行记录');
    ok(/^[0-9a-f-]{36}$/.test(String(done.requestId ?? '')), `requestId 应是 uuid，实际 ${done.requestId}`);
    ok(String(done.idempotencyKey ?? '').startsWith('tool:echo'), `idempotencyKey 应由意图派生，实际 ${done.idempotencyKey}`);
    ok(String(done.intentKey ?? '').startsWith('tool:echo'), `intentKey 应记下来，实际 ${done.intentKey}`);
    ok(rows.every((r) => !r.dropped || Array.isArray(r.dropped)), 'dropped 若存在应是数组');
  });
} finally {
  const failed = results.filter((r) => !r.ok);
  for (const r of results) console.log(`${r.ok ? '✅' : '❌'} ${r.name}`);
  for (const r of failed) console.log(`\n${r.name}\n${r.error}\n`);
  console.log(`\n${results.length - failed.length}/${results.length} 通过`);
  try { await hub?.shutdown(0, 'test'); } catch {}
  stub.close();
  await rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
  process.exit(failed.length ? 1 : 0);
}
