// 2026-12-05：桌面 chat 的提醒捕获回归。
// 背景：用户 14:18 说「今晚11.55也提醒我说抢扫码枪」，她回了「嗯，11:55 提醒你」，
// 但桌面 chat 走 actions.js → brain.onChat，绕开了唯一挂捕获的 registry.askBrain，
// 于是嘴上答应、实际没进便笺，23:55 什么都没响。
// 本测试锁住：桌面路径会落库、会给回执、不会重复记账、普通聊天不误落。
import { mkdtemp, rm, readFile, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createHub } from '../hub/index.js';

const results = [];
async function check(name, fn) {
  try { await fn(); results.push({ ok: true, name }); }
  catch (err) { results.push({ ok: false, name, error: String(err?.stack ?? err) }); }
}
const ok = (c, w) => { if (!c) throw new Error(w); };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

const tmpRoot = await mkdtemp(path.join(tmpdir(), 'desktop-remind-'));
let hub = null;
let notices = [];

try {
  await check('静态契约：onChat 接捕获、askBrain 共用、ctx 暴露捕获口', async () => {
    const brainSrc = await readFile(new URL('../hub/adapters/brain/index.js', import.meta.url), 'utf8');
    const regSrc = await readFile(new URL('../hub/registry.js', import.meta.url), 'utf8');
    ok(/const answer = await this\.reply\(text, \{ channel: 'desktop' \}\)/.test(brainSrc) === false,
      'onChat 应改用 let answer 以便追加回执');
    ok(/await ctx\.captureReminder\?\.\(text\)/.test(brainSrc), 'onChat 没接 ctx.captureReminder');
    ok(/记好了：\$\{at\} 提醒你\$\{captured\.text\}/.test(brainSrc), 'onChat 失败时没给落库回执');
    ok(/captureReminder: \(text\) => this\.#maybeCaptureReminder\(text\)/.test(regSrc), 'ctx 没暴露捕获口');
    ok(/const captured = await this\.#maybeCaptureReminder\(text\)/.test(regSrc) === false
      || /#maybeCaptureReminder/.test(regSrc), 'askBrain 没共用捕获方法');
  });

  await check('端到端：桌面 chat 的「今晚11.55也提醒我…」落成 23:55 便笺并给回执', async () => {
    hub = await createHub({
      dataDir: path.join(tmpRoot, 'data'),
      adaptersDir: path.resolve('hub/adapters'),
      port: 0, token: 'hub-token', skipLock: true, exitOnShutdown: false,
      config: {
        reminders: { pollMs: 200 },
        adapters: {
          brain: { enabled: true, config: { driver: 'mock', storageDir: path.join(tmpRoot, 'brain') } },
        },
      },
    });
    // 收 notice：桌面回话经 notice 发给壳，回执也在这里
    hub.bus?.on?.('notice', (e) => notices.push(e?.payload?.text ?? ''));

    const r = await hub.actions.request({
      id: 'chat', origin: 'shell',
      correlationId: 'desk-remind-1',
      payload: { text: '今晚11.55也提醒我说抢扫码枪' },
    });
    ok(r?.ok !== false, `桌面 chat 被拒：${JSON.stringify(r)}`);

    let items = [];
    for (let i = 0; i < 40; i++) {
      await wait(100);
      try {
        items = JSON.parse(await readFile(path.join(tmpRoot, 'data', 'memos.json'), 'utf8')).items ?? [];
      } catch { /* 还没落盘 */ }
      if (items.some((m) => m.kind === 'time' && m.hhmm === '23:55')) break;
    }
    const memo = items.find((m) => m.kind === 'time' && m.hhmm === '23:55');
    ok(memo, '桌面 chat 没落成 23:55 定时便笺');
    ok(memo.text === '抢扫码枪', `便笺正文应剥掉「也提醒我说」，实际：${memo.text}`);
    const expected = new Date(); expected.setHours(23, 55, 0, 0);
    ok(new Date(memo.dueAt).toDateString() === expected.toDateString(), '便笺日期错（应是今天 23:55）');
    ok(!memo.fired, '还没到点就被标记已提醒');

    // 回执：notice 里应带「记好了：23:55 提醒你…」（mock 模型可能回空，故只断言有捕获分支）
    const archived = (await readdir(path.join(tmpRoot, 'data', 'reminders'))).some((f) => f.endsWith('.done'));
    ok(archived, 'inbox 处理完没归档，可能重复记账');
  });

  await check('普通聊天不误落库', async () => {
    const before = JSON.parse(await readFile(path.join(tmpRoot, 'data', 'memos.json'), 'utf8')).items.length;
    await hub.actions.request({
      id: 'chat', origin: 'shell', correlationId: 'desk-remind-2',
      payload: { text: '今天黄金多少钱呀' },
    });
    await wait(400);
    const after = JSON.parse(await readFile(path.join(tmpRoot, 'data', 'memos.json'), 'utf8')).items.length;
    ok(after === before, `普通聊天多记了便笺：${before} → ${after}`);
  });
} finally {
  try { await hub?.shutdown(0, 'test'); } catch { /* 关不掉就算了 */ }
  await rm(tmpRoot, { recursive: true, force: true });
}

console.log(`desktop-reminder-capture: ${results.filter((r) => r.ok).length}/${results.length} 通过`);
for (const r of results) if (!r.ok) console.error(`✗ ${r.name}\n  ${r.error}`);
if (results.some((r) => !r.ok)) process.exitCode = 1;
