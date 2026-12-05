// 生成「给外部模型（无工具）复核」的材料包
//
// 为什么用脚本而不是手贴：复核材料必须与源码逐字一致，手抄会出错；
// 而且它读不了仓库，材料只能整份内联，所以每行带行号，方便它指位置。
//
//   node tools/build-review-packet.mjs
// 产出：docs/复核材料-T2.3-给Qwen.md
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

async function slice(rel, startMarker, endMarker) {
  const raw = await readFile(path.join(ROOT, rel), 'utf8');
  const lines = raw.split(/\r?\n/);
  const start = lines.findIndex((l) => l.includes(startMarker));
  if (start < 0) throw new Error(`${rel}: 找不到起点 ${startMarker}`);
  let end = endMarker ? lines.findIndex((l, i) => i > start && l.includes(endMarker)) : lines.length;
  if (end < 0) end = lines.length;
  const body = lines.slice(start, end);
  return { text: body.map((l, i) => `L${String(start + i + 1).padStart(4, '0')}  ${l}`).join('\n'), start: start + 1, end };
}

async function whole(rel) {
  const raw = await readFile(path.join(ROOT, rel), 'utf8');
  const lines = raw.split(/\r?\n/);
  return { text: lines.map((l, i) => `L${String(i + 1).padStart(4, '0')}  ${l}`).join('\n'), start: 1, end: lines.length };
}

const parts = [];
const add = (title, rel, r) => parts.push(`### ${title}\n\n文件：\`${rel}\`（第 ${r.start}–${r.end} 行）\n\n\`\`\`js\n${r.text}\n\`\`\`\n`);

add('1. 注册表的能力门（谁能执行）', 'hub/registry.js', await slice('hub/registry.js', '  #makeCtx(entry) {', '  // 重启单个适配器'));
add('2. 确认判定与暂存', 'hub/core/action/confirm.js', await whole('hub/core/action/confirm.js'));
add('3. 意图执行器（意图 → 请求 → 执行）', 'hub/core/action/executor.js', await whole('hub/core/action/executor.js'));
add('4. brain：确认分支 + 工具指令', 'hub/adapters/brain/index.js', await slice('hub/adapters/brain/index.js', '  async reply(text, meta = {}) {', '  async onChat(turn, ctx) {'));
add('5. brain：工具指令处理（T2.2/T2.3 之后）', 'hub/adapters/brain/index.js', await slice('hub/adapters/brain/index.js', '  async _handleToolDirective', '  // 记忆动作'));
add('6. ActionManager：执行入口与过期闸', 'hub/actions.js', await slice('hub/actions.js', '  async execTool(', '  // 人确认之后'));
add('7. ActionManager：确认与取消', 'hub/actions.js', await slice('hub/actions.js', '  confirm(correlationId, by', '  #timeout(correlationId'));
add('8. ActionManager：被拒也落审计', 'hub/actions.js', await slice('hub/actions.js', '  #recordDenied(', '  // 三段记录'));
add('9. ActionManager：hub 自有动作（主动消息）', 'hub/actions.js', await slice('hub/actions.js', "    if (id === 'hub/proactiveSay') {", "    if (id === 'hub/qqStart'"));
add('10. 主动行为出口（life）', 'hub/life.js', await slice('hub/life.js', '  // V2 T2.3b：主动消息的 QQ 出口由中枢注入', '  function tick() {'));
add('11. 中枢注入的 QQ 出口', 'hub/index.js', await slice('hub/index.js', '  async function sendToQQ(', '  const actions = new ActionManager'));

const doc = `# 复核材料：会话治理改动（请外部模型独立复核）

> **怎么用**：把本文件整份粘给 Qwen 即可，材料已内联、带行号。
> **要求它**：只列真实缺陷、给函数名与行号（材料里行号形如 \`L0334\`）、没有就明说「没有」、不要改文件、不评风格。

---

## 一、背景（只讲必要事实）

这是一个 Windows 上的「桌面伴侣」项目（Node 24，Electron 壳 + Node 中枢 hub，模块化单体）。
她（AI）跑在一个 brain 适配器里：能对话、能调本机工具（exec）、能发 QQ 消息。

刚做完的治理改动有三条：

1. **执行能力要从适配器显式声明**：适配器在自己模块顶层写 \`capabilities: ['exec']\`，才拿得到
   \`ctx.execTool / ctx.confirmTool / ctx.cancelTool\`；没声明的拿到的是「调用即抛 \`CAPABILITY_DENIED\`」的壳。
2. **危险动作的确认**：模型输出 \`[[run:工具|参数]]\` 只是「意图」，要经 \`core/action/executor.js\` 变成
   「请求」（origin 由中枢盖章、带过期时间），再交给原有 ActionManager 执行；危险工具先进入 \`confirming\`，
   等人回一句「确认」才执行。确认判定是整句匹配（\`isConfirmReply\`），暂存在 \`PendingConfirms\`。
3. **副作用收口**：主动消息（定时自己找话说）以前在 \`hub/life.js\` 里直接调 AstrBot / QQ 实例发出去，
   现在改成走 ActionManager 的一条动作 \`hub/proactiveSay\`，发送逻辑由中枢注入的 \`speaker.sendToQQ\` 执行。

## 二、已知的架构事实（不用替我辩解，但判定时要知道）

- 所有适配器都跑在**同一个 Node 进程**里；\`isolated\`（子进程隔离）是架构文档里明确延后的项。
- 中枢是唯一状态拥有者；五类事件（metric / session / action / notice / stream）走同一条总线。
- \`ctx.ask(text, meta)\` 是「让 brain 说一句」的入口，QQ 适配器与主动行为都用它。
- \`correlationId\` 管传输层（一次请求与其结果、重连补发），\`idempotencyKey\` 管领域层（是不是同一次执行）。

## 三、材料（与源码逐字一致）

${parts.join('\n')}

## 四、请回答这三个问题

**Q1. 能力外溢**：没有声明 \`capabilities:['exec']\` 的适配器，有没有任何路径能真正触发一次工具执行？
（包括通过 \`ctx.ask\`、\`ctx.services\`、注册表内部方法、模块级单例等间接路径。）给出调用链与行号。

**Q2. 未确认的执行**：危险动作必须「人确认过」才执行。在并发、暂存被覆盖、适配器重启、壳侧直接发确认
这几种场景里，有没有哪条能让一个**没人确认过**的动作被执行？给出路径与行号。

**Q3. 副作用旁路**：除了 \`ctx.execTool → exec.run\` 与 \`hub/proactiveSay\`，还有没有别的地方能发消息、
写外部世界，而不经过 ActionManager（因此没有审计、没有终态）？

## 五、输出要求

- 中文；最多 10 条；按严重程度排序。
- 每条：**一句话结论 + 行号（L 开头那列）+ 理由**。
- 只在材料能证明的范围内下结论；材料没覆盖的，明确说「材料不足，无法判断」。
- 没有发现就写「没有」——不要为了凑数把设计取舍说成缺陷。
- 不要提改进建议，不要重写代码，不要评价命名/风格。
`;

const out = path.join(ROOT, 'docs', '复核材料-T2.3-给Qwen.md');
await writeFile(out, doc, 'utf8');
console.log(`已生成 ${out}（${doc.split('\n').length} 行，${Buffer.byteLength(doc, 'utf8')} 字节）`);
