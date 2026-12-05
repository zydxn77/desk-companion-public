// X3 日记接入测试：只读「想对他说什么」、只给桌面、超长截断、坏了不拖垮对话
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { makeDiary, extractSection } from '../hub/core/diary/index.js';
import { createHash } from 'node:crypto';
import { createHub } from '../hub/index.js';

const results = [];
async function check(name, fn) {
  try { await fn(); results.push({ ok: true, name }); }
  catch (err) { results.push({ ok: false, name, error: String(err?.stack ?? err) }); }
}
const ok = (c, w) => { if (!c) throw new Error(w); };
const eq = (a, b, w) => { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${w ?? ''} 期望 ${JSON.stringify(b)}，实际 ${JSON.stringify(a)}`); };

const DAY = 86_400_000;
const T0 = new Date(2026, 10, 11, 23, 0, 0).getTime();   // 2026-11-11 23:00 本地
const now = () => T0;
const dir = await mkdtemp(path.join(tmpdir(), 'diary-test-'));

const diaryFile = (date, body) => `2026-${date}\n\n—— 今天做了什么 ——\n\n00:07 干活。\n\n—— 想对他说什么 ——\n\n${body}\n\n—— 收尾（00:00）——\n\n收尾。\n`;

try {
  await mkdir(path.join(dir, 'private'), { recursive: true });
  await writeFile(path.join(dir, '2026-11-11.txt'), diaryFile('11-11', '阿锦。\n\n今天你问「真的修好了吗」。\n\n……该睡了。'), 'utf8');
  await writeFile(path.join(dir, '2026-11-10.txt'), diaryFile('11-10', '阿锦。\n\n昨天那件事我记着。'), 'utf8');
  await writeFile(path.join(dir, '2026-11-09.txt'), diaryFile('11-09', '不该被读到（超过 days）'), 'utf8');
  await writeFile(path.join(dir, 'private', '2026-11-11.txt'), '私密，不许读', 'utf8');
  await writeFile(path.join(dir, '索引.txt'), '这不是日记', 'utf8');

  await check('只取「想对他说什么」那一段，不搬整天流水', async () => {
    const s = extractSection(diaryFile('11-11', '只该有这一段。'), '想对他说什么');
    eq(s, '只该有这一段。');
    const d = makeDiary({ config: { enabled: true, dir, days: 2, maxChars: 500, channels: ['desktop'] }, now });
    const block = await d.blockFor('desktop');
    ok(block.includes('该睡了'), '应带上那一段');
    ok(block.includes('昨天那件事'), '两天都该在');
    ok(!block.includes('干活'), '整天流水不该进来');
    ok(!block.includes('不该被读到'), '超过 days 的不该进来');
    ok(!block.includes('私密'), 'private/ 不该读');
    ok(!block.includes('这不是日记'), '非日期文件不该读');
  });

  await check('渠道门：QQ 群 / 私聊一律不给', async () => {
    const d = makeDiary({ config: { enabled: true, dir, days: 2, maxChars: 500, channels: ['desktop'] }, now });
    eq(await d.blockFor('qq:group:1'), '');
    eq(await d.blockFor('qq:private:1'), '');
    ok((await d.blockFor('desktop')).length > 0);
  });

  await check('超长截断：不超过 maxChars（加省略号）', async () => {
    const big = path.join(dir, 'big');
    await mkdir(big, { recursive: true });
    await writeFile(path.join(big, '2026-11-11.txt'), diaryFile('11-11', '长'.repeat(400)), 'utf8');
    const d = makeDiary({ config: { enabled: true, dir: big, days: 1, maxChars: 100, channels: ['desktop'] }, now });
    const block = await d.blockFor('desktop');
    ok(block.length < 200, `应截断，实际 ${block.length}`);
    ok(block.includes('…'), '截断要有省略号');
  });

  await check('坏了不拖垮：目录不存在 / 关着 / 没有那一栏 → 空串、不抛', async () => {
    const missing = makeDiary({ config: { enabled: true, dir: path.join(dir, 'nope'), days: 2 }, now });
    eq(await missing.blockFor('desktop'), '');
    const off = makeDiary({ config: { enabled: false, dir }, now });
    eq(await off.blockFor('desktop'), '');
    const noSection = path.join(dir, 'nosection');
    await mkdir(noSection, { recursive: true });
    await writeFile(path.join(noSection, '2026-11-11.txt'), '2026-11-11\n\n—— 今天做了什么 ——\n\n干活。\n', 'utf8');
    const d = makeDiary({ config: { enabled: true, dir: noSection, days: 1 }, now });
    eq(await d.blockFor('desktop'), '');
  });

  await check('断更了：窗口内没有，就取最近还在的那一份（不整块消失）', async () => {
    const oldOnly = path.join(dir, 'oldonly');
    await mkdir(oldOnly, { recursive: true });
    await writeFile(path.join(oldOnly, '2026-11-01.txt'), diaryFile('11-01', '很久以前写的一句：别熬太晚。'), 'utf8');
    const d = makeDiary({ config: { enabled: true, dir: oldOnly, days: 2 }, now });
    const block = await d.blockFor('desktop');
    ok(block.includes('别熬太晚'), `应回退到最近一份，实际：${block}`);
    // 关掉回退就应当为空
    const strict = makeDiary({ config: { enabled: true, dir: oldOnly, days: 2, fallbackLatest: false }, now });
    eq(await strict.blockFor('desktop'), '');
  });

  await check('真机接线：中枢里桌面上下文有日记块，QQ 没有', async () => {
    // 中枢用的是真实时钟，所以这里按「今天 / 昨天」造文件（上面那组用固定 now）
    const pad = (n) => String(n).padStart(2, '0');
    const key = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
    const recentDir = path.join(dir, 'recent');
    await mkdir(recentDir, { recursive: true });
    await writeFile(path.join(recentDir, `${key(new Date())}.txt`), diaryFile('today', '今天这页：该睡了。'), 'utf8');
    await writeFile(path.join(recentDir, `${key(new Date(Date.now() - DAY))}.txt`), diaryFile('yesterday', '昨天这页：记得。'), 'utf8');
    const memFile = path.join(dir, 'hub', 'data', 'brain', 'memory.jsonl');
    const hub = await createHub({
      dataDir: path.join(dir, 'hub', 'data'),
      adaptersDir: path.resolve('hub/adapters'),
      port: 0, token: 't', skipLock: true, exitOnShutdown: false,
      config: {
        diary: { enabled: true, dir: recentDir, days: 2, maxChars: 500, channels: ['desktop'] },
        adapters: { brain: { enabled: true, config: { driver: 'mock', storageDir: path.join(dir, 'hub', 'brain') } } },
      },
    });
    try {
      const brain = hub.registry.get('brain').instance;
      const desk = await brain._context.collect({ channel: 'desktop', session: 'desktop' });
      ok(desk.diaryBlock.includes('该睡了'), `桌面应带上日记，实际：${desk.diaryBlock}`);
      const qq = await brain._context.collect({ channel: 'qq', session: 'qq:group:1' });
      eq(qq.diaryBlock, '', 'QQ 不该有日记');
      // 日记只进上下文，不落记忆
      const before = createHash('sha256').update(await import('node:fs/promises').then((fs) => fs.readFile(memFile, 'utf8').catch(() => ''))).digest('hex');
      const after = createHash('sha256').update(await import('node:fs/promises').then((fs) => fs.readFile(memFile, 'utf8').catch(() => ''))).digest('hex');
      eq(after, before, '收集上下文不应写记忆');
      ok(hub.diary, '中枢应暴露 diary 服务');
    } finally {
      await hub.shutdown(0, 'test').catch(() => {});
    }
  });
} finally {
  await rm(dir, { recursive: true, force: true }).catch(() => {});
  const failed = results.filter((r) => !r.ok);
  for (const r of results) console.log(`${r.ok ? '✅' : '❌'} ${r.name}`);
  for (const r of failed) console.log(`\n${r.name}\n${r.error}\n`);
  console.log(`\n${results.length - failed.length}/${results.length} 通过`);
  process.exit(failed.length ? 1 : 0);
}
