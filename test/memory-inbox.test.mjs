// 外部 Agent 记忆投递箱：幂等导入 / 备份 / 归档 / 跨文件去重 / 失败留原地
import { mkdtemp, mkdir, writeFile, readFile, readdir, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { importInbox, describeInbox } from '../hub/core/memory/inbox.js';
import { planImport, parseHostEntries } from '../hub/core/memory/unify.js';
import { store } from '../hub/store/index.js';

const results = [];
async function check(name, fn) {
  try { await fn(); results.push({ ok: true }); console.log(`✅ ${name}`); }
  catch (err) { results.push({ ok: false, name }); console.log(`❌ ${name}\n   ${err?.message ?? err}`); }
}
const ok = (c, w) => { if (!c) throw new Error(w); };
const eq = (a, b, w) => { if (a !== b) throw new Error(`${w ?? ''} 期望 ${b}，实际 ${a}`); };

const MD_A = `# 交付\n\n## 固定事实\n\n- [2026-12-03] 用户希望被叫阿锦。\n\n## 备忘\n\n> 说明行不进库\n- [2026-12-03] 面板行高滑块范围是 24 到 56。\n`;
const MD_B = `# 另一个 agent\n\n## 称呼与关系\n\n- [2026-12-03] 不要叫主人。\n`;

let dir;
await check('准备临时目录', async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), 'lingxi-inbox-'));
  await mkdir(path.join(dir, 'brain', 'inbox'), { recursive: true });
});

await check('describeInbox：待导入数量', async () => {
  await writeFile(path.join(dir, 'brain', 'inbox', 'a.md'), MD_A, 'utf8');
  const d = await describeInbox({ memoryDir: path.join(dir, 'brain') });
  eq(d.files, 1, '一个文件');
  eq(d.total, 2, '两条可解析');
  eq(d.pending, 2, '两条待导入');
});

await check('首次导入：新增 + 备份 + 归档', async () => {
  const r = await importInbox({ memoryDir: path.join(dir, 'brain'), now: 1000 });
  eq(r.imported, 2, '导入两条');
  eq(r.archived.length, 1, '归档一个文件');
  eq(r.backup, null, '首次没有 memory.jsonl 可备份');
  const rows = await store.readJsonl(path.join(dir, 'brain', 'memory.jsonl'));
  eq(rows.length, 2, 'JSONL 两行');
  const fact = rows.find((x) => /阿锦/.test(x.text));
  eq(fact.type, 'fact', '固定事实 → fact');
  ok(fact.evidence[0].ref.includes('a.md'), 'evidence 带投递文件名');
  const event = rows.find((x) => /行高/.test(x.text));
  eq(event.type, 'event', '备忘 → event');
  ok(event.evidence[0].ref.includes('2026-12-03'), 'evidence 带日期');
  ok(!(await readdir(path.join(dir, 'brain', 'inbox'))).some((n) => n.endsWith('.md')), '投递箱里没有待处理 md');
});

await check('重复投递同一份：幂等跳过，不重复写', async () => {
  await writeFile(path.join(dir, 'brain', 'inbox', 'again.md'), MD_A, 'utf8');
  const r = await importInbox({ memoryDir: path.join(dir, 'brain'), now: 2000 });
  eq(r.imported, 0, '零新增');
  eq(r.skipped, 2, '两条被跳过');
  eq((await store.readJsonl(path.join(dir, 'brain', 'memory.jsonl'))).length, 2, '没有堆重复');
  eq(r.backup, null, '零新增时不备份');
});

await check('跨文件去重：同批次相同正文只写一次', async () => {
  await writeFile(path.join(dir, 'brain', 'inbox', 'b1.md'), MD_B, 'utf8');
  await writeFile(path.join(dir, 'brain', 'inbox', 'b2.md'), MD_B, 'utf8');
  const r = await importInbox({ memoryDir: path.join(dir, 'brain'), now: 3000 });
  eq(r.imported, 1, '只导入一条');
  eq(r.skipped, 1, '另一条跳过');
  ok(r.backup && r.backup.includes('.bak-inbox-'), '已有 memory.jsonl 时写盘前先备份');
  eq((await store.readJsonl(path.join(dir, 'brain', 'memory.jsonl'))).length, 3, '总共三条');
});

await check('忽略临时文件与隐藏文件', async () => {
  await writeFile(path.join(dir, 'brain', 'inbox', 'half.md.tmp'), MD_B, 'utf8');
  await writeFile(path.join(dir, 'brain', 'inbox', '.hidden.md'), MD_B, 'utf8');
  const r = await importInbox({ memoryDir: path.join(dir, 'brain'), now: 4000 });
  eq(r.files, 0, '一个都没处理');
  const names = await readdir(path.join(dir, 'brain', 'inbox'));
  ok(names.includes('half.md.tmp') && names.includes('.hidden.md'), '原文件都还在');
});

await check('写盘失败：文件留原地等重试，不归档', async () => {
  const original = store.appendJsonl.bind(store);
  await writeFile(path.join(dir, 'brain', 'inbox', 'bad.md'),
    '## 故障\n\n- [2026-12-03] 投递箱写盘失败的用例。\n', 'utf8');
  store.appendJsonl = async () => { throw new Error('模拟写盘失败'); };
  let r;
  try { r = await importInbox({ memoryDir: path.join(dir, 'brain'), now: 5000 }); }
  finally { store.appendJsonl = original; }
  eq(r.errors.length, 1, '记一条错误');
  eq(r.archived.length, 0, '没归档');
  ok((await readdir(path.join(dir, 'brain', 'inbox'))).includes('bad.md'), '文件还在');
});

await check('refPrefix 只进 evidence，不改稳定 id', () => {
  const e = parseHostEntries(MD_A)[0];
  const a = planImport(MD_A, [], { now: 1, refPrefix: 'a.md' }).rows[0];
  const b = planImport(MD_A, [], { now: 1, refPrefix: 'b.md' }).rows[0];
  eq(a.id, b.id, '同内容同 id');
  ok(a.evidence[0].ref.includes('a.md') && b.evidence[0].ref.includes('b.md'), '出处各带文件名');
  eq(a.id, e.id, 'id 与未带前缀时一致');
});

await check('中枢已挂自动导入（静态核对）', async () => {
  const hub = await readFile('hub/index.js', 'utf8');
  ok(hub.includes("import { importInbox } from './core/memory/inbox.js'"), '中枢没导入投递箱');
  ok(/setInterval\(run, 15_000\)/.test(hub), '没有 15 秒定时扫描');
  ok(hub.includes('clearInterval(memoryInboxTimer)'), '退出时没清定时器');
  const doc = await readFile('docs/灵溪记忆归一-外部Agent生成规范.md', 'utf8');
  ok(doc.includes('data/brain/inbox/') && doc.includes('## 3. 解析规则'), '规则文档不完整');
});

await rm(dir, { recursive: true, force: true });
const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} 通过`);
if (failed.length) process.exitCode = 1;
