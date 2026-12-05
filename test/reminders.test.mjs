// 提醒投递口（2026-11-20）：inbox.jsonl 写一行 → 记成便笺 → 归档，不重复
import { createReminderInbox } from '../hub/core/reminders/inbox.js';
import { createHub } from '../hub/index.js';
import { mkdtemp, rm, writeFile, readFile, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

const results = [];
async function check(name, fn) {
  try { await fn(); results.push({ ok: true, name }); }
  catch (err) { results.push({ ok: false, name, error: String(err?.message ?? err) }); }
}
const ok = (c, w) => { if (!c) throw new Error(w ?? '应成立'); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const dir = await mkdtemp(path.join(tmpdir(), 'reminders-'));
try {
  await check('纯文本与 JSON 行都能读，读完归档', async () => {
    const got = [];
    const inbox = createReminderInbox({ dir, onText: async (t) => { got.push(t); } });
    await writeFile(inbox.file, '看沪深300 @每天14:55\n{"text":"明天记得还交通"}\n', 'utf8');
    const n = await inbox.tick();
    ok(n === 2, `应记两条，实际 ${n}`);
    ok(got[0].includes('沪深300'), '第一条应是沪深300');
    ok(got[1].includes('交通'), '第二条应是还交通');
    const files = await readdir(dir);
    ok(files.some((f) => f.startsWith('inbox-') && f.endsWith('.done')), '应留下归档文件');
    ok(!files.includes('inbox.jsonl'), '原文件应已被改名');
  });

  await check('列表为空时不报错', async () => {
    const inbox = createReminderInbox({ dir, onText: async () => {} });
    const n = await inbox.tick();
    ok(n === 0, '应返回 0');
  });

  await check('一条失败不影响另一条', async () => {
    const got = [];
    const inbox = createReminderInbox({
      dir,
      onText: async (t) => { if (t.includes('坏')) throw new Error('故意失败'); got.push(t); },
    });
    await writeFile(inbox.file, '好的\n坏的\n', 'utf8');
    const n = await inbox.tick();
    ok(n === 1, `应只成功一条，实际 ${n}`);
    ok(got.length === 1 && got[0] === '好的', '成功的那条应是「好的」');
  });

  await check('中枢起起来后能自动把 inbox 变成便笺', async () => {
    const data = path.join(dir, 'data');
    const inboxDir = path.join(data, 'reminders');
    await rm(data, { recursive: true, force: true });
    const { mkdir } = await import('node:fs/promises');
    await mkdir(inboxDir, { recursive: true });
    const hub = await createHub({
      dataDir: data,
      adaptersDir: path.resolve('hub/adapters'),
      port: 0, token: 't', skipLock: true, exitOnShutdown: false,
      config: { adapters: {}, reminders: { pollMs: 200 } },
    });
    try {
      await writeFile(path.join(inboxDir, 'inbox.jsonl'), '看沪深300 @每天14:55\n', 'utf8');
      await sleep(1200);
      const raw = await readFile(path.join(data, 'memos.json'), 'utf8');
      ok(raw.includes('沪深300'), 'memos.json 里应有一那条');
      ok(raw.includes('1455') || raw.includes('14:55'), '应带上了 14:55 这个时间');
    } finally {
      await hub.shutdown?.().catch(() => {});
    }
  });
} finally {
  const failed = results.filter((r) => !r.ok);
  for (const r of results) console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${r.name}${r.error ? '  ' + r.error : ''}`);
  console.log(`\n${results.length - failed.length}/${results.length} 通过`);
  await rm(dir, { recursive: true, force: true });
  process.exit(failed.length ? 1 : 0);
}
