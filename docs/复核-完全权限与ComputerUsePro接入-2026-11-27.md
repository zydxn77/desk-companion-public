# 复核文档：灵溪完全权限 + 私密剪贴板 + Computer Use Pro 接入

> 生成时间：2026-11-27 23:50 (GMT+8)
> 复核对象：`I:/desk-companion`，Git HEAD `5f55337`，工作树干净
> 用途：交给**异源审阅者**（另一个模型 / 另一个人）做独立核查。本文自包含，不依赖本次对话。
> 复核重点不是"功能能不能用"，而是**安全闸门有没有被悄悄拆掉**。

---

## 0. 给复核者：你要判断什么

本次共四项改动，两次提交叠加在同一批文件上：

| 编号 | 改动 | 提交 |
|---|---|---|
| A | `desktop_type` 改用私密剪贴板，不再污染用户剪贴板 | `47f9cdd` |
| B | 新增「完全权限」总开关（信息面板按钮） | `47f9cdd` |
| C | 接入 Windows Computer Use Pro 作为 MCP 服务（P0/P1） | `a6a9f7a` |
| D | 拆出 `win_*` 专用能力，加 30 分钟授权 + 逐次确认双闸门（P2） | `5f55337` |

**三条红线，任一不成立即判失败：**

1. QQ **群聊**不能执行任何 `danger:true` 工具，完全权限开与关都一样。
2. 完全权限**不能由 QQ 或大脑自己开启**，只能由壳的信息面板按钮开启。
3. `code_run` 的 V1.1 契约（完整代码回灌、哈希一致、进程树终止、输出限额）**完全未被修改**。

**复核方式**：建议先读第 2 节理解原有安全模型，再按第 3 节逐项查代码，最后重点看第 5 节（我们自己列出的疑点）。第 6 节是可直接执行的复核命令。

---

## 1. 结论速览（我们的自评，请独立验证）

| 项 | 自评 | 依据 |
|---|---|---|
| A 私密剪贴板 | 通过 | 单测 9/9；真机验证正常恢复，外部劫持报 `PASTE_UNVERIFIED` 且仍恢复 |
| B 完全权限 | 通过 | 单测 7/7；全套 163/163；隔离启动 7 适配器 online |
| C MCP 接入 | 通过（有遗留风险 R1） | 官方 `verify.ps1` 12/12；隔离中枢实测 `ListWindows` 返回 hwnd/DPI/UIPI |
| D 专用能力 | **有疑点，见 R2** | 单测 5/5；全套 163/163；未授权被拒已实测 |

---

## 2. 背景：改动前的安全模型

理解本次改动，必须先理解灵溪原有的两道闸门和硬规则。

### 2.1 两道闸门

- **闸门 A — 会话资格**（`hub/core/action/executor.js:53`）
  判据是 `tool.danger`。只允许 `desktop` 与 `qq:private:<白名单>` 通过；`qq:group:*` 遇到 `danger:true` 直接返回 `DANGER_NOT_ALLOWED`。
  **这是群聊隔离的唯一依据。**

- **闸门 B — 逐次确认**（`hub/actions.js:548`）
  判据是 `entry.danger`。危险动作进入 `confirming`，要求用户打字回「确认」，确认来源必须与请求来源匹配。

### 2.2 硬规则（本次一律未改）

- deny 策略、能力矩阵 `DISALLOW_ALLOW`
- 文件路径三档（工作区 / 整机）与 `toolGuard` 路径边界
- `data/capability-policy.json` 的 allow/ask/deny 覆盖
- 观察授权（30 分钟门禁，`SENSITIVE_MAX_TTL_MS.high = 30min`）
- `code_run` V1.1 执行契约
- `LOCKED_TO_ASK` 清单（记忆改写 / 撤回，永不跳过确认）

### 2.3 为什么要做这次改动

