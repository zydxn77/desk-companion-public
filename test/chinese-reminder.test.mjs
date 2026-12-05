// 2026-12-03：中文提醒写法 + 对话落库桥。
// 用户说「晚上11.58提醒我抢东西」→ parseDue 认出时间 → 对话链路写 inbox → 中枢便笺闹钟到点响。
import { mkdtemp, rm, readFile, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { parseDue } from '../hub/memos.js';
import { captureReminderFromChat } from '../hub/core/reminders/capture.js';
import { createHub } from '../hub/index.js';

const results = [];
async function check(name, fn) {
  try { await fn(); results.push({ ok: true, name }); }
  catch (err) { results.push({ ok: false, name, error: String(err?.stack ?? err) }); }
}
const ok = (c, w) => { if (!c) throw new Error(w); };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

const NOW = new Date('2026-12-03T17:55:00');

await check('parseDue：中文写法认时间、剥提醒词、取正文', async () => {
  const cases = [
    ['晚上11.58提醒我抢东西', '抢东西', '23:58', null],
    ['提醒我抢东西 晚上11点58', '抢东西', '23:58', null],
    ['十一点半叫我吃药', '吃药', '11:30', null],
    ['下午3点提醒我开会', '开会', '15:00', null],
    ['明晚8点提醒我看直播', '看直播', '20:00', null],
    ['每天晚上11:58提醒我抢东西', '抢东西', '23:58', 'daily'],
  ];
  for (const [input, text, hhmm, repeat] of cases) {
    const r = parseDue(input, NOW);
    ok(r.kind === 'time', `「${input}」没识别成定时：${r.kind}`);
    ok(r.text === text, `「${input}」正文错：${r.text}`);
    ok(r.hhmm === hhmm, `「${input}」时间错：${r.hhmm}`);
    ok(r.repeat === repeat, `「${input}」重复标记错：${r.repeat}`);
  }
});

await check('parseDue：已过点的中文说法顺延到明天，@HH:MM 老语义不变', async () => {
  const zh = parseDue('下午3点提醒我抢东西', NOW);
  ok(new Date(zh.dueAt).toDateString() === new Date('2026-12-04T15:00:00').toDateString(), '中文写法没顺延');
  const at = parseDue('抢东西 @08:00', NOW);
  ok(new Date(at.dueAt).toDateString() === NOW.toDateString(), '@HH:MM 不该顺延');
});

await check('parseDue：普通小数/第N点不误判，纯待办仍不响', async () => {
  for (const s of ['版本3.2 第3点', '车子年检', '每月四号记得还信用卡']) {
    ok(parseDue(s, NOW).kind === 'todo', `「${s}」被误判成定时`);
  }
});

const tmpRoot = await mkdtemp(path.join(tmpdir(), 'cn-remind-'));
let hub = null;

try {
  await check('capture：写成规范行并做 60 秒去重', async () => {
    const file = path.join(tmpRoot, 'capture', 'inbox.jsonl');
    const a = await captureReminderFromChat('晚上11.58提醒我抢东西', { file, now: NOW });
    ok(a?.line === '抢东西 @23:58', `规范行错：${a?.line}`);
    ok((await readFile(file, 'utf8')).trim() === '抢东西 @23:58', '没写进 inbox');
    const b = await captureReminderFromChat('晚上11.58提醒我抢东西', { file, now: NOW });
    ok(b === null, '同一句话 60 秒内被重复记账');
    const c = await captureReminderFromChat('今晚十一点半叫我吃药', { file, now: NOW });
    ok(c?.line === '吃药 @23:30', `第二条规范行错：${c?.line}`);
    const d = await captureReminderFromChat('晚上8点想吃什么', { file, now: NOW });
    ok(d === null, '没有提醒意图也落库了');
  });

  await check('端到端：QQ 话术经对话接口落成 23:58 便笺', async () => {
    hub = await createHub({
      dataDir: path.join(tmpRoot, 'data'),
      adaptersDir: path.resolve('hub/adapters'),
      port: 0,
      token: 'hub-token',
      skipLock: true,
      exitOnShutdown: false,
      config: {
        reminders: { pollMs: 200 },
        openai: {
          enabled: true,
          port: 0,
          token: 'reminder-test',
          channels: { qq: { token: 'reminder-test' } },
        },
        adapters: {
          brain: { enabled: true, config: { driver: 'mock', storageDir: path.join(tmpRoot, 'brain') } },
        },
      },
    });

    const res = await fetch(`http://127.0.0.1:${hub.openaiPort}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer reminder-test' },
      body: JSON.stringify({ messages: [{ role: 'user', content: '晚上11.58提醒我抢东西' }] }),
    });
    ok(res.status === 200, `对话接口应 200，实际 ${res.status}`);
    const data = await res.json();
    const answer = data.choices?.[0]?.message?.content ?? '';
    ok(answer.includes('记好了：23:58 提醒你抢东西'), `没给落库回执：${answer}`);

    let items = [];
    for (let i = 0; i < 30; i++) {
      await wait(100);
      try {
        items = JSON.parse(await readFile(path.join(tmpRoot, 'data', 'memos.json'), 'utf8')).items ?? [];
      } catch { /* 还没落盘 */ }
      if (items.some((m) => m.text === '抢东西' && m.kind === 'time' && m.hhmm === '23:58')) break;
    }
    const memo = items.find((m) => m.text === '抢东西' && m.kind === 'time');
    ok(memo, '没落成定时便笺');
    ok(memo.hhmm === '23:58', `便笺时间错：${memo.hhmm}`);
    // 2026-12-04：原来写死 12-03，跨日必挂。现在按「运行当天 23:58」动态断言 ——
    // 测试里 NOW 是固定 17:55（还没过点），所以落库日期就该是运行当天。
    const expectedDay = new Date(); expectedDay.setHours(23, 58, 0, 0);
    ok(new Date(memo.dueAt).toDateString() === expectedDay.toDateString(), '便笺日期错');
    ok(!memo.fired, '还没到点就被标记已提醒');
    const archived = (await readdir(path.join(tmpRoot, 'data', 'reminders'))).some((f) => f.endsWith('.done'));
    ok(archived, 'inbox 处理完没归档，可能重复记账');
  });
} finally {
  try { await hub?.shutdown(0, 'test'); } catch { /* 关不掉就算了 */ }
  await rm(tmpRoot, { recursive: true, force: true });
}

console.log(`chinese-reminder: ${results.filter((r) => r.ok).length}/${results.length} 通过`);
for (const r of results) if (!r.ok) console.error(`✗ ${r.name}\n  ${r.error}`);
if (results.some((r) => !r.ok)) process.exitCode = 1;
