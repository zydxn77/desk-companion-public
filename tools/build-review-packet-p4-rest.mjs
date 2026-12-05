// 生成 Phase 4 收尾三刀（T4.4/T4.5/T4.6）给外部模型复核的材料包
//
//   node tools/build-review-packet-p4-rest.mjs
// 产出：docs/复核材料-T4.4+T4.5+T4.6-给Qwen.md
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const linesOf = async (rel) => (await readFile(path.join(ROOT, rel), 'utf8')).split(/\r?\n/);
const render = (list, from, to) => list.slice(from, to).map((l, i) => `L${String(from + i + 1).padStart(4, '0')}  ${l}`).join('\n');

async function whole(rel) {
  const l = await linesOf(rel);
  return { text: render(l, 0, l.length), start: 1, end: l.length };
}
async function slice(rel, startMarker, endMarker) {
  const l = await linesOf(rel);
  const start = l.findIndex((x) => x.includes(startMarker));
  if (start < 0) throw new Error(`${rel}: 找不到起点 ${startMarker}`);
  let end = endMarker ? l.findIndex((x, i) => i > start && x.includes(endMarker)) : l.length;
  if (end < 0) end = l.length;
  return { text: render(l, start, end), start: start + 1, end };
}

const parts = [];
const add = (title, rel, r) => parts.push(`### ${title}\n\n文件：\`${rel}\`（第 ${r.start}–${r.end} 行）\n\n\`\`\`js\n${r.text}\n\`\`\`\n`);

add('1. Goal 聚合（状态机 + 原型链修复）', 'hub/core/goal/aggregate.js', await whole('hub/core/goal/aggregate.js'));
add('2. 目标上下文块（只读，只念已确认的）', 'hub/core/goal/context.js', await whole('hub/core/goal/context.js'));
add('3. 反思（提示词 / 解析 / 证据）', 'hub/core/reflection/index.js', await whole('hub/core/reflection/index.js'));
add('4. Context Assembly（目标块的位置）', 'hub/core/context/index.js', await whole('hub/core/context/index.js'));
add('5. Orchestrator（单条 system 与顺序）', 'hub/core/conversation/orchestrator.js', await whole('hub/core/conversation/orchestrator.js'));
add('6. brain：反思升级 + 上下文装配', 'hub/adapters/brain/index.js', await slice('hub/adapters/brain/index.js', '  // 记忆 V2：每 reflectEvery 轮把最近的对话压成 1–3 条事实', '  // 日结：每天 dailySummaryHour 之后'));
add('7. registry：goals/proposeGoal 的暴露', 'hub/registry.js', await slice('hub/registry.js', '    const caps = new Set', '    return {'));
add('8. 主动行为（按目标说，硬限制不动）', 'hub/life.js', await slice('hub/life.js', '  async function maybeProactive', '  function tick()'));

const doc = `# 复核材料：Phase 4 收尾（T4.4 上下文 / T4.5 反思 / T4.6 主动行为）—— 请外部模型独立复核

> 把本文件整份粘给 Qwen。材料已内联、带行号（形如 \`L0042\`）。
> 要求它：只列真实缺陷、给函数名与行号、没有就明说「没有」、不要改文件、不评风格。

---

## 一、背景

Windows 上的「桌面伴侣」（Node 24，Electron 壳 + Node 中枢）。前面已经做完：记忆 V2（三型 + 出处 + 可纠错）、
Goal 域（状态机，模型只能提）。这三刀把两者接起来：

- **T4.4**：目标进**上下文**（她说话时知道他正在做什么），但**不写进记忆**；只念 CONFIRMED/ACTIVE/PAUSED。
- **T4.5**：反思从对话里产出两类东西——事实（带证据，入记忆）+ **目标候选**（只能造 PROPOSED，等他点头）。
- **T4.6**：主动行为有「该看一眼」的目标时按目标说，没有才用老的那句泛泛的；**额度/间隔/时段一条没动**。

## 二、设计意图（判定时以此为准）

1. 目标只是「上下文里的几行字」，不是记忆条目；PROPOSED 不许冒充他的计划。
2. 反思里的目标候选只能 PROPOSED；模型不能确认、不能完成（这条在 Goal 域已强制，这里只判透传）。
3. 主动行为的硬限制（每日额度、最小间隔、活跃时段、他不说话才说）不许因为「有目标」被绕过。
4. 状态机修复：\`TRANSITIONS\` 改无原型对象 + \`hasOwnProperty\` 双保险，防原型链 op（\`toString\`/\`constructor\`）击穿。

## 三、材料（与源码逐字一致）

${parts.join('\n')}

## 四、请回答这四个问题

**Q1. T4.4**：目标进上下文后，有没有路径让目标被写进记忆（或让 PROPOSED 冒充他的计划）？
上下文拼装顺序与「只能一条 system」有没有被破坏？

**Q2. T4.5**：反思产出的目标候选能不能被模型直接变成 CONFIRMED？
\`proposeGoal\` 的转发会不会让适配器获得超出「只能提」的能力？事实证据是否可追溯？

**Q3. T4.6**：主动行为按目标说话时，额度/间隔/时段有没有被绕过？目标域不可用或返回垃圾数据时会不会崩？

**Q4. 状态机**：原型链 op 修好之后，还有没有别的键（status 值、\`TRANSITIONS\` 的 from、op 的大小写/空白/Unicode）
能被击穿，或者造成目标永久卡死？

## 五、输出要求

- 中文；最多 10 条；按严重程度排。
- 每条：一句话结论 + 行号 + 理由。
- 只在材料能证明的范围内下结论；材料没覆盖的，明确说「材料不足」。
- 没有就写「没有」；不要把设计取舍（目标只念几行、反思直接入事实、主动行为仍按时间触发）凑成缺陷。
- 不要提改进建议，不要重写代码，不要评价命名/风格。
`;

const out = path.join(ROOT, 'docs', '复核材料-T4.4+T4.5+T4.6-给Qwen.md');
await writeFile(out, doc, 'utf8');
console.log(`已生成 ${out}（${doc.split('\n').length} 行，${Buffer.byteLength(doc, 'utf8')} 字节）`);