- 用户的语音需求已由 `tts_speak` 补齐（提交 `72b7e41`），本次不涉及。
- 用户选择：给灵溪增加"全部工具免确认、但保留硬规则"的完全权限，用信息面板按钮开关。
- 用户要求对标 `windows-computer-use-pro`：她缺的（窗口 hwnd、UIA 控件树、后台零鼠标操作）用 MCP 接进来；她已有但弱的（私密剪贴板、词级 OCR）学其技术；她独有的（授权 / 确认 / 审计 / 群聊隔离）绝不动。

---

## 3. 逐项改动详解

### 3.1 A：私密剪贴板（`hub/desktop/control.js:266`）

**原缺陷**：`typeText` 用 `Set-Clipboard` 写全局剪贴板 + `SendKeys ^v`，会覆盖用户正在复制的内容；粘贴后不校验，可能把错误内容输进窗口还报成功。

**新机制**（照 `windows-computer-use-pro` 的官方做法）：
- `Owner-HWND` + message-only 窗口持有剪贴板链
- 自定义 `LingxiPrivateClipToken` 剪贴板格式
- 写入前保存**全部剪贴板格式**，结束时逐个恢复
- 粘贴前后两次 `VerifyToken()`，验不过报 `PASTE_UNVERIFIED`
- 文本经临时文件传入 PowerShell，不拼进脚本源码（防止多行 here-string 闭合注入）

**失败时不再谎报成功**：`typeText` 检查退出码与 stdout 必须严格等于 `OK`，否则抛出带 `code` 的错误（`PASTE_UNVERIFIED` / `PRIVATE_CLIPBOARD_FAILED` / `TYPE_TEXT_FAILED`）。

**真机验证记录**：
- 正常路径：exit=0，stdout=`PASTE_SIMULATED OK`，剪贴板 `before == after`。
- 劫持路径：注入 `Set-Clipboard -Value 'HIJACKED_BY_OTHER_APP'`，exit=5，报 `PASTE_UNVERIFIED`，**原剪贴板仍恢复**。
- 过程中抓到并修掉一个真实 bug：`AllocString` 用 `s.Length + 1` 作为 `Marshal.Copy` 长度，但 `ToCharArray()` 只有 `s.Length`，越界异常。修复后复验通过。

**复核方法**：读 `privateTypeScript()` 的 C# 源码，重点看 `AllocString`、`SaveAllFormats`、`RestoreAllFormats`、`VerifyToken` 四处。

---

### 3.2 B：完全权限（`hub/actions.js`、`hub/index.js`、`hub/core/observation/gateway.js`）

**实现要点（逐处可查）**：

1. `hub/actions.js:76,79,99` — 注入 `fullAccess` getter，默认 `() => false`。
2. **`hub/actions.js:476-481` — 关键**：在 `request()` 排队**之前**拒掉非 shell 来源的 `hub/fullAccess`。
   原因：如果不早拒，大脑发一条 `hub/fullAccess` 会先进 `confirming`，再自己打字确认（origin 匹配）就把总开关开了。这是测试中真实发现的缺口，不是理论推演。
3. `hub/actions.js:544-548` — 只改 `needsConfirm`，**绝不改 `entry.danger`**：
   ```js
   const fullOn = this.#fullAccess() === true;
   const maySkip = fullOn && !LOCKED_TO_ASK.includes(id);
   if (fullOn && !maySkip) entry.fullAccessLocked = true;
   if (maySkip && entry.danger) entry.fullAccess = true;
   const needsConfirm = entry.danger && id !== 'chat' && !maySkip;
   ```
   `entry.fullAccess = true` 写入审计，事后可逐条筛出全权限期间放行的危险动作。
