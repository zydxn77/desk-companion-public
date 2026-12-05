// 主动唤醒规则（2026-12-02）：日期 / 时间 / 天气 / 便签未完成，随机挑一条按人设打招呼。
//
//   node test/proactive-greeting.test.mjs
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { makeLife } from '../hub/life.js';

const results = [];
async function check(name, fn) {
  try { await fn(); results.push({ ok: true, name }); console.log(`✅ ${name}`); }
  catch (err) { results.push({ ok: false, name, error: String(err?.stack ?? err) }); console.log(`❌ ${name}\n   ${err?.message ?? err}`); }
}
const ok = (c, w) => { if (!c) throw new Error(w); };

const tmp = await mkdtemp(path.join(tmpdir(), 'proactive-greeting-'));

function mk({ cfg = {}, memos = null, weatherText = null, rng = () => 0.5, goals = null, brainOnline = true } = {}) {
  const prompts = [];
  const notices = [];
  const life = makeLife({
    config: {
      enabled: true, activeFrom: '00:00', activeTo: '23:59',
      dailyProactiveCap: 0, minGapMinutes: 0, idleBeforeProactiveMinutes: 0,
      pushToQQ: false, ...cfg,
    },
    registry: {
      get: () => (brainOnline ? { status: 'online' } : { status: 'offline' }),
      askBrain: async (p) => { prompts.push(String(p)); return '你好呀。'; },
    },
    bus: { emitFromHub: (e) => notices.push(e), subscribe: () => () => {} },
    log: { write() {} },
    dataDir: path.join(tmp, `case-${Math.random().toString(36).slice(2)}`),
    goals, memos, weatherText, rng,
  });
  return { life, prompts, notices };
}

const MEMOS = {
  list: () => [
    { id: '1', text: '买电池', done: false },
    { id: '2', text: '还交通卡的钱', done: true },
    { id: '3', text: '交电费', done: false },
  ],
};
const WEATHER = () => '晴 26°C（体感 28°C，湿度 60%）';

