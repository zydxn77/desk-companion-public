// 生成 Phase 6（浏览器只读 CDP）给外部模型复核的材料包
//
//   node tools/build-review-packet-phase6.mjs
// 产出：docs/复核材料-Phase6-给Qwen.md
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

add('1. 浏览器只读连接（CDP / 回环 / 授权 / 只读求值）', 'hub/browser/manager.js', await whole('hub/browser/manager.js'));
add('2. 浏览器适配器（只报状态 + 只读 tabs 动作）', 'hub/adapters/browser/index.js', await whole('hub/adapters/browser/index.js'));
add('3. 中枢内建动作（启停在这里注册）', 'hub/system.js', await slice('hub/system.js', 'export const SYSTEM_ACTIONS', '// 中枢自己挂到盘上的那一项'));
add('4. 动作实现与指标', 'hub/actions.js', await slice('hub/actions.js', "    if (id === 'browser.start') {", "    if (id === 'hub/proactiveNow') {"));
add('5. 适配器门面（只读、按能力门控）', 'hub/registry.js', await slice('hub/registry.js', '    const caps = new Set', '      ask: (text, meta)'));
add('6. 中枢接线（建管理器 + 注入动作 + 送 governance）', 'hub/index.js', await slice('hub/index.js', '  // Phase 6：浏览器只读', '  life.attachActions?.(actions);'));
add('7. 配置（默认关）', 'config/hub.json', await slice('config/hub.json', '"browser": {', '}'));
add('8. 测试断言了什么', 'test/phase6.test.mjs', await whole('test/phase6.test.mjs'));

const doc = `# 复核材料：Phase 6（浏览器只读 CDP，T6.1–T6.3）

> 把本文件整份粘给 Qwen。材料已内联、带行号（形如 \`L0042\`）。
> 要求它：只列真实缺陷、给函数名与行号、没有就明说「没有」、不要改文件、不评风格。

---

## 一、背景

Windows 上的「桌面伴侣」（Node 24，Electron 壳 + Node 中枢）。Phase 1–5 已收口。
Phase 6 加**浏览器只读观察**，边界在计划里写死：

- 默认**不连**：配置里 \`adapters.browser.enabled=false\`（不加载），运行层靠 \`browser.start\` 动作临时连；
- **只连回环**（127.0.0.1 / localhost / ::1），**不替用户起浏览器**、不常驻 9222/9223；
- **启停动作由中枢内建注册**（\`hub/system.js\`），适配器没加载也能调 —— 「开机键不能藏在没开的机器里」；
- 适配器**只读**：没有点击/输入/导航入口；页正文只在用户显式触发时读，且只读 \`document.body.innerText\`；
- 观察必须授权（\`browser.read_active_tab\` / \`browser.read_page_content\`），撤销授权后观察与候选一起清掉。

## 二、设计意图（判定时以此为准）

1. 回环 + 不常驻：\`start\` 只探测 \`http://127.0.0.1:<port>/json/version\`；连不上就报错让人自己去启动浏览器。
2. 只读：管理器没有任何\`Page.navigate\`/输入/点击的方法；\`readPage\` 的表达式由代码写死。
3. 授权在写入侧：观察经门面（Gateway）写入，\`permissionRef\` 由门面按当前有效授权填，**不接受调用方自报**。
4. 撤销即清：\`hub/permissionRevoke\` 动作会 \`dropByPermission\` 观察与候选。

## 三、材料（与源码逐字一致）

${parts.join('\n')}

## 四、请回答这四个问题

**Q1. 边界**：有没有路径能连非回环、替用户起浏览器、或让 9222/9223 常驻？start/stop 语义与「不常驻」是否一致？

**Q2. 只读**：适配器或管理器有没有暴露页面操作（点击/输入/导航/执行任意 JS）？
\`readPage\` 的 \`Runtime.evaluate\` 是否可能被参数注入执行非只读表达式？

**Q3. 授权**：观察是否真的必须授权？\`permissionRef\` 是否由可信来源填（不能自报）？撤销授权后观察/候选是否清掉？

**Q4. 生命周期与失败**：连接泄漏（ws/定时器）、stop 后再 observe、适配器没加载时动作行为、并发 start/stop 有没有真实问题？

## 五、输出要求

- 中文；最多 10 条；按严重程度排。
- 每条：一句话结论 + 行号 + 理由。
- 只在材料能证明的范围内下结论；材料没覆盖的，明确说「材料不足」。
- 没有就写「没有」；不要把设计取舍（默认关、只连回环、不替用户起浏览器）凑成缺陷。
- 不要提改进建议，不要重写代码，不要评价命名/风格。
`;

const out = path.join(ROOT, 'docs', '复核材料-Phase6-给Qwen.md');
await writeFile(out, doc, 'utf8');
console.log(`已生成 ${out}（${doc.split('\n').length} 行，${Buffer.byteLength(doc, 'utf8')} 字节）`);
