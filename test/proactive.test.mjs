// V2 T2.3b 契约测试：主动消息也走 ActionManager
//
// 以前 life.js 直接调 astrbotSend.send / qq.instance.sendText，绕开审计与终态
// （2026-11-14 复核 #6）。现在它走 `hub/proactiveSay` 这条动作，发送由中枢注入的 speaker 做。
//
//   node test/proactive.test.mjs
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { ActionManager } from '../hub/actions.js';
import { makeLife } from '../hub/life.js';

const results = [];
async function check(name, fn) {
  try { await fn(); results.push({ ok: true, name }); console.log(`✅ ${name}`); }
  catch (err) { results.push({ ok: false, name, error: String(err?.stack ?? err) }); console.log(`❌ ${name}\n   ${err?.message ?? err}`); }
}
const ok = (c, w) => { if (!c) throw new Error(w); };
const eq = (a, b, w) => { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${w ?? ''} 期望 ${JSON.stringify(b)}，实际 ${JSON.stringify(a)}`); };

const tmp = await mkdtemp(path.join(tmpdir(), 'proactive-test-'));
const auditFile = path.join(tmp, 'actions.jsonl');

function makeBus() {
  const events = [];
  return { events, emitFromHub: (e) => events.push(e), subscribe: () => () => {} };
}
function makeRegistry() {
  return { listTools: () => [], runTool: async () => ({ ok: true }) };
}
function makeLog() {
  const rows = [];
  const write = (level, src, msg) => rows.push({ level, src, msg });
  return { rows, write, error: write, warn: write, info: write };
}

async function readAudit() {
  const raw = await readFile(auditFile, 'utf8').catch(() => '');
  return raw.trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
}

try {
  await check('hub/proactiveSay：speaker 被调用一次，动作进审计（id + origin=hub）', async () => {
    const calls = [];
    const actions = new ActionManager({
      bus: makeBus(), registry: makeRegistry(), log: makeLog(), actionsFile: auditFile,
      speaker: { sendToQQ: async (p) => { calls.push(p); return { ok: true, via: 'qq', to: 'qq:private:1' }; } },
    });
    await actions.load();
    const r = await actions.request({
      id: 'hub/proactiveSay', target: 'hub', payload: { text: '想起你了。', target: 'qq:private:1' },
      correlationId: 'p1', origin: 'hub',
    });
    eq(r.state, 'done');
    eq(calls.length, 1);
    eq(calls[0].text, '想起你了。');
    const rows = await readAudit();
    const row = rows.find((x) => x.correlationId === 'p1' && x.state === 'done');
    ok(row, '审计里应有这条动作的 done');
    eq(row.id, 'hub/proactiveSay');
    eq(row.origin, 'hub');
  });

  await check('发送失败：动作终态 failed，失败原因落账', async () => {
    const actions = new ActionManager({
      bus: makeBus(), registry: makeRegistry(), log: makeLog(),
      actionsFile: path.join(tmp, 'actions2.jsonl'),
      speaker: { sendToQQ: async () => ({ ok: false, error: 'QQ 没连上' }) },
    });
    const r = await actions.request({
      id: 'hub/proactiveSay', target: 'hub', payload: { text: '在吗' }, correlationId: 'p2', origin: 'hub',
    });
    eq(r.state, 'failed');
    ok(/QQ 没连上/.test(String(r.error ?? '')), `应带回失败原因，实际 ${r.error}`);
  });

  await check('中枢没给 speaker：直接拒（不许静默当作发了）', async () => {
    const actions = new ActionManager({ bus: makeBus(), registry: makeRegistry(), log: makeLog(), actionsFile: path.join(tmp, 'actions3.jsonl') });
    let err = null;
    try {
      await actions.request({ id: 'hub/proactiveSay', target: 'hub', payload: { text: 'x' }, correlationId: 'p3', origin: 'hub' });
    } catch (e) { err = e; }
    ok(err && /speaker/.test(err.message), `应报没有出口，实际 ${err?.message}`);
  });

  await check('life：没有动作通道时不肯偷偷直连（只报指标，不发）', async () => {
    const sent = [];
    const life = makeLife({
      config: { enabled: true, pushToQQ: true, dailyProactiveCap: 3, minGapMinutes: 0, idleBeforeProactiveMinutes: 0, activeFrom: '00:00', activeTo: '23:59' },
      registry: {
        get: () => ({ status: 'online', instance: { sendText: (...a) => { sent.push(a); return { ok: true }; } } }),
        askBrain: async () => '嗯。',
      },
      bus: makeBus(),
      log: makeLog(),
      dataDir: path.join(tmp, 'life-noactions'),
      // 故意不给 actions（也不给 astrbotSend —— 那个参数已经删了）
    });
    await life.start();
    await life.stop?.();
    const r = await life.maybeProactive(true);
    eq(r.ok, true, '本地那句仍然算说出来了');
    eq(sent.length, 0, '不许绕过动作直接调适配器');
  });

  await check('life：pushToQQ 时走 hub/proactiveSay（不再直接调 AstrBot / qq 实例）', async () => {
    const requested = [];
    const actions = {
      async request(args) { requested.push(args); return { state: 'done', result: { via: 'qq' } }; },
    };
    const brain = { status: 'online' };
    const life = makeLife({
      config: { enabled: true, pushToQQ: true, dailyProactiveCap: 3, minGapMinutes: 0, idleBeforeProactiveMinutes: 0, activeFrom: '00:00', activeTo: '23:59' },
      registry: {
        get: (id) => (id === 'brain' ? brain : null),
        askBrain: async () => '想起你了。',
      },
      bus: makeBus(),
      log: makeLog(),
      dataDir: tmp,
    });
    life.attachActions(actions);
    await life.start();
    await life.stop?.();
    const r = await life.maybeProactive(true);
    eq(r.ok, true);
    eq(requested.length, 1, '应只发一次动作');
    eq(requested[0].id, 'hub/proactiveSay');
    eq(requested[0].origin, 'hub');
    eq(requested[0].payload.text, '想起你了。');
    ok(requested[0].correlationId, '动作要带 correlationId');
  });
} finally {
  const failed = results.filter((r) => !r.ok);
  for (const r of failed) console.log(`\n${r.name}\n${r.error}\n`);
  console.log(`\n${results.length - failed.length}/${results.length} 通过`);
  await rm(tmp, { recursive: true, force: true }).catch(() => {});
  process.exit(failed.length ? 1 : 0);
}
