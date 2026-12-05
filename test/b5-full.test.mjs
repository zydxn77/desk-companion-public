// B5 完整版测试：演化队列（并发/限速/熔断/有界）+ 主备切换（只换可重试错误）+ 对话不被演化拖住
import http from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createEvolutionQueue } from '../hub/model/queue.js';
import { createFailoverProvider, RETRYABLE } from '../hub/model/failover.js';
import { createHub } from '../hub/index.js';

const results = [];
async function check(name, fn) {
  try { await fn(); results.push({ ok: true, name }); }
  catch (err) { results.push({ ok: false, name, error: String(err?.stack ?? err) }); }
}
const ok = (c, w) => { if (!c) throw new Error(w); };
const eq = (a, b, w) => { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${w ?? ''} 期望 ${JSON.stringify(b)}，实际 ${JSON.stringify(a)}`); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const tmp = await mkdtemp(path.join(tmpdir(), 'b5full-'));

class FakeProvider {
  constructor(name, mode = 'ok') { this.name = name; this.mode = mode; this.calls = 0; }
  async complete() {
    this.calls += 1;
    if (this.mode === 'ok') return { text: `from ${this.name}` };
    const err = new Error(`${this.mode} from ${this.name}`);
    err.kind = this.mode;
    throw err;
  }
}

try {
  await check('队列：并发 1、限速间隔、有界（丢最旧）', async () => {
    const q = createEvolutionQueue({ minIntervalMs: 20, maxQueue: 2 });
    let active = 0;
    let peak = 0;
    const starts = [];
    const job = async () => {
      active += 1; peak = Math.max(peak, active);
      starts.push(Date.now());
      await sleep(10);
      active -= 1;
    };
    q.enqueue(job, { label: 'j1' });
    q.enqueue(job, { label: 'j2' });
    await sleep(200);
    eq(peak, 1, '同一时刻只能跑一个');
    eq(starts.length, 2, '两个任务都该跑完');
    ok(starts[1] - starts[0] >= 18, `两次开始之间至少隔 20ms，实际 ${starts[1] - starts[0]}ms`);
    // 有界：maxQueue=2 时塞 4 个只留 2 个
    const q2 = createEvolutionQueue({ minIntervalMs: 5000, maxQueue: 2 });
    for (const l of ['a', 'b', 'c', 'd']) q2.enqueue(async () => {}, { label: l });
    eq(q2.status().queued, 2, '队列上限 2');
    ok(q2.status().dropped >= 1, `超出上限要丢，实际丢 ${q2.status().dropped}`);
  });

  await check('队列：连续失败 3 次开熔断，冷却期内直接丢、不阻塞', async () => {
    let clock = 1_000;
    const q = createEvolutionQueue({ minIntervalMs: 0, maxFailures: 3, cooldownMs: 10_000, now: () => clock });
    for (let i = 0; i < 3; i++) {
      q.enqueue(async () => { throw new Error('boom'); }, { label: `f${i}` });
      await sleep(15);
      clock += 10;
    }
    eq(q.status().failures, 3);
    eq(q.status().breakerOpen, true, '三次失败应打开熔断');
    const r = q.enqueue(async () => {}, { label: 'during' });
    eq(r.queued, undefined);
    eq(r.reason, 'breaker_open');
    // 冷却过后能恢复
    clock += 10_001;
    const r2 = q.enqueue(async () => {}, { label: 'after' });
    ok(r2.queued, '冷却过后应重新接受任务');
  });

  await check('主备切换：主线 5xx → 换备用；全挂抛最后一个', async () => {
    const primary = new FakeProvider('primary', 'model_unavailable');
    const backup = new FakeProvider('backup', 'ok');
    const fo = createFailoverProvider({ providers: [primary, backup] });
    const out = await fo.complete({ messages: [] });
    eq(out.text, 'from backup');
    eq(primary.calls, 1);
    eq(backup.calls, 1);
    ok(RETRYABLE.has('timeout') && RETRYABLE.has('network'));

    const a = new FakeProvider('a', 'network');
    const b = new FakeProvider('b', 'timeout');
    let err = null;
    try { await createFailoverProvider({ providers: [a, b] }).complete({ messages: [] }); } catch (e) { err = e; }
    ok(err && err.kind === 'timeout', `应抛最后一个错误，实际 ${err?.kind}`);
  });

  await check('主备切换：auth 不换线（密钥错了要吵，不许悄悄换）', async () => {
    const primary = new FakeProvider('primary', 'auth');
    const backup = new FakeProvider('backup', 'ok');
    let err = null;
    try { await createFailoverProvider({ providers: [primary, backup] }).complete({ messages: [] }); } catch (e) { err = e; }
    eq(err?.kind, 'auth');
    eq(backup.calls, 0, '不该换到备用');
  });

  await check('真机：备用线路兜底（主线用坏端口）', async () => {
    const stub = http.createServer(async (req, res) => {
      for await (const _ of req) { /* 吃掉 body */ }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: '备用线路在。' } }], usage: { total_tokens: 8 } }));
    });
    await new Promise((r) => stub.listen(0, '127.0.0.1', r));
    const hub = await createHub({
      dataDir: path.join(tmp, 'data'),
      adaptersDir: path.resolve('hub/adapters'),
      port: 0, token: 't', skipLock: true, exitOnShutdown: false,
      config: {
        adapters: {
          brain: {
            enabled: true,
            config: {
              driver: 'openai-compat',
              baseUrl: 'http://127.0.0.1:9/v1',     // 坏端口 → network
              model: 'x',
              noKey: true,
              storageDir: path.join(tmp, 'brain'),
              timeoutMs: 5000,              fallbacks: [{ baseUrl: `http://127.0.0.1:${stub.address().port}/v1`, model: 'x', apiKey: 'k' }],
            },
          },
        },
      },
    });
    try {
      const r = await hub.registry.askBrain('在吗', { channel: 'desktop', session: 'desktop' });
      ok(r.includes('备用线路'), `应走备用线路，实际：${r}`);
    } finally {
      await hub.shutdown(0, 'test').catch(() => {});
      stub.close();
    }
  });

  await check('对话优先：演化任务排进队列，对话不等它', async () => {
    const stub = http.createServer(async (req, res) => {
      for await (const _ of req) { /* 吃掉 */ }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: '嗯。' } }], usage: { total_tokens: 3 } }));
    });
    await new Promise((r) => stub.listen(0, '127.0.0.1', r));
    const hub = await createHub({
      dataDir: path.join(tmp, 'data2'),
      adaptersDir: path.resolve('hub/adapters'),
      port: 0, token: 't', skipLock: true, exitOnShutdown: false,
      config: {
        adapters: {
          brain: {
            enabled: true,
            config: {
              driver: 'openai-compat', baseUrl: `http://127.0.0.1:${stub.address().port}/v1`, model: 'x', noKey: true,
              storageDir: path.join(tmp, 'brain2'), timeoutMs: 5000,
              evolutionQueue: { minIntervalMs: 10_000 },
            },
          },
        },
      },
    });
    try {
      const brain = hub.registry.get('brain').instance;
      const t0 = Date.now();
      brain._enqueueEvolution(async () => { await sleep(800); }, 'slow-evolution');
      const reply = await hub.registry.askBrain('在吗', { channel: 'desktop', session: 'desktop' });
      ok(reply.includes('嗯'), '对话要正常回');
      ok(Date.now() - t0 < 700, `对话不该等演化（用了 ${Date.now() - t0}ms）`);
      const st = brain.evolutionStatus();
      ok(st, '应有队列状态');
      ok(st.running || st.queued >= 1 || st.done >= 1, '演化任务应在跑/排队');
    } finally {
      await hub.shutdown(0, 'test').catch(() => {});
      stub.close();
    }
  });
} finally {
  await rm(tmp, { recursive: true, force: true }).catch(() => {});
  const failed = results.filter((r) => !r.ok);
  for (const r of results) console.log(`${r.ok ? '✅' : '❌'} ${r.name}`);
  for (const r of failed) console.log(`\n${r.name}\n${r.error}\n`);
  console.log(`\n${results.length - failed.length}/${results.length} 通过`);
  process.exit(failed.length ? 1 : 0);
}
