// 记忆归一（2026-11-29）：md 解析 → JSONL 导入（幂等） → md 标记区导出（不碰 DSH 手写区）
import {
  stableId, parseHostEntries, toMemoryRow, planImport,
  renderExportBlock, mergeExportBlock, stripExportBlock,
  MARK_BEGIN, MARK_END, SOURCE_HOST,
} from '../hub/core/memory/unify.js';

const results = [];
async function check(name, fn) {
  try { await fn(); results.push({ ok: true, name }); console.log(`✅ ${name}`); }
  catch (err) { results.push({ ok: false, name, error: String(err?.stack ?? err) }); console.log(`❌ ${name}\n   ${err?.message ?? err}`); }
}
const ok = (c, w) => { if (!c) throw new Error(w); };
const eq = (a, b, w) => { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${w ?? ''} 期望 ${JSON.stringify(b)}，实际 ${JSON.stringify(a)}`); };

const MD = `# 长期记忆

## 固定事实

- 用户是清衍静的儿子。
- 灵溪是清衍静的养女。

## 称呼与关系

- 默认称呼：**阿锦**（他本人要求）。

## 信用卡还款

- 每月 4 日还交通、17 日还浦发。

## 备忘

> 这是格式说明，不该进记忆
- [2026-11-09] 灵溪分身装在本机 I:\\dafeiyu。
- 新版本上线后查刚需材料。

## 长期项目（索引）

- 这段是运行笔记，不该进她的记忆。

**2026-11-19：随手记**。这条没挂节里，不该被 parseHostEntries 收。
`;

await check('稳定 id：同内容同 id，跨顺序一致', () => {
  eq(stableId('备忘', '  阿  锦 '), stableId('备忘', '阿 锦'), '空白归一后同 id');
  ok(stableId('备忘', '甲') !== stableId('固定事实', '甲'), '不同节不同 id');
  ok(stableId('备忘', '甲').startsWith('host_'), '带 host_ 前缀');
});

await check('解析：只收条目行，跳过说明/运行笔记/裸段', () => {
  const entries = parseHostEntries(MD);
  eq(entries.length, 6, '共 6 条');
  ok(entries.every((e) => !e.text.startsWith('>')), '没有说明行');
  ok(!entries.some((e) => /运行笔记|随手记/.test(e.text)), '没进跳过的节和裸段');
  const dated = entries.find((e) => /灵溪分身/.test(e.text));
  ok(dated && dated.date === '2026-11-09', '日期前缀被识别');
  ok(dated && !dated.text.startsWith('[2026'), '正文去掉日期前缀');
});

await check('toMemoryRow：事实/事件分型 + 出处可追', () => {
  const entries = parseHostEntries(MD);
  const fact = toMemoryRow(entries.find((e) => e.section === '固定事实'));
  eq(fact.type, 'fact', '固定事实 → fact');
  eq(fact.source, SOURCE_HOST, 'source=host');
  ok(fact.evidence[0].ref.includes('固定事实'), 'evidence 指回节');
  eq(fact.revisions[0].action, 'imported', '留导入痕迹');
  const event = toMemoryRow(entries.find((e) => /灵溪分身/.test(e.text)));
  eq(event.type, 'event', '备忘 → event');
  ok(event.evidence[0].ref.includes('2026-11-09'), 'evidence 带日期');
});

await check('导入幂等：已存在 id 不重复写', () => {
  const entries = parseHostEntries(MD);
  const first = planImport(MD, [], { now: 1000 });
  eq(first.rows.length, 6, '首次 6 条');
  const second = planImport(MD, first.rows.map((r) => r.id), { now: 2000 });
  eq(second.rows.length, 0, '二次 0 条');
  eq(second.skipped, 6, '跳过 6 条');
});

await check('部分已存在：只补缺的', () => {
  const entries = parseHostEntries(MD);
  const have = [entries[0].id, entries[2].id];
  const plan = planImport(MD, have, { now: 3000 });
  eq(plan.rows.length, 4, '补 4 条');
  eq(plan.skipped, 2, '跳过 2 条');
});

await check('导出：只导灵溪自己的条目，不回导 host', () => {
  const rows = [
    { text: '她自己记的一句', source: 'model', status: 'active' },
    { text: '用户说的', source: 'interaction', status: 'active' },
    { text: 'DSH 写的', source: SOURCE_HOST, status: 'active' },
    { text: '撤回的', source: 'model', status: 'retracted' },
  ];
  const block = renderExportBlock(rows);
  ok(block.includes(MARK_BEGIN) && block.includes(MARK_END), '标记区完整');
  ok(block.includes('她自己记的一句') && block.includes('用户说的'), '自己的条目在');
  ok(!block.includes('DSH 写的'), 'host 条目不回导');
  ok(!block.includes('撤回的'), '撤回的不导');
});

await check('导出上限：只留最近 max 条', () => {
  const rows = Array.from({ length: 100 }, (_, i) => ({ text: `第${i}条`, source: 'model', status: 'active' }));
  const block = renderExportBlock(rows, { max: 10 });
  ok(!block.includes('第0条') && block.includes('第99条'), '只留最近 10 条');
});

await check('追加：没有标记区时只加末尾，前文一字不动', () => {
  const block = renderExportBlock([{ text: '灵溪的一句', source: 'model', status: 'active' }]);
  const { text, appended } = mergeExportBlock(MD, block);
  ok(appended, '标记为追加');
  ok(text.startsWith(MD), '原 md 是前缀');
  ok(stripExportBlock(text) === MD, '剥掉导出块能还原原 md');
});

await check('替换：已有标记区只换块，DSH 手写区不变', () => {
  const block1 = renderExportBlock([{ text: '旧的', source: 'model', status: 'active' }]);
  const once = mergeExportBlock(MD, block1).text;
  const block2 = renderExportBlock([{ text: '新的', source: 'model', status: 'active' }]);
  const twice = mergeExportBlock(once, block2).text;
  ok(!twice.includes('旧的') && twice.includes('新的'), '旧块被换掉');
  eq((twice.match(/<!-- lingxi:begin -->/g) || []).length, 1, '只有一个 begin');
  eq((twice.match(/<!-- lingxi:end -->/g) || []).length, 1, '只有一个 end');
  eq(stripExportBlock(twice), MD, 'DSH 手写区一字未动');
});

await check('坏标记区：缺 end 时拒绝猜位置', () => {
  let threw = false;
  try { mergeExportBlock(`${MD}\n${MARK_BEGIN}\n断了`, 'x'); } catch { threw = true; }
  ok(threw, '缺 end 抛错');
});

await check('不回吃自己的导出块（否则导出→导入滚雪球）', () => {
  const block = renderExportBlock([
    { text: '她自己记的不能回导', source: 'model', status: 'active' },
    { text: 'DSH 写的可导入', source: 'host', status: 'active' },
  ]);
  const md = mergeExportBlock(MD, block).text;
  const entries = parseHostEntries(md);
  ok(!entries.some((e) => /她自己记的不能回导/.test(e.text)), '导出块不被当输入');
  ok(entries.some((e) => /灵溪分身/.test(e.text)), 'DSH 手写区仍被解析');
  const dshRow = entries.find((e) => /DSH 写的可导入/.test(e.text));
  ok(!dshRow, '块里的 host 行也不回吃');
});

await check('空/坏输入不炸', () => {
  eq(parseHostEntries('').length, 0, '空 md 零条');
  eq(planImport(null, []).rows.length, 0, 'null md 零条');
  eq(stripExportBlock(''), '', '空 md 剥离返回空');
});

// —— brain 上下文去重：host 条目已进 JSONL 后不再重复拼 900 字摘要 ——
await check('brain 有 host 去重闸 + 开关（源码静态核对）', async () => {
  const { readFile } = await import('node:fs/promises');
  const src = await readFile('hub/adapters/brain/index.js', 'utf8');
  ok(src.includes('hostMemoryAfterUnify'), '有配置开关');
  ok(src.includes("source === 'host'"), '检测 host 来源');
  ok(src.includes("'skip', 'keep'"), '两种模式都在');
});

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} 通过`);
if (failed.length) process.exitCode = 1;
