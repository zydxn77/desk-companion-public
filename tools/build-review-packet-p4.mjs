// 生成 T4.1 + T4.2（记忆分型 + 迁移）给外部模型复核的材料包
//
// 同前几个包：从源码按标记切原文、带行号；它读不了仓库，材料只能内联。
//   node tools/build-review-packet-p4.mjs
// 产出：docs/复核材料-T4.1+T4.2-给Qwen.md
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

add('1. 记忆模块 V2（三型 / 出处 / 生命周期 / 纠错 / 双读 / 墓碑）', 'hub/core/memory/index.js', await whole('hub/core/memory/index.js'));
add('2. 迁移脚本（备份 / 幂等 / 回滚）', 'tools/migrate-memory.mjs', await whole('tools/migrate-memory.mjs'));
add('3. brain 对记忆的调用点（月结那段：新老字段都认）', 'hub/adapters/brain/index.js', await slice('hub/adapters/brain/index.js', '  // 月结：每月 1 日把「上个月的日结」合并成', '  // 日结：每天 dailySummaryHour 之后'));

const doc = `# 复核材料：记忆 V2 + 迁移（V2 T4.1 / T4.2）—— 请外部模型独立复核

> 把本文件整份粘给 Qwen。材料已内联、带行号（形如 \`L0042\`）。
> 要求它：只列真实缺陷、给函数名与行号、没有就明说「没有」、不要改文件、不评风格。

---

## 一、背景

这是 Windows 上一个「桌面伴侣」项目（Node 24，Electron 壳 + Node 中枢 hub）。
她（AI）有一层长期记忆，刚从 V1 升级到 V2：

- **V1 的记忆**：一行一条 \`{id, ts, source, text}\`，文件 \`facts.jsonl\`；召回按「0.85^天 × 命中加成」。
- **V2 的记忆**：三型（\`fact\` / \`event\` / \`preference\`）+ 出处（\`source\` / \`evidence\` / \`confidence\` / \`importance\`）
  + 生命周期（\`status\` = active/superseded/retracted/expired/deleted，\`validUntil\`）
  + 纠错留痕（\`revisions\`：edited / retracted / confirmed，旧正文进 \`prevText\`）。
- **存储**：新文件 \`memory.jsonl\`；老文件 \`facts.jsonl\` **仍然会读**（按 id 去重，新文件优先），
  所以不迁移也能跑。被 \`forget()\` 硬删的 id 会写一条 \`status:'deleted'\` 的「墓碑」压住老文件，防止删了又复活。
- **迁移脚本**：备份老文件 → 按 id 去重搬进新文件 → 原子写；幂等（重复跑不翻倍）、可回滚（还原备份即可）。

## 二、设计意图（判定时以此为准）

1. 老 API 必须继续能用：\`add(text, source)\` / \`forget\` / \`recall\` / \`promptBlock\` 的语义不变。
2. 过期（\`validUntil\`）与撤回（\`retracted\`）的记录**不许**进召回、**不许**进提示词。
3. 硬删要彻底：删掉的 id 重启后不许被双读捞回来。
4. 迁移不许丢数据、不许重复、必须能回滚。
5. 字段从 \`ts\` 改叫 \`createdAt\`，但老数据只有 \`ts\`；所有读取点都必须两个都认。

## 三、材料（与源码逐字一致）

${parts.join('\n')}

## 四、请回答这四个问题

**Q1. 双读与删除**：\`memory.jsonl\` + \`facts.jsonl\` 按 id 去重的方案，有没有路径能让 \`forget()\` 掉的记录重启后复活？
或者让 \`correct()/retract()\` 的结果被老文件覆盖？给调用链与行号。

**Q2. 生命周期**：\`status\` 与 \`validUntil\` 的过滤在 \`recall/list/promptBlock\` 里是否一致？
有没有哪条路径能把过期/撤回的记录喂进提示词，或者让它们参与召回打分？

**Q3. 迁移**：备份、幂等、回滚、以及「迁移时中枢正在写记忆」这种并发，有没有真实风险？给行号。

**Q4. 字段兼容**：V2 用 \`createdAt\`、老数据用 \`ts\`。材料里这些读取点还有没有会因此静默失效的？（只判材料范围）

## 五、输出要求

- 中文；最多 10 条；按严重程度排。
- 每条：一句话结论 + 行号 + 理由。
- 只在材料能证明的范围内下结论；材料没覆盖的，明确说「材料不足」。
- 没有就写「没有」；不要把设计取舍（双读过渡期、墓碑、\`add\` 兼容旧签名）凑成缺陷。
- 不要提改进建议，不要重写代码，不要评价命名/风格。
`;

const out = path.join(ROOT, 'docs', '复核材料-T4.1+T4.2-给Qwen.md');
await writeFile(out, doc, 'utf8');
console.log(`已生成 ${out}（${doc.split('\n').length} 行，${Buffer.byteLength(doc, 'utf8')} 字节）`);
