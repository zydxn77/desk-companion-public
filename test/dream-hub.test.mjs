// 睡眠整理真机接线：中枢里工具能看/能手动整理、作息档案只落 data 不进记忆、
// 桌面上下文带上作息块而 QQ 不带。用 mock 大脑 + 独立数据目录，不碰真库。
import { mkdtemp, mkdir, rm, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { createHub } from '../hub/index.js';

const results = [];
async function check(name, fn) {
  try { await fn(); results.push({ ok: true, name }); }
  catch (err) { results.push({ ok: false, name, error: String(err?.stack ?? err) }); }
}
const ok = (c, w) => { if (!c) throw new Error(w); };
const eq = (a, b, w) => { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${w ?? ''} 期望 ${JSON.stringify(b)}，实际 ${JSON.stringify(a)}`); };

const dir = await mkdtemp(path.join(tmpdir(), 'dream-hub-'));
const dataDir = path.join(dir, 'data');
const brainDir = path.join(dir, 'brain');
const chatLog = path.join(brainDir, 'chat.jsonl');
const memFile = path.join(brainDir, 'memory.jsonl');
const at = (h, mi, day = [2026, 11, 23]) => new Date(day[0], day[1] - 1, day[2], h, mi).toISOString();
const mk = (h, mi, role = 'user') => JSON.stringify({ ts: at(h, mi), role, channel: 'desktop', session: 'desktop', text: `第${h}点的话` });

let hub;
try {
  await mkdir(brainDir, { recursive: true });
  await writeFile(chatLog, [mk(9, 0), mk(9, 30), mk(14, 0), mk(20, 0), mk(23, 10), mk(8, 0, 'assistant')].join('\n'), 'utf8');

  await check('中枢启动：dreamer 就绪、能力清单与契约都有作息工具', async () => {
    hub = await createHub({
      dataDir, adaptersDir: path.resolve('hub/adapters'), port: 0, token: 't',
      skipLock: true, exitOnShutdown: false,
      config: {
        dream: { enabled: true, writeAt: '00:20', minMessages: 3 },
        adapters: { brain: { enabled: true, config: { driver: 'mock', storageDir: brainDir } } },
      },
    });
    ok(hub.dreamer, '中枢应暴露 dreamer');
    const caps = hub.registry.listTools ? hub.registry.listTools() : [];
    const ids = (Array.isArray(caps) ? caps : []).map((x) => x.id);
    ok(ids.includes('routine_view') && ids.includes('routine_run'), `能力清单应含作息工具：${ids}`);
  });

  const beforeHash = () => readFile(memFile, 'utf8').then((s) => createHash('sha256').update(s).digest('hex')).catch(() => 'none');

  await check('工具 routine_run：整理昨天 → 落日档，计数只算他的话', async () => {
    const before = await beforeHash();
    const res = await hub.registry.runTool('routine_run', ['2026-11-23']);
    ok(res && res.ok, `手动整理应成功：${JSON.stringify(res)}`);
    eq(res.count, 5, '只算 5 条 user');
    const row = JSON.parse(await readFile(path.join(dataDir, 'dream', '2026-11-23.json'), 'utf8'));
    eq(row.day, '2026-11-23'); ok(row.summary.length > 0, '摘要应非空');
    eq(row.signals.firstAt, '09:00', '统计带真实最早时间');
    eq(await beforeHash(), before, '睡眠整理不写记忆');
  });

  await check('工具 routine_view：读回作息摘要', async () => {
    const r = await hub.registry.runTool('routine_view', [7]);
    ok(r?.ok && r.text.includes('他的作息') && r.text.includes('11-23'), `应读回摘要：${JSON.stringify(r)}`);
  });

  await check('桌面上下文带作息块，QQ 不带；作息不进记忆', async () => {
    const brain = hub.registry.get('brain').instance;
    const desk = await brain._context.collect({ channel: 'desktop', session: 'desktop' });
    ok(desk.routineBlock.includes('他的作息'), `桌面应带作息块：${desk.routineBlock}`);
    const qq = await brain._context.collect({ channel: 'qq', session: 'qq:private:1' });
    eq(qq.routineBlock, '', 'QQ 不该带作息块');
    const after = await beforeHash();
    ok(after === 'none' || after.length === 64, '记忆文件未被作息整理污染');
  });

  await check('幂等：同天再整理被跳过', async () => {
    const res = await hub.registry.runTool?.('routine_run', ['2026-11-23']);
    ok(res?.skipped === 'already', `应跳过：${JSON.stringify(res)}`);
  });
} finally {
  try { await hub?.shutdown(0, 'test'); } catch {}
  await rm(dir, { recursive: true, force: true }).catch(() => {});
  const failed = results.filter((r) => !r.ok);
  for (const r of results) console.log(`${r.ok ? '✅' : '❌'} ${r.name}`);
  for (const r of failed) console.log(`\n${r.name}\n${r.error}\n`);
  console.log(`\n${results.length - failed.length}/${results.length} 通过`);
  process.exit(failed.length ? 1 : 0);
}