try {
  await check('日期：由头带今天几月几号和星期', async () => {
    const { life, prompts } = mk({ cfg: { greetingSources: ['date'] } });
    const r = await life.maybeProactive(true);
    ok(r.ok, '应该说出来');
    ok(/主动唤醒：今天是 \d+ 月 \d+ 日，星期[日一二三四五六]/.test(prompts[0]), `由头不对：${prompts[0]}`);
    ok(/按你的人设跟他打个招呼/.test(prompts[0]), '没要求按人设打招呼');
    life.stop?.();
  });

  await check('时间：由头带时段和具体钟点', async () => {
    const { life, prompts } = mk({ cfg: { greetingSources: ['time'] } });
    await life.maybeProactive(true);
    ok(/主动唤醒：现在是(深夜|清晨|上午|中午|下午|晚上|夜里) \d{2}:\d{2}/.test(prompts[0]), `由头不对：${prompts[0]}`);
    life.stop?.();
  });

  await check('天气：由头取天气快照的最新值', async () => {
    const { life, prompts } = mk({ cfg: { greetingSources: ['weather'] }, weatherText: WEATHER });
    await life.maybeProactive(true);
    ok(/外面的天气是晴 26°C/.test(prompts[0]), `由头不对：${prompts[0]}`);
    life.stop?.();
  });

  await check('便签：只从「未完成」里挑一条', async () => {
    // 0 → 取第一条未完成（买电池）；已完成的「还交通卡的钱」不能出现
    const a = mk({ cfg: { greetingSources: ['memo'] }, memos: MEMOS, rng: () => 0 });
    await a.life.maybeProactive(true);
    ok(/还没做完的事：「买电池」/.test(a.prompts[0]), `由头不对：${a.prompts[0]}`);
    ok(!a.prompts[0].includes('还交通卡的钱'), '已完成的便签不该被挑中');
    a.life.stop?.();

    // 0.99 → 取最后一条未完成（交电费），而不是已完成的中间那条
    const b = mk({ cfg: { greetingSources: ['memo'] }, memos: MEMOS, rng: () => 0.99 });
    await b.life.maybeProactive(true);
    ok(/还没做完的事：「交电费」/.test(b.prompts[0]), `由头不对：${b.prompts[0]}`);
    ok(!b.prompts[0].includes('还交通卡的钱'), '已完成的便签不该被挑中');
    b.life.stop?.();
  });

  await check('四类随机：不同随机值能挑到不同来源', async () => {
    const kinds = [];
    for (const v of [0.01, 0.3, 0.6, 0.99]) {
      const { life, prompts } = mk({ memos: MEMOS, weatherText: WEATHER, rng: () => v });
      await life.maybeProactive(true);
      kinds.push(prompts[0]);
      life.stop?.();
    }
    ok(/今天是/.test(kinds[0]), `第 1 个应是日期：${kinds[0]}`);
    ok(/现在是/.test(kinds[1]), `第 2 个应是时间：${kinds[1]}`);
    ok(/外面的天气/.test(kinds[2]), `第 3 个应是天气：${kinds[2]}`);
    ok(/还没做完的事/.test(kinds[3]), `第 4 个应是便签：${kinds[3]}`);
  });

  await check('天气没拉到 / 便签空：自动跳过这两类，不漏出空由头', async () => {
    const { life, prompts } = mk({ memos: { list: () => [] }, weatherText: () => '' });
    await life.maybeProactive(true);
    ok(/主动唤醒：今天是|主动唤醒：现在是/.test(prompts[0]), `应由头只剩日期/时间：${prompts[0]}`);
    ok(!/天气是|便签/.test(prompts[0]), '不该带空内容');
    life.stop?.();
  });

  await check('四类全拿不到时回落到老规则', async () => {
    const { life, prompts } = mk({ cfg: { greetingSources: ['weather', 'memo'] } });
    await life.maybeProactive(true);
    ok(/你忽然想起他/.test(prompts[0]), `应回落到老规则：${prompts[0]}`);
    life.stop?.();
  });

  await check('greetingAware=false：新规则不生效', async () => {
    const { life, prompts } = mk({ cfg: { greetingAware: false }, memos: MEMOS, weatherText: WEATHER });
    await life.maybeProactive(true);
    ok(!prompts[0].includes('主动唤醒'), '关掉后不该再带新规则由头');
    ok(/你忽然想起他/.test(prompts[0]), `应回落到老规则：${prompts[0]}`);
    life.stop?.();
  });

  await check('目标仍优先：有目标时不走打招呼规则', async () => {
    const goals = { dueForCheck: () => [{ id: 'g1', title: '交电费' }], overdue: () => [] };
    const { life, prompts } = mk({ goals, memos: MEMOS, weatherText: WEATHER });
    await life.maybeProactive(true);
    ok(/目标「交电费」/.test(prompts[0]), `应优先目标：${prompts[0]}`);
    ok(!prompts[0].includes('主动唤醒'), '有目标时不该再打招呼');
    life.stop?.();
  });

  // —— 开机问候：定时主动说话关掉后唯一的主动出口 ——
  await check('开机问候：日期+时间+天气+未完成便签揉成一段打招呼', async () => {
    // enabled:false 也要能发：这条不受定时主动开关限制
    const { life, prompts, notices } = mk({
      cfg: { enabled: false }, memos: MEMOS, weatherText: WEATHER, rng: () => 0,
    });
    const r = await life.startupGreeting(new Date(2026, 11, 2, 0, 30));
    ok(r.ok, `应发出来：${JSON.stringify(r)}`);
    const p = prompts[0];
    ok(/开机问候：今天是 12 月 2 日，星期三/.test(p), `缺日期：${p}`);
    ok(/现在是深夜 00:30/.test(p), `缺时间：${p}`);
    ok(/外面晴 26°C/.test(p), `缺天气：${p}`);
    ok(/还没做完的事：「买电池」/.test(p), `缺便签：${p}`);
    ok(/揉进一段跟他的打招呼/.test(p), '没要求组合成一段');
    ok(!p.includes('主动唤醒'), '不该走随机挑一条的定时规则');
    const n = notices.find((e) => e.type === 'notice');
    ok(n?.payload?.chat === true && n?.payload?.proactive === true, '这条必须 proactive 才会出声/显示');
    life.stop?.();
  });

  await check('开机问候：便签只从未完成里随机挑一条', async () => {
    const { life, prompts } = mk({ cfg: { enabled: false }, memos: MEMOS, rng: () => 0.99 });
    await life.startupGreeting();
    ok(/还没做完的事：「交电费」/.test(prompts[0]), `应取最后一条未完成：${prompts[0]}`);
    ok(!prompts[0].includes('还交通卡的钱'), '已完成的便签不该出现');
    life.stop?.();
  });

  await check('开机问候：天气没拉到 / 便签空就跳过，不塞空话', async () => {
    const { life, prompts } = mk({
      cfg: { enabled: false }, memos: { list: () => [] }, weatherText: () => '',
    });
    const r = await life.startupGreeting();
    ok(r.ok, `日期时间够用时应发：${JSON.stringify(r)}`);
    ok(!/外面|便签/.test(prompts[0]), `不该带空内容：${prompts[0]}`);
    life.stop?.();
  });

  await check('开机问候：每天只发一条', async () => {
    const { life, prompts } = mk({ cfg: { enabled: false }, memos: MEMOS, weatherText: WEATHER });
    const a = await life.startupGreeting();
    const b = await life.startupGreeting();
    ok(a.ok === true, '第一次应发');
    ok(b.ok === false && /已经打过招呼/.test(b.reason ?? ''), `第二次应跳过：${JSON.stringify(b)}`);
    ok(prompts.length === 1, `大脑只该被问一次，实际 ${prompts.length}`);
    life.stop?.();
  });

  await check('开机问候：startupGreeting=false 就不发', async () => {
    const { life, prompts } = mk({ cfg: { enabled: false, startupGreeting: false }, memos: MEMOS });
    const r = await life.startupGreeting();
    ok(r.ok === false && /关着/.test(r.reason ?? ''), `应跳过：${JSON.stringify(r)}`);
    ok(prompts.length === 0, '不该问大脑');
    life.stop?.();
  });

  await check('开机问候：大脑没接上时返回可重试原因，不占当天额度', async () => {
    const { life, prompts } = mk({ cfg: { enabled: false }, brainOnline: false, memos: MEMOS });
    const r = await life.startupGreeting();
    ok(r.ok === false && /大脑没接上/.test(r.reason ?? ''), `应可重试：${JSON.stringify(r)}`);
    ok(prompts.length === 0, '没接上就不该问');
    life.stop?.();
  });
} finally {
  const failed = results.filter((r) => !r.ok);
  for (const r of failed) console.log(`\n${r.name}\n${r.error}\n`);
  console.log(`\n${results.length - failed.length}/${results.length} 通过`);
  await rm(tmp, { recursive: true, force: true }).catch(() => {});
  process.exit(failed.length ? 1 : 0);
}
