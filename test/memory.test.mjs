// 记忆层测试（V1：事实 + 按天衰减召回）
//
//   node test/memory.test.mjs
import { mkdtemp, rm, readFile, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createHub } from '../hub/index.js';
import { Memory, SOURCE_WEB } from '../hub/core/memory/index.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
async function check(name, fn) {
  try { await fn(); results.push({ ok: true, name }); }
  catch (err) { results.push({ ok: false, name, error: String(err?.stack ?? err) }); }
}
const ok = (c, w) => { if (!c) throw new Error(w); };
const eq = (a, b, w) => { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${w}: 期望 ${JSON.stringify(b)}，实际 ${JSON.stringify(a)}`); };

const DAY = 86_400_000;
const tmpRoot = await mkdtemp(path.join(tmpdir(), 'mem-test-'));
let hub = null;

try {
  await check('事实层：add / count / 按天衰减 + 命中加成', async () => {
    const dir = path.join(tmpRoot, 'mem1');
    const mem = new Memory(dir);
    await mem.load();
    const now = Date.now();
    // 手写三条：今天、10 天前、30 天前
    const facts = [
      { id: 'a', ts: now, source: 'interaction', text: '今天的事' },
      { id: 'b', ts: now - 10 * DAY, source: 'interaction', text: '十天前的事' },
      { id: 'c', ts: now - 30 * DAY, source: 'interaction', text: '三十天前的事' },
    ];
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, 'facts.jsonl'), facts.map((f) => JSON.stringify(f)).join('\n') + '\n', 'utf8');
    await mem.load();
    eq(mem.count(), 3, '应有 3 条');

    const top = mem.recall(now, 3).map((f) => f.id);
    eq(top, ['a', 'b', 'c'], '越新越靠前');

    // 老事实被反复召回后，命中加成会把它顶上来
    for (let i = 0; i < 12; i++) mem.recall(now, 3);
    const after = mem.recall(now, 3).map((f) => f.id);
    ok(after[0] === 'a', '今天那条仍应最前（衰减仍占优）');
    const scores = {};
    for (const f of mem.recall(now, 3)) scores[f.id] = true;
    ok(Object.keys(scores).length === 3, '三条都还在');
  });

  await check('来源：web 的在提示里带「别当他说过」', async () => {
    const dir = path.join(tmpRoot, 'mem2');
    const mem = new Memory(dir);
    await mem.load();
    await mem.add('他每月 4 日还交通卡', 'interaction');
    await mem.add('B 站上有人说 4 号还款会延迟', SOURCE_WEB);
    const block = mem.promptBlock(Date.now(), 5);
    ok(block.includes('别当他说过'), 'web 那条应有标记');
    ok(block.includes('还交通卡'), '应带事实正文');
  });

  await check('删一条：jsonl 被重写、计数回落', async () => {
    const dir = path.join(tmpRoot, 'mem3');
    const mem = new Memory(dir);
    await mem.load();
    const f = await mem.add('会被删掉的事');
    eq(mem.count(), 1, 'add 后一条');
    await mem.forget(f.id);
    eq(mem.count(), 0, '删后零条');
    const raw = await readFile(path.join(dir, 'memory.jsonl'), 'utf8');
    ok(!raw.includes('会被删掉的事'), '正文应被清掉（文件里可能留一条墓碑，但不含正文）');
    ok(!raw.split('\n').filter(Boolean).some((l) => { try { return JSON.parse(l).status === 'active'; } catch { return false; } }), '不该还有 active 记录');
  });

  await check('走中枢：memory.add 动作 + 信息卡计数 + 「记一下」走 chat', async () => {
    const dataDir = path.join(tmpRoot, 'data');
    const storage = path.join(tmpRoot, 'brain');
    hub = await createHub({
      dataDir,
      adaptersDir: path.resolve('hub/adapters'),
      port: 0,
      token: 't',
      skipLock: true,
      exitOnShutdown: false,
      config: { adapters: { brain: { enabled: true, config: { driver: 'mock', storageDir: storage, historyLimit: 4 } } } },
    });
    await sleep(300);

    const snap = () => hub.state.snapshot().state.brain?.metric?.find((r) => r.value.id === 'memory.facts')?.value;

    await hub.actions.request({ id: 'memory.add', payload: { text: '阿锦怕冷' }, correlationId: 'm1', origin: 'shell' });
    await sleep(100);
    eq(snap()?.value, 1, '计数应为 1');

    await hub.actions.request({ id: 'chat', payload: { text: '记一下 每月4日还交通卡' }, correlationId: 'm2', origin: 'shell' });
    await sleep(150);
    eq(snap()?.value, 2, '「记一下」应再记一条');

    const raw = await readFile(path.join(storage, 'memory.jsonl'), 'utf8');
    ok(raw.includes('阿锦怕冷') && raw.includes('每月4日还交通卡'), '两条都落盘了');
  });

  // V2 T1.5：记忆层搬到 core/memory，旧位置不许再留一份（两处各留一份迟早漂移）
  await check('记忆模块只有一份：hub/core/memory/index.js 在、hub/adapters/brain/memory.js 不在', async () => {
    const { existsSync } = await import('node:fs');
    ok(existsSync(path.resolve('hub/core/memory/index.js')), '新位置应有记忆模块');
    ok(!existsSync(path.resolve('hub/adapters/brain/memory.js')), '旧位置不该还有 memory.js');
  });
} finally {
  const failed = results.filter((r) => !r.ok);
  for (const r of results) console.log(`${r.ok ? '✅' : '❌'} ${r.name}`);
  for (const r of failed) console.log(`\n${r.name}\n${r.error}\n`);
  console.log(`\n${results.length - failed.length}/${results.length} 通过`);
  try { await hub?.shutdown(0, 'test'); } catch {}
  await rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
  process.exit(failed.length ? 1 : 0);
}
