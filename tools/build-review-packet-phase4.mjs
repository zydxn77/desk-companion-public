// 生成 Phase 4 全量复核材料（T4.1–T4.6 一次性）
//
// 他要「Phase 4 做完一次性出」——把六刀的材料合成一份，不让 Qwen 拼碎片。
//   node tools/build-review-packet-phase4.mjs
// 产出：docs/复核材料-Phase4-全量-给Qwen.md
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

// T4.1 / T4.2
add('1. 记忆 V2（三型 / 出处 / 生命周期 / 纠错 / 双读 / 墓碑）', 'hub/core/memory/index.js', await whole('hub/core/memory/index.js'));
add('2. 记忆迁移（备份 / 幂等 / 追加式 / 回滚说明）', 'tools/migrate-memory.mjs', await whole('tools/migrate-memory.mjs'));
// T4.3
add('3. Goal 聚合（状态机 + 原型链修复 + checked）', 'hub/core/goal/aggregate.js', await whole('hub/core/goal/aggregate.js'));
add('4. Goal 仓库（追加式 / 坏行修复 / 墓碑 drop）', 'hub/core/goal/repository.js', await whole('hub/core/goal/repository.js'));
add('5. Goal 服务（唯一写入口 / 按 id 串行 / 不可用降级）', 'hub/core/goal/service.js', await whole('hub/core/goal/service.js'));
// T4.4
add('6. 目标上下文块（只念已确认的）', 'hub/core/goal/context.js', await whole('hub/core/goal/context.js'));
add('7. Context Assembly（目标块的位置）', 'hub/core/context/index.js', await whole('hub/core/context/index.js'));
add('8. Orchestrator（单条 system 与顺序）', 'hub/core/conversation/orchestrator.js', await whole('hub/core/conversation/orchestrator.js'));
// T4.5
add('9. 反思（提示词 / 解析 / 证据）', 'hub/core/reflection/index.js', await whole('hub/core/reflection/index.js'));
add('10. brain：反思升级 + 内部指令 + 目标上下文', 'hub/adapters/brain/index.js', await slice('hub/adapters/brain/index.js', '  // 记忆 V2：每 reflectEvery 轮把最近的对话压成 1–3 条事实', '  // 日结：每天 dailySummaryHour 之后'));
// T4.6
add('11. 主动行为（按目标说，硬限制不动）', 'hub/life.js', await slice('hub/life.js', '  async function maybeProactive', '  function tick()'));
// 接线
add('12. registry：能力门与 goals/proposeGoal 暴露', 'hub/registry.js', await slice('hub/registry.js', '    const caps = new Set', '    return {'));
add('13. actions：goal 动作与来源绑定', 'hub/actions.js', await slice('hub/actions.js', "    if (id === 'hub/goalCreate') {", "    if (id === 'hub/permissionGrant') {"));
add('14. actions：#goalBy 与指标', 'hub/actions.js', await slice('hub/actions.js', '  // 目标的来源：先看', '  // 观察治理的两个指标'));

const doc = `# 复核材料：Phase 4 全量（记忆 V2 / 迁移 / Goal 域 / 上下文 / 反思 / 主动行为）

> 把本文件整份粘给 Qwen。材料已内联、带行号（形如 \`L0042\`）。
> 要求它：只列真实缺陷、给函数名与行号、没有就明说「没有」、不要改文件、不评风格。

---

## 一、背景

Windows 上的「桌面伴侣」（Node 24，Electron 壳 + Node 中枢 hub，模块化单体）。
Phase 1（Core 边界）、Phase 2（Action Protocol）、Phase 3（Permission + Observation）已收口。
**Phase 4 这次一次做完**，六刀：

| 刀 | 做了什么 |
|---|---|
| T4.1 | 记忆三型（fact/event/preference）+ 出处（source/evidence/confidence/importance）+ 生命周期（active/superseded/retracted/expired/deleted + validUntil）+ 纠错留痕 |
| T4.2 | 迁移：\`facts.jsonl\` → \`memory.jsonl\`，双读、墓碑、备份、幂等、追加式、回滚说明 |
| T4.3 | Goal 域：状态机 \`PROPOSED→CONFIRMED→ACTIVE→{PAUSED,COMPLETED,ABANDONED,EXPIRED}\`，模型只能提 |
| T4.4 | 目标进上下文（只读，只念已确认的；不复制进记忆） |
| T4.5 | 反思产出「事实（带证据）+ 目标候选（只能 PROPOSED）」 |
| T4.6 | 主动行为有「该看一眼」的目标时按目标说；额度/间隔/时段不动 |

## 二、设计意图（判定时以此为准）

1. 模型只能提：Goal 只能造 PROPOSED；确认/完成/放弃只有用户能做；\`by\` 不许缺省。
2. 看见 ≠ 记住：观察推断不能自动进记忆；目标也不许被复制进记忆（包括借主动行为的提示词绕进去）。
3. 来源绑定请求源：\`origin='brain'\` 时 payload 写 user 也不算。
4. 硬限制优先：主动行为的每日额度/最小间隔/活跃时段不许被「有目标」绕过。
5. 数据要能回头：记忆硬删要有墓碑且连老文件一起删；迁移要能回滚且回滚指令必须与实际影响一致。
6. 状态机不许被键名击穿：\`op\` 取 \`constructor/toString/__proto__\` 之类必须拒。

## 三、材料（与源码逐字一致）

${parts.join('\n')}

## 四、请回答这六个问题

**Q1. 记忆（T4.1/T4.2）**：\`forget\` 掉的记录有没有路径在重启/回滚后复活？\`correct/retract\` 会不会被老文件覆盖？
双读与墓碑的组合还有没有漏的 id 形状（缺 id、id 冲撞、墓碑被重写掉）？

**Q2. 迁移（T4.2）**：备份、幂等、追加式写、回滚说明，四者与实际行为是否一致？
迁移与中枢并发时还有没有丢写窗口？\`--force\` 的实际风险说清没有？

**Q3. Goal 状态机（T4.3）**：除了原型链 op，还有没有键（status 值、\`TRANSITIONS\` 的 from、op 大小写/空白/Unicode）
能击穿转移守卫或造成永久卡死？\`checked\` 这个新 op 有没有引入新的越权面？

**Q4. 上下文（T4.4）**：目标进上下文后，有没有路径让它被写进记忆（包括借主动行为提示词、反思提示词的间接路径）？
PROPOSED 会不会冒充他的计划？单条 system 与拼装顺序有没有被破坏？

**Q5. 反思（T4.5）**：反思产出的目标候选能不能被模型变成 CONFIRMED？
事实证据够不够定位到原话？「目标标题被回吐成事实」这类过滤还有没有漏的形状？

**Q6. 主动行为（T4.6）**：额度/间隔/时段有没有被绕过？目标域不可用、返回垃圾、同一目标长期占位时会不会崩或一直打扰？

## 五、输出要求

- 中文；最多 12 条；按严重程度排。
- 每条：一句话结论 + 行号 + 理由。
- 只在材料能证明的范围内下结论；材料没覆盖的，明确说「材料不足」。
- 没有就写「没有」；不要把设计取舍（追加式快照、终态不删、反思事实直接入记忆、主动行为仍按时间触发）凑成缺陷。
- 不要提改进建议，不要重写代码，不要评价命名/风格。
`;

const out = path.join(ROOT, 'docs', '复核材料-Phase4-全量-给Qwen.md');
await writeFile(out, doc, 'utf8');
console.log(`已生成 ${out}（${doc.split('\n').length} 行，${Buffer.byteLength(doc, 'utf8')} 字节）`);
