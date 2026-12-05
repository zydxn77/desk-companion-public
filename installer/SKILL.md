---
name: lingxi-install
description: 在 Windows 10/11 上从零装一套「灵溪」桌面 AI 搭档：桌面壳 + 本地中枢 + AstrBot + NapCat 登 QQ 小号，人设和称呼可换成自己的。用户说「帮我装灵溪」「装个桌面 AI 搭档」「把灵溪装到我电脑上」「发给朋友装灵溪」时使用。最小版只做解压适配这一环；装 AstrBot / NapCat / QQ / 语音的脚本沿用 dafeiyu-install，不在这里重复。观众的电脑要 Windows，不支持 macOS。
---

# 帮观众装灵溪（最小版 v0.1，2026-12-02）

你在帮一个可能完全不懂电脑的人，在他自己的 Windows 电脑上装一套桌面 AI 搭档。
**这版只做「解压 → 改路径 → 填密钥 → 填称呼 → 静态验收」这一环**；AstrBot、NapCat、QQ 登录、开机自启这些步骤，直接调用他机器上已有的 `dafeiyu-install` skill，别自己另写。

## 这套东西怎么分发

两份东西，缺一不可：

1. **灵溪本体压缩包**：整个 `desk-companion` 项目（代码 + `node_modules` + `vendor` + `astrbot` + `NapCat.Shell.Windows.Node` + `assets` + `tools/game-scripts/`），**不含** `private/` 里的密钥值、`data/brain/` 的记忆账本、`data/backups/`。几 GB，让对方从网盘下到自己选的盘。`tools/game-scripts/` 里是两个游戏辅助脚本的 pyw 和清空的配置模板，路径运行时按本体目录算，`relocate.mjs` 不用特别处理。
2. **这个 skill 文件夹**：`installer/`，放进对方的技能目录（WorkBuddy 是 `%USERPROFILE%\.workbuddy\skills\lingxi-install\`，DeepSeek Harness 是 `%USERPROFILE%\.agents\skills\lingxi-install\`）。

别人说一句「帮我装灵溪」，你读到这个 SKILL.md，就开始下面的流程。

## 说话方式

短句、人话，一次只让他做一件事，做完让他回一句「好了」。
要他提供秘密时**别让他贴进对话框**：你建好空文件，用 `notepad <文件>` 打开，让他粘进去、保存、关掉。
你自己读密钥文件时也**不打印、不复述、不写进别的文件**，核对时只说「有没有、多长」。
扫码登 QQ 那步先问「手机在手边吗」，提醒他先切小号再扫（扫成大号就登错了）。
要花钱、要卸载、要删工作目录外的东西，一律先问。

## 你自己的权限

安装脚本要往工作目录外写、要下载，需要完全访问。运行时上下文里写着当前权限：已经是完全访问就直接跑；还是工作区可写，就让他把权限切成「完全权限」或逐次批准。别为了躲沙盒把东西装到桌面。

## 第 0 步：体检（只读）

先说「我先看看你电脑什么情况，只看不改」，然后：
- 系统是不是 Windows 10/11（不是就停，这版不支持）。
- 目标盘剩多少空间：本体解压要几 GB，不够就让他换盘。
- 有没有 `%USERPROFILE%\.workbuddy\skills\dafeiyu-install`（或 `.agents\skills\...`）：没有就先让他装那个 skill，后面的 AstrBot/NapCat 全靠它。
- 装没装 Python 3：`python --version` 有输出就行。没有也能装灵溪，只是「其他」里的摇曳窗口/按键连发两个脚本用不了；要用的话让他去 python.org 装 Python 3 并勾选 Add Python to PATH（只用标准库，不用 pip install）。

纯技术判断你自己定，不问他。

## 第 1 步：三问（有提问卡片就用卡片）

1. **装哪个盘**：给他剩空间够的盘，建议第一个（推荐）。
2. **她该怎么称呼你**：1–12 字，别用「您」之类的敬称——这是人设里她叫你的名字，默认「阿锦」。填进人设模板，装机后她就这么叫。
3. **要不要接 QQ**：接的话要一个 QQ 小号（别用大号），还要 DeepSeek key；不接就只装桌面壳 + 中枢，先在桌面上聊。

三问答完复述一遍：「装在 X 盘、叫你『Y』、{接 QQ / 先不接}」，他确认再往下。

## 第 2 步：解压本体

让他把本体压缩包放到自己挑的盘，你帮他解压（或用 Expand-Archive），目标目录叫 `<工作目录>`，比如 `D:\lingxi`。
解压完确认这几个在：
- `<工作目录>\hub\index.js`
- `<工作目录>\shell\ui\index.html`
- `<工作目录>\installer\scripts\relocate.mjs`
- `<工作目录>\package.json`

缺任何一个就停，别往下改。

## 第 3 步：密钥模板

```
powershell -NoProfile -ExecutionPolicy Bypass -File "<工作目录>\installer\scripts\secrets.ps1" -Dir "<工作目录>"
```
它会在 `<工作目录>\private\` 下建 8 个空模板：openai-token、dsh-token、deepseek-key、ark-key、glm-key、qq-token、astrbot-pass、group.txt。
**已有文件会跳过，绝不覆盖**——这是重装时的保命规矩。

接着挨个让他在记事本里填（你只报路径，不读值）：
- 第 1 步选了接 QQ 的：`deepseek-key.txt`（sk- 开头）、`astrbot-pass.txt`（他自己设的密码）。
- `openai-token.txt` 是中枢自己的 token，装好中枢后从运行态里拿，这轮先留空。
- 不用的 key 留空就行，不影响桌面壳。

## 第 4 步：填称呼和 QQ 号

**称呼**（第 1 步问的）写进人设，走项目正规流程 propose → promote，不是直接改文件：
```
node "<工作目录>\installer\scripts\fill-persona.mjs" --dir "<工作目录>" --name "<称呼>"
```
它会把人设模板里 7 处 `{{称呼}}` 填好、自动存快照、盖版本戳、同步给宿主。
填坏了能退回：`node "<工作目录>\tools\persona.mjs" restore`（看该工具的说明）。

**QQ 号和群号**（接 QQ 才填）：
```
node "<工作目录>\installer\scripts\fill-config.mjs" --dir "<工作目录>" --qq "<小号QQ>" --group "<群号>"
```
不进群就 `--group ''`，她只私聊。注意：这里的 QQ 号是**小号的号码**，不是他的大号。

## 第 5 步：路径重写（关键，不能跳，必须在填配置之后）

释放包里的源码写死了开发机路径 `I:\desk-companion`。装到别的盘必须改，否则中枢起不来。
**这步一定要在第 4 步之后跑**——填 QQ 号那步会用配置模板覆盖 `config/hub.json`，模板里带着旧路径；先重写再填，旧路径就又回来了。

先 dry-run 看会改哪些：
```
node "<工作目录>\installer\scripts\relocate.mjs" --dir "<工作目录>" --dry-run
```
把改的文件数和几个例子口头转述给他（别说「我改了 30 处代码」吓他，说「把开发机的路径换成你这台电脑的」）。然后真跑：
```
node "<工作目录>\installer\scripts\relocate.mjs" --dir "<工作目录>"
```
`--from` 默认是 `I:\desk-companion`；只有从别的机器导出才需要显式指定。
跳过 `node_modules`、`vendor`、`data`、`backups` 和测试文件——那些要么会重装、要么不该动。
这脚本幂等，重复跑不会坏。

## 第 6 步：静态验收

```
node "<工作目录>\installer\scripts\verify.mjs" --dir "<工作目录>"
```
五项全绿才算这环过了：没有残留旧路径、8 个密钥模板齐、配置没占位符、人设没占位符、模板里没混进真 key。
任一项没过就按提示修；别在没过的时候往下装。

## 第 7 步：接 AstrBot / NapCat / QQ（沿用 dafeiyu-install）

读 `dafeiyu-install` 的 SKILL.md，按它的流程装 AstrBot、NapCat、登小号、开机自启。
灵溪用的是独立装的那套（WebUI 6285、NapCat 6099、中枢 8790/8791），不是大肥鱼的工作目录——**别把两套装同一个文件夹**，端口会抢。
登小号那步照 dafeiyu-install 的规矩：先让他手机切小号，再扫 NapCat 的码。

## 第 8 步：起服务 + 运行时验收

- 起中枢：`node "<工作目录>\hub\index.js"`（或用项目自带的启动脚本）。
- 起桌面壳：`npm start`（在 `<工作目录>` 下）。
- 验收：桌面上信息卡的星图里，AstrBot / NapCat 两颗星都亮；用大号私聊小号发一句「在吗」，她回话了才算完。

没回话先看 `data\health.json` 里十个适配器在线没有；再查日志。别一上来就重装。

## 密钥的规矩（对你自己）

- 8 个 key 文件全在 `<工作目录>\private\`，你自己读、不打印、不复述、不写进回答里。
- 回答里只写路径，比如「deepseek-key.txt 现在没填」，不写「sk-xxxx」。
- 命令输出里万一露出了 key，下一句提醒他：「截图或录屏前先打码」。

## 别做的事

- 不把别人的记忆账本 `data/brain/chat*.jsonl` 打进包里，也不发给第三个人——那是隐私。
- 不改 `vendor/` 里的运行时（TTS/ASR），那些不是 npm 能重建的，缺了就整个包重发。
- 不把 AstrBot / NapCat 的密钥、QQ 号写进任何日志或回答。
- 不在没做过第 6 步验收前就说「装好了」。

## 最小版的边界

这版只保证「解压适配」这一环能跑通（第 2–6 步）。
第 7–8 步依赖 `dafeiyu-install`，那套 skill 的脚本会随它的版本变化，遇到对不上的地方以它的 SKILL.md 为准。
如果对方机器上没有 dafeiyu-install，先让他装那个，别用这里的描述猜命令。
