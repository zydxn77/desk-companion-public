// Gate 4.4：记忆召回（按天衰减 + 命中加成 + 重启持久化）
import { mkdtemp, rm, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Memory } from '../hub/core/memory/index.js';

const results = [];
async function check(name, fn) {
  try { await fn(); results.push({ ok: true, name }); }
  catch (err) { results.push({ ok: false, name, error: String(err?.stack ?? err) }); }
}
const ok = (c, w) => { if (!c) throw new Error(w); };

const dir = await mkdtemp(path.join(tmpdir(), 'mem-recall-'));
try {
  const m = new Memory(dir);
  await m.load();
  for (let i = 0; i < 6; i++) await m.add(`事实${i}`);

  await check('召回数量受 limit 限制', async () => {
    const top = m.recall(Date.now(), 3);
    ok(top.length === 3, `应 3 条，实际 ${top.length}`);
  });

  await check('命中会写进 recall.json 并持久化', async () => {
    m.recall(Date.now(), 2);
    await m.saveRecall();
    const raw = JSON.parse(await readFile(path.join(dir, 'recall.json'), 'utf8'));
    const hit = Object.values(raw).some((r) => r.hits >= 1);
    ok(hit, '应记录命中次数');
    const again = new Memory(dir);
    await again.load();
    const raw2 = JSON.parse(await readFile(path.join(dir, 'recall.json'), 'utf8'));
    ok(Object.keys(raw2).length === Object.keys(raw).length, '重载后命中记录还在');
  });

  await check('衰减 + 命中加成：今天的新事实压过 60 天前的旧事实', async () => {
    const oldTs = Date.now() - 60 * 24 * 3600 * 1000;
    const facts = [
      { id: 'old-1', ts: oldTs, source: 'interaction', text: '很久以前的事' },
      { id: 'new-1', ts: Date.now(), source: 'interaction', text: '刚发生的事' },
    ];
    await writeFile(path.join(dir, 'facts.jsonl'), facts.map((f) => JSON.stringify(f)).join('\n') + '\n', 'utf8');
    await writeFile(path.join(dir, 'recall.json'), JSON.stringify({}), 'utf8');
    const m2 = new Memory(dir);
    await m2.load();
    const top = m2.recall(Date.now(), 1)[0];
    ok(top.text === '刚发生的事', `应选新的，实际「${top.text}」`);
  });

  await check('命中加成足够大时，旧事实能反超新事实', async () => {
    const now = Date.now();
    const facts = [
      { id: 'old-2', ts: now - 5 * 24 * 3600 * 1000, source: 'interaction', text: '被反复问到的事' },
      { id: 'new-2', ts: now, source: 'interaction', text: '只问过一次的事' },
    ];
    await writeFile(path.join(dir, 'facts.jsonl'), facts.map((f) => JSON.stringify(f)).join('\n') + '\n', 'utf8');
    await writeFile(path.join(dir, 'recall.json'), JSON.stringify({ 'old-2': { hits: 200, lastAccess: now } }), 'utf8');
    const m3 = new Memory(dir);
    await m3.load();
    const top = m3.recall(now, 1)[0];
    ok(top.text === '被反复问到的事', `命中加成没生效，实际「${top.text}」`);
  });
} finally {
  await rm(dir, { recursive: true, force: true }).catch(() => {});
  const failed = results.filter((r) => !r.ok);
  for (const r of results) console.log(`${r.ok ? '✅' : '❌'} ${r.name}`);
  for (const r of failed) console.log(`\n${r.name}\n${r.error}\n`);
  console.log(`\n${results.length - failed.length}/${results.length} 通过`);
  process.exit(failed.length ? 1 : 0);
}
