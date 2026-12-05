# 灵溪记忆归一 · 外部 Agent 生成规范

> 版本：2026-12-03。给别人用的「投递格式契约」：别的 agent 照这份写一个 md 丢进投递箱，
> 灵溪中枢会自动把它并进 `data/brain/memory.jsonl`。
>
> **代码是真源**：解析规则在 `hub/core/memory/unify.js`，投递箱在 `hub/core/memory/inbox.js`。
> 本文档只描述契约；改格式必须先改代码 + 测试，再改这份文档。

## 0. 一句话流程

```text
别的 agent 写 md → data/brain/inbox/<名字>.md
→ 中枢每 15 秒扫一次（幂等、先备份）
→ 新条目进 data/brain/memory.jsonl
→ 原文件移到 data/brain/inbox/processed/
```

**JSONL 是唯一真相源，md 只是输入。** 不要直接写 `memory.jsonl`，也不要重写 DSH 的手写长期记忆。

## 1. 投递位置与命名

```text
<项目根>/data/brain/inbox/<来源>-<日期>.md
例如：data/brain/inbox/codebuddy-2026-12-03.md
```

- 只认普通 `.md` 文件，按文件名排序处理；`.md.tmp` / `.md.part` / 隐藏文件会被跳过。
- **写完要原子改名**：先写 `<名字>.md.tmp`，再 rename 成 `<名字>.md`，避免中枢读到半个文件。
- 不要往 `processed/` 里放东西，那是中枢归档区。
- 不要删除别人的投递文件；同名覆盖没问题（旧内容已被归档）。

## 2. 可以直接抄的最小例子

```markdown
# 外部 Agent 交给灵溪的记忆

## 固定事实

- [2026-12-03] 用户的默认称呼是阿锦。
- 灵溪的平台 ID 是「灵溪」，代码里的 lingxi 不改名。

## 称呼与关系

- 用户希望被叫阿锦，不要叫主人。

## 备忘

> 这行是说明，不会被导入。
- [2026-12-03] 今天把面板行高滑块做成了 24–56px。
  （这一行是上一行的续行，也不会被导入）
- 唐语歌的 19 个场景音色已合并成一个自动场景入口。
```

导入后：前 4 条是 `fact`，后 2 条是 `event`，`source='host'`，`evidence` 指回「节名 @日期（文件名）」。

## 3. 解析规则（与代码一一对应）

| 规则 | 行为 | 备注 |
|---|---|---|
| 章节 | 只有 `## 节名` 会切换当前节 | `#` 大标题和 `###` 小标题都不切节，写在里面的 `- ` 行会算到上一个 `##` 节里 |
| 条目 | 只收顶格 `- ` 开头的行 | `*` 开头、缩进续行、空行都不收 |
| 说明 | `> ` 开头的行跳过 | 用来写格式说明，不会进记忆 |
| 日期 | `[YYYY-MM-DD] 正文` 的日期剥掉放进 evidence，正文留后面 | `[任意文字]` 也认，但建议统一用 ISO 日期 |
| 跳过节 | `长期项目（索引）`、`已结论 · 别再重查`、`边界`、`元数据与私密边界`、`变更记录` | 按「节名开头匹配」判断，这些节里的内容不进库 |
| fact 节 | `固定事实`、`称呼与关系`、`信用卡还款`、`必记` | 按开头匹配；`必记` 是旧名兼容，新文件优先用前两个 |
| 其他节 | 一律 `event` | 包括 `备忘`、场景记录、故障复盘等 |
| 导出块 | `<!-- lingxi:begin -->` 到 `<!-- lingxi:end -->` 之间整段跳过 | 防止「导出→导入→再导出」滚雪球，**不要自己造这个块** |
| 长度 | 正文压平空白，最长 500 字 | 超长会被截断，重要的拆成多条 |
| 稳定 id | `host_` + `sha256(节名 + 归一化正文)` 前 16 位 | agent 不用算；同内容跨文件自动去重，重复投递不会堆条目 |

`source` 固定是 `host`。这是「外部明确交代的事」的来源标记，不是 DSH 专属。

## 4. 自动导入怎么跑

- **中枢在跑时**：启动 3 秒后第一次扫，之后每 15 秒一次。
- **手动**：`npm run memory:inbox`，或 `node tools/memory-unify.mjs inbox`。
- **关掉自动**：`config/hub.json` 里加 `"memory": { "inboxAutoImport": false }`，以后只用手动跑。
- 写盘前先备份 `memory.jsonl` 为 `memory.jsonl.bak-inbox-<时间戳>`；同一批多个文件之间也去重。
- 处理成功的文件（包括 0 新增的）才移到 `processed/`；解析报错、写盘失败的文件留在原地，下次重试。
- `node tools/memory-unify.mjs status` 能看投递箱有几个文件、多少条待导入。

## 5. 安全边界（别越线）

- 不写密码、token、API key、QQ 号、群号、住址、银行卡号等私密信息；要引用就写「见某文件的某节」。
- 只记**灵溪参与过的轮次**和她该知道的事；别人的闲聊、群图、无关日志不要往里投。
- 「必守」是人格约束，走 `data/personality/current.md` 的 promote 流程，不要当记忆条目投递。
- 不直接改 `data/brain/memory.jsonl`，不模仿标记区，不动 `~/.dsh/memory/长期记忆.md`。
- 单个文件建议控制在 200 条 / 1MB 以内；拆成多个主题文件更好追溯。

## 6. 交付前自检

```bash
node tools/memory-unify.mjs check data/brain/inbox/<你的文件>.md
```

会打印可导入条数、fact/event 分类、章节、唯一 id 数和前 5 条预览；**只解析不写盘**。
确认无误后原子改名成 `.md`，中枢会自动收走。想立刻验证结果：

```bash
npm run memory:inbox
node tools/memory-unify.mjs status
```

## 7. 规则怎么改

格式契约的权威在代码。要加节名、改分类、改截断长度时：

1. 先改 `hub/core/memory/unify.js`（或 `inbox.js`）；
2. 补 `test/memory-unify.test.mjs` / `test/memory-inbox.test.mjs` 断言；
3. 最后同步本文的版本号和规则表。

只改文档不改代码，agent 会生成看起来对但导不进去的文件。
