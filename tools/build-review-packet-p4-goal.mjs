// 生成 T4.3（Goal 域）给外部模型复核的材料包
//
//   node tools/build-review-packet-p4-goal.mjs
// 产出：docs/复核材料-T4.3-给Qwen.md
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

add('1. Goal 聚合（状态机 + 谁能转移）', 'hub/core/goal/aggregate.js', await whole('hub/core/goal/aggregate.js'));
add('2. Goal 仓库（追加式、按 id 取最后一行）', 'hub/core/goal/repository.js', await whole('hub/core/goal/repository.js'));
add('3. Goal 服务（唯一写入口）', 'hub/core/goal/service.js', await whole('hub/core/goal/service.js'));
add('4. 中枢动作（创建 / 推进 / 列表）', 'hub/actions.js', await slice('hub/actions.js', "    if (id === 'hub/goalCreate') {", "    if (id === 'hub/permissionGrant') {"));
add('5. 中枢接线（goals 怎么建、怎么给 ActionManager）', 'hub/index.js', await slice('hub/index.js', '  // V2 T4.3：目标域', '  const observationGateway'));
add('6. 测试断言了什么', 'test/goal.test.mjs', await whole('test/goal.test.mjs'));

const doc = `# 复核材料：Goal 域（V2 T4.3）—— 请外部模型独立复核

> 把本文件整份粘给 Qwen。材料已内联、带行号（形如 \`L0042\`）。
> 要求它：只列真实缺陷、给函数名与行号、没有就明说「没有」、不要改文件、不评风格。

---

## 一、背景

Windows 上的「桌面伴侣」（Node 24，Electron 壳 + Node 中枢）。她（AI）现在有记忆（三型 + 出处 + 可纠错），
刚新增 **Goal 域**：目标不是记忆的分类字段，而是独立领域对象，有自己的状态机：

\`\`\`
PROPOSED → CONFIRMED → ACTIVE → { PAUSED, COMPLETED, ABANDONED, EXPIRED }
\`\`\`

## 二、设计意图（判定时以此为准）

1. **模型只能提**：\`by:'brain'/'model'/'llm'\` 只能造出 PROPOSED、只能提进度建议；
   任何状态转移（确认/激活/暂停/恢复/完成/放弃）都必须由用户（\`by:'user'\`）或系统到期（\`by:'hub'\`）触发。
2. **状态机只有一个入口**：\`applyTransition()\`，调用方不许直接改 \`status\`。
3. **落盘是追加式**：\`goals.jsonl\` 一行一个快照，同一 id 后写的覆盖先写的；读的时候取最后一行。
4. **不删目标**：终态（完成/放弃/过期）保留记录；\`drop()\` 只给测试与显式清理用。
5. **与记忆/观察分开**：Goal 不写 memory、不写 observation。

## 三、材料（与源码逐字一致）

${parts.join('\n')}

## 四、请回答这四个问题

**Q1. 状态机**：有没有路径能绕过 \`applyTransition\` 直接改状态？或者让 \`PROPOSED\` 变成 \`CONFIRMED/COMPLETED\`？
或者让终态（COMPLETED/ABANDONED/EXPIRED）复活？给调用链与行号。

**Q2. 「模型只能提」**：\`by\` 从 \`hub/goalUpdate\` 的 payload 透传到服务，有没有办法让模型通过
\`progress\` 分支、\`by\` 的其他取值（大小写、空白、别名）、或别的入口改到状态？给行号。

**Q3. 仓库**：追加式 + 按 id 取最后一行，会不会丢记录、读到半行、或重载后状态倒退？
\`drop()\` 的实现有没有真实风险（比如并发、丢别的目标、临时文件冲突）？

**Q4. 边界**：Goal 会不会意外写进记忆或观察？\`hub/goalUpdate\` 的 payload 有没有注入面
（例如 \`by\`/\`status\` 被透传到不该去的地方）？

## 五、输出要求

- 中文；最多 10 条；按严重程度排。
- 每条：一句话结论 + 行号 + 理由。
- 只在材料能证明的范围内下结论；材料没覆盖的，明确说「材料不足」。
- 没有就写「没有」；不要把设计取舍（追加式快照、终态不删、progress 允许模型提）凑成缺陷。
- 不要提改进建议，不要重写代码，不要评价命名/风格。
`;

const out = path.join(ROOT, 'docs', '复核材料-T4.3-给Qwen.md');
await writeFile(out, doc, 'utf8');
console.log(`已生成 ${out}（${doc.split('\n').length} 行，${Buffer.byteLength(doc, 'utf8')} 字节）`);
