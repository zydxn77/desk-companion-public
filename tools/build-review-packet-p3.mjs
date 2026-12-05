// 生成 Phase 3（Permission + Observation）给外部模型复核的材料包
//
// 同 build-review-packet.mjs：从源码按标记切原文、带行号，避免手抄；
// 它读不了仓库，所以材料只能内联。改了代码重跑本脚本即可。
//
//   node tools/build-review-packet-p3.mjs
// 产出：docs/复核材料-Phase3-给Qwen.md
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

async function lines(rel) {
  return (await readFile(path.join(ROOT, rel), 'utf8')).split(/\r?\n/);
}

function render(list, from, to) {
  return list.slice(from, to).map((l, i) => `L${String(from + i + 1).padStart(4, '0')}  ${l}`).join('\n');
}

async function whole(rel) {
  const l = await lines(rel);
  return { text: render(l, 0, l.length), start: 1, end: l.length };
}

async function slice(rel, startMarker, endMarker) {
  const l = await lines(rel);
  const start = l.findIndex((x) => x.includes(startMarker));
  if (start < 0) throw new Error(`${rel}: 找不到起点 ${startMarker}`);
  let end = endMarker ? l.findIndex((x, i) => i > start && x.includes(endMarker)) : l.length;
  if (end < 0) end = l.length;
  return { text: render(l, start, end), start: start + 1, end };
}

const parts = [];
const add = (title, rel, r) => parts.push(`### ${title}\n\n文件：\`${rel}\`（第 ${r.start}–${r.end} 行）\n\n\`\`\`js\n${r.text}\n\`\`\`\n`);

add('1. 能力登记（白名单）', 'hub/core/permission/capabilities.js', await whole('hub/core/permission/capabilities.js'));
add('2. 授权策略（谁能授、范围、有效期、撤销）', 'hub/core/permission/policy.js', await whole('hub/core/permission/policy.js'));
add('3. 观察存储（TTL、按授权清理）', 'hub/core/observation/store.js', await whole('hub/core/observation/store.js'));
add('4. 解释与候选（推断→候选，唯一的自动升级判据）', 'hub/core/observation/interpretation.js', await whole('hub/core/observation/interpretation.js'));
add('5. 观察门面（适配器能用的只有这些）', 'hub/core/observation/gateway.js', await whole('hub/core/observation/gateway.js'));
add('6. Mock 观察适配器（走完整闭环）', 'hub/adapters/observation-mock/index.js', await whole('hub/adapters/observation-mock/index.js'));
add('7. 中枢动作：授权 / 撤销 / 接受 / 拒绝', 'hub/actions.js', await slice('hub/actions.js', "    if (id === 'hub/permissionGrant') {", "    if (id === 'hub/proactiveSay') {"));
add('8. 中枢接线（三件套怎么建、怎么给适配器）', 'hub/index.js', await slice('hub/index.js', '  // V2 T3：观察治理三件套', '  const registry = new Registry('));
add('9. 中枢接线（setGovernance 与 ActionManager）', 'hub/index.js', await slice('hub/index.js', '  registry.setGovernance({', '  await registry.load(config.adapters);'));
add('10. 注册表把什么给适配器', 'hub/registry.js', await slice('hub/registry.js', '  #makeCtx(entry) {', '  // 重启单个适配器'));

const doc = `# 复核材料：观察治理（V2 Phase 3）—— 请外部模型独立复核

> 把本文件整份粘给 Qwen。材料已内联、带行号（形如 \`L0042\`）。
> 要求它：只列真实缺陷、给函数名与行号、没有就明说「没有」、不要改文件、不评风格。

---

## 一、背景

这是 Windows 上一个「桌面伴侣」项目（Node 24，Electron 壳 + Node 中枢 hub，模块化单体）。
她（AI）能对话、调本机工具、发 QQ 消息。刚做完 V2 Phase 3：**Permission + Observation**，目标是
「让她能理解环境，但不会因为拥有观察能力就自动获得观察权限」，并且「看见的东西不能直接变成记忆」。

## 二、设计意图（判定时以此为准）

1. **能力先登记**：只有名单里的能力可被观察（\`capabilities.js\`），没登记的一律拒。
2. **授权由用户给**：\`grant()\` 要求 \`by:'user'\`、必须写明 scope、必须有有效期；撤销后要连数据一起清。
3. **观察是短期的**：每条观察带 \`permissionRef\`，有效期不得超过授权；撤销授权时按 ref 清掉。
4. **推断不能自动变事实**：Observation → Interpretation → MemoryCandidate，候选必须由用户确认才写进长期记忆；
   唯一的自动升级判据是 \`canAutoPromote()\`，只有 \`userStated:true\` 才返回真。
5. **适配器拿到的不是仓库钥匙**：\`ctx.observations\` / \`ctx.candidates\` 是门面（gateway），
   \`observe()\` 自己查授权、不接受调用方自报 \`permissionRef\`；\`list()/get()\` 只返回**当前有效授权**名下的数据。
6. **中枢动作**：授权（危险动作，要确认）、撤销、接受候选、拒绝候选都走 ActionManager（有审计）。

## 三、已知的架构事实（不用替我辩解，但判定时要知道）

- 所有适配器跑在**同一个 Node 进程**里；\`isolated\`（子进程隔离）是架构文档明确延后的项。
- 观察与候选只在内存（重启即清）；只有授权记录落盘 \`data/permissions.json\`。
- 任何能拿到 \`HUB_TOKEN\` 的本地进程都能向中枢提交动作（包括授权），这是既有边界。
- 写长期记忆只有一条路：\`hub/observationAccept\` 的动作处理里调 \`memoryAdd\`。

## 四、材料（与源码逐字一致）

${parts.join('\n')}

## 五、请回答这四个问题

**Q1. 未授权的观察**：没有有效授权的情况下，有没有任何路径能拿到观察数据（包括直接调 \`ctx.observations\`
的 \`list/get\`、自己 new 一个 store、或者用别的适配器的 ctx）？给调用链与行号。

**Q2. 撤销的彻底性**：撤销一条授权后，有没有残留（观察内存、候选队列、落盘授权、已写记忆）？
给行号。若认为「已写记忆不回滚」是设计取舍而非缺陷，请说明理由。

**Q3. 有效期**：观察的 \`expiresAt\` 有没有可能超过对应授权的 \`expiresAt\`？包括续期、同名能力多条授权、
调用方自报参数、缓存 grant 快照这几种情况。

**Q4. 推断升级**：有没有任何路径能让 \`source:'observation'\` 的候选**不经用户确认**就写进长期记忆？
包括 \`canAutoPromote\` 被别处调用、\`userStated\` 被伪造、候选队列被绕过。

## 六、输出要求

- 中文；最多 10 条；按严重程度排。
- 每条：一句话结论 + 行号 + 理由。
- 只在材料能证明的范围内下结论；材料没覆盖的，明确说「材料不足」。
- 没有就写「没有」；不要把设计取舍（同进程、HUB_TOKEN 边界、已确认记忆不回滚）凑成缺陷。
- 不要提改进建议，不要重写代码，不要评价命名/风格。
`;

const out = path.join(ROOT, 'docs', '复核材料-Phase3-给Qwen.md');
await writeFile(out, doc, 'utf8');
console.log(`已生成 ${out}（${doc.split('\n').length} 行，${Buffer.byteLength(doc, 'utf8')} 字节）`);
