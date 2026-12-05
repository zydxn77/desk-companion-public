// 生成 Phase 5（事件进上下文 + 主动行为依据）给外部模型复核的材料包
//
//   node tools/build-review-packet-phase5.mjs
// 产出：docs/复核材料-Phase5-给Qwen.md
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

add('1. 事件环（订阅 / 过滤 / 时间窗 / 拼块）', 'hub/core/context/events.js', await whole('hub/core/context/events.js'));
add('2. Context Assembly（事件块的位置）', 'hub/core/context/index.js', await whole('hub/core/context/index.js'));
add('3. Orchestrator（单条 system 与顺序）', 'hub/core/conversation/orchestrator.js', await whole('hub/core/conversation/orchestrator.js'));
add('4. brain：getEventBlock 与上下文装配', 'hub/adapters/brain/index.js', await slice('hub/adapters/brain/index.js', '    this._context = createContextAssembler({', '  async stop()'));
add('5. 主动行为（有目标按目标，没有按刚才的结果）', 'hub/life.js', await slice('hub/life.js', '  async function maybeProactive', '  function tick()'));
add('6. registry：events 门面', 'hub/registry.js', await slice('hub/registry.js', '    const caps = new Set', '      ask: (text, meta)'));
add('7. hub：EventRing 创建与接线', 'hub/index.js', await slice('hub/index.js', '  // Phase 5：最近发生的事', '  const life = makeLife'));
add('8. 测试断言了什么', 'test/phase5.test.mjs', await whole('test/phase5.test.mjs'));

const doc = `# 复核材料：Phase 5（事件进上下文 + 主动行为依据换成 Context+Goal）

> 把本文件整份粘给 Qwen。材料已内联、带行号（形如 \`L0042\`）。
> 要求它：只列真实缺陷、给函数名与行号、没有就明说「没有」、不要改文件、不评风格。

---

## 一、背景

Windows 上的「桌面伴侣」（Node 24，Electron 壳 + Node 中枢）。Phase 1–4 已收口
（Core 边界 / Action Protocol / 权限+观察 / 记忆 V2 + Goal 域 + 目标进上下文 + 反思 + 主动行为按目标）。

原计划里 **Phase 5 = T4.4 的「事件」半边 + T4.6 的「依据换成 Context+Goal」**。这一刀补的正是这半边：

- **事件环**（\`core/context/events.js\`）：订阅总线，只留 \`action\`（终态）/ \`notice\` / \`session\`，
  指标与 stream 不进；上限 80 条；上下文里只念两小时内、最多三条。
- **上下文**：system 顺序变成 人格 → 工具 → 记忆 → 目标 → **事件** → 外部 system，仍然只有一条 system。
- **主动行为**：有「该看一眼」的目标按目标说；没有目标时看「刚才的动作结果」（做成/没做成）；
  都没有才用原来那句泛泛的。**额度/间隔/时段一条没动**。
- **无价值的东西不打扰**：指标、空观察、很旧的事件都不进提示词，观察（候选）也不被主动行为消费。

## 二、设计意图（判定时以此为准）

1. 事件只是「上下文里的几行字」，不是记忆；从事件里不派生任何记忆条目。
2. 只有**有结果**的事件配当主动开口的理由（action 的 done/failed）；指标、流、过程态不算。
3. 主动行为的硬限制（每日额度、最小间隔、活跃时段、他不说话才说）不许因新依据被绕过。
4. 事件环只读、有上限、有时间窗；适配器拿到的只是 \`recent()\` 门面。

## 三、材料（与源码逐字一致）

${parts.join('\n')}

## 四、请回答这四个问题

**Q1. 事件环**：订阅/取消订阅有没有泄漏？\`recent()\` 的时间窗/kinds/limit 有没有让过程态或指标漏进上下文，
或把该留的事件挤掉？

**Q2. 上下文**：事件进上下文后，有没有路径让事件内容被写进记忆？事件块为空时会不会多一条空 system、
或破坏「只有一条 system」？

**Q3. 主动行为**：新依据会不会把无价值的东西（指标、空观察、很旧的事件、别人的动作）当理由去打扰他？
额度/间隔/时段有没有被这条新依据绕过？

**Q4. 接线**：hub 里 EventRing 的生命周期（shutdown 停不停）、registry 门面是否只读、
\`ctx.events\` 对没有该能力的适配器是否暴露过多？

## 五、输出要求

- 中文；最多 10 条；按严重程度排。
- 每条：一句话结论 + 行号 + 理由。
- 只在材料能证明的范围内下结论；材料没覆盖的，明确说「材料不足」。
- 没有就写「没有」；不要把设计取舍（只留三类事件、两条时间窗、仍按时间触发）凑成缺陷。
- 不要提改进建议，不要重写代码，不要评价命名/风格。
`;

const out = path.join(ROOT, 'docs', '复核材料-Phase5-给Qwen.md');
await writeFile(out, doc, 'utf8');
console.log(`已生成 ${out}（${doc.split('\n').length} 行，${Buffer.byteLength(doc, 'utf8')} 字节）`);
