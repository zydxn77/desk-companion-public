// V2 补丁测试：会话隔离 / 记忆反思 / 动作幂等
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

// 假 LLM：反思请求返回事实数组，其余返回一句话
const stub = http.createServer(async (req, res) => {
  let body = '';
  for await (const c of req) body += c;
  const parsed = JSON.parse(body || '{}');
  const sys = String(parsed.messages?.[0]?.content ?? '');
  const content = sys.includes('提炼') ? '["阿锦每月 4 日还交通卡"]' : '嗯，在。';
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content } }] }));
});
await new Promise((r) => stub.listen(0, '127.0.0.1', r));
const stubPort = stub.address().port;

const tmpRoot = await mkdtemp(path.join(tmpdir(), 'v2-test-'));
let hub = null;

try {
  const dataDir = path.join(tmpRoot, 'data');
  const storage = path.join(tmpRoot, 'brain');
  hub = await createHub({
    dataDir,
    adaptersDir: path.resolve('hub/adapters'),
    port: 0,
    token: 't',
    skipLock: true,
    exitOnShutdown: false,
    config: {
      adapters: {
        brain: {
          enabled: true,
          config: {
            driver: 'openai-compat',
            baseUrl: `http://127.0.0.1:${stubPort}`,
            model: 'x',
            storageDir: storage,
            reflectEvery: 2,
            historyLimit: 10,
          },
        },
      },
    },
  });

  await check('会话隔离：桌面与两个 QQ 会话各自一条历史', async () => {
    await hub.registry.askBrain('桌面第一句', { channel: 'desktop', session: 'desktop' });
    await hub.registry.askBrain('QQ一第一句', { channel: 'qq', session: 'qq:1' });
    await hub.registry.askBrain('QQ二第一句', { channel: 'qq', session: 'qq:2' });
    const sessions = hub.registry.get('brain').instance._sessions;
    ok(sessions.has('desktop') && sessions.has('qq:1') && sessions.has('qq:2'), '三个会话都要在');
    ok(sessions.get('qq:1').length === 2, `qq:1 应有 2 条，实际 ${sessions.get('qq:1').length}`);
    ok(!sessions.get('qq:1').some((m) => m.text === 'QQ二第一句'), 'qq:1 里不能出现 qq:2 的话');
  });

  await check('记忆反思：每 2 轮压成事实（写进 facts.jsonl）', async () => {
    await hub.registry.askBrain('记一下：我哪天还交通卡来着', { channel: 'qq', session: 'qq:1' });
    await hub.registry.askBrain('就这个，别忘', { channel: 'qq', session: 'qq:1' });
    // 反思是后台跑的，等一会儿
    await new Promise((r) => setTimeout(r, 1200));
    const raw = await readFile(path.join(storage, 'memory.jsonl'), 'utf8').catch(() => '');
    ok(raw.includes('交通卡'), `memory.jsonl 应有反思结果，实际：${raw.slice(0, 120)}`);
  });

  await check('动作幂等：同号重复提交被拒', async () => {
    const first = await hub.actions.request({ id: 'memory.add', payload: { text: '幂等测试' }, correlationId: 'cid-1', origin: 'shell' });
    ok(first.state === 'done', `第一次应 done，实际 ${first.state}`);
    let err1 = null;
    try { await hub.actions.request({ id: 'memory.add', payload: { text: '幂等测试' }, correlationId: 'cid-1', origin: 'shell' }); }
    catch (e) { err1 = e; }
    ok(err1 && /已经结束|已在飞行/.test(err1.message), `重复应被拒，实际 ${err1?.message}`);

    let err2 = null;
    try { await hub.actions.request({ id: 'memory.add', payload: { text: '换了内容' }, correlationId: 'cid-1', origin: 'shell' }); }
    catch (e) { err2 = e; }
    ok(err2, '同号不同内容也要拒');
  });

  await check('动作记录落盘：accepted 与终态都在 actions.jsonl', async () => {
    const raw = await readFile(path.join(dataDir, 'actions.jsonl'), 'utf8');
    ok(raw.includes('"accepted"'), '应有 accepted');
    ok(raw.includes('"done"'), '应有 done');
    ok(raw.includes('cid-1'), '应记到 correlationId');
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