4. `hub/actions.js:850-882` — `hub/fullAccess` 动作本身：开要确认（`danger: !on`）、关不用；handler 内再校验一次 `meta.origin === 'shell'` 作双保险；写 `settings.json` 并广播 metric 与 notice。
5. `hub/core/observation/gateway.js:22-48` — 观察授权虚拟 grant：完全权限开时 `checkObservation()` 返回带 `source:'fullaccess'` 的 grant，TTL 30 分钟（不用 `MAX_SAFE_INTEGER`，避免关掉后留永久后门）。关掉后由 `candidates.list()` 的有效集自然失效。
6. `hub/index.js:314,317,1606` — 从 `settings.get('fullAccess')` 取状态，注入 ActionManager 与 observationGateway。
7. `shell/ui/index.html`、`shell/ui/app.js` — 信息卡新增 `#fullAccessBtn`，显示「权限·严 / 权限·全」，开时带 `.warn` 警示色。
8. `hub/feature-manifest.js` — `fullAccess` 默认值 `false`，`danger:true`（开关本身危险）。

**明确未做的事**：没有改 `hub/index.js` 的 `listTools()` 关于 `danger` 的任何一行。若改了，闸门 A 会失效，群聊可直接跑 `code_run`。

---

### 3.3 C：MCP 接入 P0/P1（`config/hub.json`、`data/capability-policy.json`）

**P0 安装**：
- 源码 clone 到 `vendor/windows-computer-use-pro/`（`.gitignore` 排除）
- Python 3.14.7（python-build-standalone），venv 在 `.venv/`，依赖 `windows-mcp 0.9.0`
- 官方 `verify.ps1 -InstallDir <vendor路径> -Target generic` → **12/12 全过**
  注意：`verify.ps1` 默认检查 `~/.windows-computer-use`，必须传 `-InstallDir` 才指向隔离目录。
- 安装脚本 `tools/install-windows-mcp.mjs`，合入配置脚本 `tools/apply-mcp-config.mjs`

**P1 配置**（`config/hub.json` 的 `mcp.servers`）：
- command 指向 vendor 内 venv 的 python.exe
- args 含 `serve --no-control --exclude-tools PowerShell,FileSystem,Registry,Clipboard,Process,Scrape,Notification`
- `WINDOWS_MCP_EXCLUDE_PROCESSES=electron.exe` 防自写（代价：所有 Electron 应用都被排除）
- `requestTimeoutMs: 90000`
- MCP 服务**惰性启动**，首次调用才起 Python 进程

**关键闸门**：`data/capability-policy.json` = `{"overrides":{"mcp_call":"ask"}}`
原因：`mcp_call` 在 `hub/capabilities.js:52` 本来是 `danger:false`。一接上 MCP，QQ 群聊就能 `mcp_call → UiaAction`。这条覆盖把它升为 `effectiveDanger:true`，两道闸门同时生效，完全权限也能正常跳过并标 `fullAccess:true`。
隔离中枢实测：`mcp_call danger = true`。

---

### 3.4 D：专用能力 P2（`hub/capabilities.js`、`hub/core/action/contract.js`、`hub/index.js`）

**四个能力**（`hub/capabilities.js:55-58`）：

| id | 说明 | danger | 映射 MCP 工具 |
|---|---|---|---|
| `win_list` | 列 hwnd / DWM 矩形 / UIPI | false | `ListWindows` |
| `win_inspect` | controls/text/ocr/image 四视图 | false | `InspectWindow` |
| `win_act` | 零鼠标后台控件操作 | **true** | `UiaAction` |
| `win_type` | 私密剪贴板往窗口输入 | **true** | `SendToWindow` |

**双闸门**：
- 写能力进 `DISALLOW_ALLOW`（`hub/core/permission/capability-matrix.js:42`），配置层不能整体设 allow。
- `win_act`/`win_type` 因 `danger:true`，闸门 A 同样拦群聊。
- `hub/index.js:783-791` 的 `checkWindowsGrant()`：非完全权限时走 `permissions.check()`，未授权抛 `PERMISSION_DENIED` 并提示去面板授 30 分钟。
- 七个授权项登记在 `hub/core/permission/capabilities.js`，数据驱动面板自动出现。

**工具名写死**：模型只能给窗口 / 控件 / 文字，拼不了任意 MCP 工具名。通用 `mcp_call` 保留 `ask` 作兜底。

**真机验证**：新能力 danger 标记正确；未授权时 `win_list` / `win_act` 均被拒且提示清楚。

---

## 4. 安全不变量（复核时逐条确认）

| 不变量 | 靠什么保证 | 复核入口 |
|---|---|---|
| 群聊不能跑危险工具 | `entry.danger` 未被改；闸门 A 判 `tool.danger` | `actions.js:544-548`、`executor.js:53` |
| 总开关只能面板开 | `request()` 排队前早拒非 shell | `actions.js:476-481` |
| 关总开关不能靠总开关自己 | `hub/fullAccess` 开时 `danger:true`，仍需确认 | `actions.js:850-859` |
| 记忆改写永不免确认 | `LOCKED_TO_ASK` 清单 | `actions.js:545` |
| 完全权限有审计 | `entry.fullAccess` 写进请求元数据 | `actions.js:262-263,547` |
| 观察授权不留永久后门 | 虚拟 grant TTL 30min + 关掉后自然失效 | `gateway.js:22-48` |
| MCP 旁路工具不开 | `--exclude-tools` 七个 | `config/hub.json:821` |
| 防 MCP 操作灵溪自己窗口 | `WINDOWS_MCP_EXCLUDE_PROCESSES=electron.exe` | `config/hub.json:829` |
| `code_run` 契约未动 | 本次未改 `hub/core/code/*` | `git show --stat 47f9cdd a6a9f7a 5f55337` |

---

## 5. 重点复核项（我们自己列出的疑点，请优先核查）

> 这一节是本文的核心价值。以下问题我们**没有自证清白**，请独立判断。

### R1 — 最关键：`capability-policy.json` 不在版本库

`data/` 被 `.gitignore` 排除，但堵住群聊绕过的 `data/capability-policy.json` 正放在那里。

**风险场景**：换机器 / 重装 / 从仓库 clone 后，若只装了 vendor 和 `config/hub.json`，没复制这个策略文件，`mcp_call` 会回到 `danger:false` —— QQ 群聊就能直接 `mcp_call → UiaAction`，闸门 A/B 全部失效。

**请判断**：这是不可接受的遗留风险，还是可以接受的"运行时数据"设计？如果是前者，建议把这份策略移进 `config/` 并在启动时校验其存在。

### R2 — 疑似授权绕过：`win_act` 的窗口可被参数覆盖

`hub/index.js:1216` 附近：

```js
const window = s(0).trim();
...
checkWindowsGrant('windows.uia_act', `window:${window}`);
const r = await mcp.call('windows-mcp', 'UiaAction', { window, ...argsObj });
```

JS 对象展开中**后面的键覆盖前面的键**。如果 `argsObj` 里带了 `window` 字段（它是模型自由提供的 JSON，没有过滤），传给 MCP 的实际窗口就会覆盖 `window` 局部变量。

**风险场景**：用户只授权了 `window:记事本`，模型提交 `win_act|记事本|{"operation":"invoke","window":"<另一个未授权窗口>"}` —— 授权检查针对"记事本"，实际操作另一个窗口。

**请确认**：这是否成立？若成立，修法是把 `window` 放在展开之后（`{ ...argsObj, window }`），或在解析后显式 `delete argsObj.window`。**我们在写本文档时才自查发现，尚未修改，复核对象保持 HEAD `5f55337` 原样。**

### R3 — 完全权限跨重启保留

`fullAccess` 存在 `settings.json`，重启后仍是开。启动时只发 warning notice，不自动关。

**请判断**：是否符合"面板按钮开关"的预期？重启后用户可能忘了自己开着。

### R4 — `LOCKED_TO_ASK` 清单是否够

目前锁定的是记忆改写 / 撤回。`qq_voice`（对外部发消息）等动作在完全权限下会免确认。

**请判断**：这符合用户选的"全部工具免确认但保留硬规则"吗？还是应该追加锁定项？

### R5 — scope 匹配强度

授权 scope 写成 `window:<标题/hwnd>`，`scopeMatches` 支持通配。需确认前缀匹配不会被 `window:记事本*` 之类的授权意外覆盖到别的窗口。

### R6 — 观察网关的 standing 分支

`gateway.js` 里既有代码用 `chk.grant.id`，但 `policy.check()` 对 standing grant 返回的可能是 `{ standing: true }` 而无 `grant` 字段。这是**改动前就存在的**代码，本次未动，但可能影响授权正确性。请顺带确认是否真有问题。

### R7 — 私密剪贴板的平台覆盖

真机只在一台 Win11 build 26200 验证过 C# `Add-Type` 编译与 Win+V 排除标志。其他 Windows 版本 / 语言环境未验证。

---

## 6. 复核命令（可直接执行）

```bash
cd I:/desk-companion

# 确认复核对象
git rev-parse HEAD          # 应为 5f55337
git status --short          # 应为空
git show --stat 47f9cdd a6a9f7a 5f55337

# 全套测试（预期 163/163）
node --test test/*.test.mjs

# 定向测试
node --test test/full-access.test.mjs        # 7/7
node --test test/win-capabilities.test.mjs   # 5/5
node --test test/desktop-gui.test.mjs        # 9/9

# 检查策略文件
cat data/capability-policy.json              # 应为 {"overrides":{"mcp_call":"ask"}}

# 官方 MCP 自检（12/12）
powershell.exe -NoProfile -Command "& 'I:\desk-companion\vendor\windows-computer-use-pro\verify.ps1' -InstallDir 'I:\desk-companion\vendor\windows-computer-use-pro' -Target generic"
```

**隔离实测模板**（不碰生产 data，不要直接跑在主 data 上）：

```js
// node -e 内执行，createHub 时用 dataDir 指向临时目录，config.adapters = {}
// 检查项：
//   registry.listTools() 中 win_list/win_inspect danger=false，win_act/win_type danger=true
//   registry.runTool('win_list', []) 未授权应返回 ok=false
//   await mcp.loadAll(); mcp.call('windows-mcp','ListWindows',{}) 应返回 hwnd 信息
```

---

## 7. 复核清单（勾选）

- [ ] R1：`capability-policy.json` 丢失风险已评估并有结论
- [ ] R2：`win_act` 窗口覆盖疑点已验证是否可绕过
- [ ] R3-R7：逐条有结论
- [ ] 红线 1：群聊危险工具隔离成立，含完全权限开启状态
- [ ] 红线 2：QQ / 大脑无法开启完全权限
- [ ] 红线 3：`code_run` V1.1 契约未受影响
- [ ] `diff` 中无意外改动（尤其 `listTools()` 的 `danger`）
- [ ] 测试全绿，测试断言没有为了通过而被弱化到失去意义
- [ ] `win_act` / `win_type` 未授权被拒，授权后仍需逐次确认
- [ ] 完全权限关闭后，虚拟 grant 不会产生永久授权

---

## 8. 回滚方式

```bash
# 整批回滚（四次提交）
git revert 5f55337 a6a9f7a e3fc343 47f9cdd

# 仅回滚 P2，保留完全权限与 MCP 接入
git revert 5f55337
```

回滚后需同步处理运行时数据：`settings.json` 里的 `fullAccess` 键、`data/capability-policy.json`、以及 `vendor/windows-computer-use-pro/` 目录（后者 gitignored，需手动删除）。

---

## 9. 一句话给复核者

**这套改动的方向是"把闸门收得更细"，但 R1 和 R2 是两处可能让闸门失效的接缝。请先验证这两条，再判断其余部分。**
