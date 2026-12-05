# 灵溪移植评估：Windows Computer Use Pro v3.1

> 生成时间：2026-11-27 21:25–22:50（21:52 补 §3.3 授权面板；22:40 补 §3.4 源码内嵌决策；22:50 补 §3.5 能力对标与 OCR 事实更正）  
> 项目根：`I:/desk-companion`  
> 评估对象：<https://github.com/Sensrey/windows-computer-use-pro>（Enhanced Windows-MCP v3.1，最后提交 2026-11-25，MIT）  
> 文档性质：**评估与落地方案**。当前仓库未安装该服务端、未改任何配置、未提交相关代码。

---

## 0. 结论

1. **能接，而且接法很轻。** 灵溪中枢已有零依赖 MCP stdio 客户端（`hub/core/mcp/client.js`）和 `mcp_tools` / `mcp_call` 两个能力；`config/hub.json` 的 `mcp.servers` 加一条配置即可，基本不用改中枢代码。
2. **5 个核心工具都能用，但要分级：** `ListWindows`、`InspectWindow` 属只读，可先接；`UiaAction`、`SendToWindow` 属真实写操作，必须补确认与审计；`BatchActions` 暂缓。
3. **7 个被仓库默认排除的旁路工具不要打开。** 灵溪已有自己的受控等价物（`code_run` / `file_*` / `local_env` / `web_search` 等），打开等于绕开 V1.1 已建立的确认链。
4. **移植到专用便携终端的前提是 Windows 10/11 x64 + 交互式桌面会话。** 若终端是 Android / Linux / 无桌面服务形态，这一套不能直接用，需要换成 ADB / AT-SPI / CDP 等控制栈，但中枢侧接口可以不变。
5. **三个必须先解决的问题：**
   - `mcp_call` 当前 `danger:false`，QQ 私聊也能直接触发写操作 → 先用 `data/capability-policy.json` 把它升为 `ask`；
   - `WINDOWS_MCP_EXCLUDE_PROCESSES` 默认只排除 `Antigravity.exe` → 必须改成灵溪壳的进程名，避免她操作自己；
   - 仓库钉的 `windows-mcp==0.9.0` 要求 Python **≥3.14**，本机是 **3.13.0** → 安装时要显式让 uv 取 3.14。
6. **新能力统一做成「要授权」的样式**（用户确认）：不另造开关，登记进截图里那张「观察授权」表，复用现有 30 分钟门禁与撤销机制；只读项走观察授权，写操作再叠加 danger 逐次确认（见 §3.3）。
7. **不下载源码内嵌**（2026-11-27 决策）：合流冲突不在代码归属，而在灵溪自己的 `mcp_call` 判据（`danger:false`）；内嵌源码解决不了，反而背上维护责任。先用外部工具方式接（§3.1），只有遇到硬阻塞才考虑 fork（见 §3.4）。

---

## 1. 已核实的边界事实

### 1.1 本机

| 项 | 实测值 |
|---|---|
| 系统 | Microsoft Windows 11 专业版，build **26200**（满足 Win11 原生 `zh-Hans-CN` 词级 OCR 前提） |
| Python | **3.13.0**，`py -0p` 只有 3.13 + 两个 3.12，**没有 3.14** |
| 中枢 MCP 客户端 | `hub/core/mcp/client.js`：spawn stdio 子进程、JSON-RPC 2.0 一行一条、协议 `2024-11-05`、超时 60s 默认、进程退出则全部在途请求 reject、stderr 留尾 2KB；`createMcpManager` 惰性启动 |
| 现有 MCP 配置 | `config/hub.json` → `mcp.servers` 只有 `stock` 一条 |
| 现有能力 | `mcp_tools`（列工具）、`mcp_call`（调一次）；契约 `timeoutMs: 90_000`，`danger:false` |

### 1.2 仓库

| 项 | 事实 |
|---|---|
| 版本 | `windows-computer-use-portable` 3.1.0，`MANIFEST.json` 生成于 2026-11-24 |
| 许可 | 仓库 MIT；`windows-mcp==0.9.0` MIT（JEOMON GEORGE）；`fastmcp==4.2.5` Apache-2.0（当前最新 4.2.6）。本地自用无冲突；若再分发需带许可文本 |
| 形态 | 76 KB 便携包 + FastMCP stdio 服务端 + 12 项非侵入自检 `verify.ps1` |
| 固定依赖 | `windows-mcp==0.9.0`、`fastmcp==4.2.5` |
| 默认排除工具 | `PowerShell,FileSystem,Registry,Clipboard,Process,Scrape,Notification` |
| `--no-control` | 关闭 10 秒倒计时确认弹窗与全局键鼠钩子；按官方 `SKILL.md`，**5 个核心工具仍可用**，不要误读成“禁用所有写工具” |
| 进程排除 | `WINDOWS_MCP_EXCLUDE_PROCESSES` 默认 `Antigravity.exe`；写操作 `forbid_self=True`，显式 `window='hwnd:…'` 是唯一绕过方式 |
| 重要StatusCode | `SELF_TARGET_BLOCKED`、`UIPI_BLOCKED`、`OCR_OCCLUDED`、`STALE_SNAPSHOT`、`AMBIGUOUS_*`、`PASTE_UNVERIFIED`、`OPERATION_ID_CONFLICT` 等 |
| 安装脚本行为 | `install.ps1 -Target generic` 只生成 `mcp_server_entry.json`，不改灵溪配置；脚本用 `uv venv --clear` 不指定 Python 版本 → 在本机很可能因 3.13 不满足 `>=3.14` 而失败 |

---

## 2. 灵溪可以用里面的哪些功能

分级定义：**A = 只读、可先接**；**B = 有用但必须补闸门**；**C = 暂缓**。

| 仓库工具 | 灵溪现状 | 级别 | 建议接法 | 关键说明 |
|---|---|---|---|---|
| `ListWindows` | `desktop_windows` 只能列标题/进程，无 hwnd、DWM 矩形、UIPI 状态 | **A** | 直接经 `mcp_call('windows-mcp','ListWindows',…)` | `<5ms`；拿到 `hwnd:<id>` 后才能精确消歧，避免“重名乱点” |
| `InspectWindow(view="controls")` | 无等价能力；`look` 是 OCR 文字，`desktop_look` 是图片路径 | **A** | 只读接入，默认 `bring_to_front=false` | UIA 控件树零图片 Token；返 `snapshot_id`，供 `UiaAction` 绑定 |
| `InspectWindow(view="text")` | 无精确等价 | **A** | 只读接入 | 取窗口最新尾部文本，适合读状态/报错 |
| `InspectWindow(view="ocr")` | `hub/vision/manager.js:59` 已做 **Windows.Media.Ocr 优先 + tesseract 回退**（`chi_sim+eng`）；但只有整图文字，**无词级框/坐标、无遮挡判定** | **A** | 作为 OCR 升级/兜底，先做对照测试 | Win11 原生 `zh-Hans-CN` **词级** OCR，返回每个词的**真实桌面坐标**与唯一性判定，不是灵溪 `desktop_*` 的 0–1000 比例坐标；需要坐标适配层。（2026-11-27 更正：旧版写「灵溪用 tesseract」不准确） |
| `InspectWindow(view="image", overlay="ruler")` | `desktop_look` 只给截图路径 | **A/C** | 只在有多模态读图时开 | 标尺在窗口左/外侧，0% 遮挡；数字已是真实桌面坐标；`CAPTURE_UNAVAILABLE` 时绝不退化为全屏截图 |
| `UiaAction` | `desktop_click` / `desktop_keys` 走 SendInput + 物理鼠标/键盘白名单 | **B** | 补确认后接；先只放 `invoke`、`focus`、`set_value` | 零鼠标后台操作；`snapshot_id`+`label` 或 `automation_id` 二选一，不能混用；`operation_id` 有 180s 幂等缓存，灵溪可映射成 action cid |
| `SendToWindow` | `desktop_type` = 剪贴板 + Ctrl+V 到前台窗口 | **B** | 补确认后接；默认禁止 `submit_unverified=true` | Owner-HWND 原子私密剪贴板，支持中文/多行/花括号，回读失败自动拦回车（`PASTE_UNVERIFIED`）；比现有 `desktop_type` 稳 |
| `BatchActions` | `plan_new`/`plan_step` 只是任务表，不是批量执行 | **C** | 第三阶段再评估；初期最多 5 步，保留 `abort_on_mouse_move=true` | 最多 25 步 / 30s；含 `click_text`、`paste`、`shortcut`、`wait_for` 等；风险最高，一旦 `SUBMITTED_UNVERIFIED` 严禁重发 |
| `ControlStatus` | 无 | **A/C** | 低优先级，运维时再看 | 服务端代码里出现的状态工具，非 5 个核心工具 |

### 2.1 不建议启用的 7 个旁路工具

| 被排除工具 | 灵溪已有等价物 | 不启用的理由 |
|---|---|---|
| `PowerShell` | `code_run`（V1.1，确认链 + 哈希 + 审计 + 进程树终止） | 任意 PowerShell 会绕过 V1.1 的全部安全契约 |
| `FileSystem` | `file_list` / `file_read` / `file_grep` / `file_write` / `file_edit`（工作区根 + 任务授权） | 任意路径读写会绕开 `files.resolveIn` 双判和禁区 |
| `Registry` | `local_env(full)` 只读 | 注册表直接写不在灵溪授权模型内 |
| `Clipboard` | `desktop_type` / `SendToWindow` 的私密剪贴板事务 | 全局剪贴板工具会污染用户剪贴板与云同步 |
| `Process` | `code_run` + 受控 `taskkill` | 任意进程操作超出当前权限模型 |
| `Scrape` | `web_search` / `browser_tabs` + CDP | 网页抓取走独立能力，避免重复暴露面 |
| `Notification` | `notify` / `qq_voice` / `tts_speak` | 出站消息已有确认与白名单 |

### 2.2 错误码到灵溪回话的建议映射

| 错误码 | 灵溪应怎么处理 |
|---|---|
| `SELF_TARGET_BLOCKED` / `UIPI_BLOCKED` | 停手，告诉用户“目标受保护/权限不足”，不要换 hwnd 硬试 |
| `AMBIGUOUS_TARGET` / `AMBIGUOUS_CONTROL` / `AMBIGUOUS_OCR_TEXT` | 要求用户指定窗口或传 `ocr_index` / `hwnd:` |
| `STALE_SNAPSHOT` / `TARGET_GONE` | 重新 `InspectWindow` 取快照，不复用旧 `snapshot_id` |
| `OCCLUDED_TARGET` / `OCR_OCCLUDED` | 先 `bring_to_front=true`（算写操作）或让用户切窗 |
| `PASTE_UNVERIFIED` | 只读核实后由人决定；**不要**自动补 `submit_unverified=true` |
| `INVOKED_OPENED_MODAL` | 转去处理报错里的 `hwnd:` 弹窗，不重点原按钮 |
| `INVOKE_DISPATCHED_TIMEOUT` / `SUBMITTED_UNVERIFIED` / `CAPTURE_FAILED_AFTER_ACTION` | 视为“可能已生效”，**禁止重发** |
| `OPERATION_ID_CONFLICT` | 换新 `operation_id`，不要复用改参数的同一 ID |

---

## 3. 接入架构与改动点

```text
QQ 私聊 / 桌面壳
        ↓ 同一个 Brain + ActionManager
灵溪中枢 runTool → mcp_call(server, tool, argsJson)
        ↓ 已有 hub/core/mcp/client.js（stdio JSON-RPC 2.0）
windows-mcp 3.1 独立进程（独立 .venv，惰性启动）
        ↓ UIA / WinRT OCR / PrintWindow / 私密剪贴板
目标 Windows 软件（记事本、计算器、微信、登录器……）
```

### 3.1 配置草案（不落地，仅供评审）

`config/hub.json` → `mcp.servers` 追加：

```json
{
  "name": "windows-mcp",
  "command": "{{PY314_VENV}}/Scripts/python.exe",
  "args": [
    "{{INSTALL_DIR}}/server/enhanced_server.py",
    "serve",
    "--no-control",
    "--exclude-tools",
    "PowerShell,FileSystem,Registry,Clipboard,Process,Scrape,Notification"
  ],
  "env": {
    "ANONYMIZED_TELEMETRY": "false",
    "WINDOWS_MCP_MERGE_WORD_NODES": "1",
    "WINDOWS_MCP_MAX_TREE_ELEMENTS": "600",
    "WINDOWS_MCP_MAX_IMAGE_WIDTH": "2560",
    "WINDOWS_MCP_MAX_IMAGE_HEIGHT": "1440",
    "WINDOWS_MCP_EXCLUDE_PROCESSES": "{{SHELL_EXE}},electron.exe",
    "PYTHONUTF8": "1"
  },
  "requestTimeoutMs": 90000
}
```

`{{SHELL_EXE}}` 不能照抄：先用 `Get-CimInstance Win32_Process` 看当前灵溪壳的真实进程名，再填进去；打包后若改名（如 `desk-companion.exe`）要同步改。不要填 `node.exe` 之类过宽的名字。

### 3.2 中枢侧改动优先级

- **阶段一（零改代码）**：用现有 `mcp_tools` / `mcp_call`，并把 `data/capability-policy.json` 写成 `{"overrides":{"mcp_call":"ask"}}`。能力矩阵已支持 `ask` 覆盖并复用现有确认链（`hub/core/permission/capability-matrix.js`）。
- **阶段二（推荐目标形态）**：在 `hub/capabilities.js` 拆出专用能力，例如 `win_list` / `win_inspect`（A，`danger:false`）、`win_act`（B，`danger:true`）、`win_type`（B，`danger:true`），`runTool` 里固定 `server='windows-mcp'` 并校验 tool 名。好处是确认条能说清“要操作哪个窗口、做什么”，而不是只有一句“调 MCP 工具”。
- **坐标适配**：现有 `desktop_click` 用 0–1000 比例坐标；`InspectWindow(ocr/image)` 给的是真实桌面像素。两者不要混用，新增的 `win_*` 能力应统一用 `hwnd:` / `snapshot_id` / `loc:[X,Y]`。

### 3.3 把新能力做成「要授权」的样式（复用现有授权面板，不另造开关）

用户已确认的方向：截图里的「观察授权」表（`shell/ui/app.js` 的 `renderPerms()`）就是现成的门禁入口。Computer Use Pro 里**灵溪还没有的那些能力**，不新建对话框、不新建独立开关，统一登记到这张表里，跟「读标签页 / 点屏幕 / 输入文字」并列，一样「授 30 分钟」、一样可撤销。

**好消息是这套机制是数据驱动的，加一项几乎不写 UI 代码：**

- 面板读 `listCapabilities()`（`hub/core/permission/capabilities.js`），每条 `{ id, label, scope, sensitive }` 自动渲染一行；有有效授权就显示「剩 N 分钟」＋「撤销」，没有就显示「未授权」＋「授 30 分钟」。
- 点授权走 `hub/permissionGrant` → `PermissionPolicy.grant()`，只能 `by='user'`（壳/菜单算用户），模型自己申请一律拒；`scope` 必填、`ttl` 必须为正；`sensitive:'high'` 的项硬上限 30 分钟（`SENSITIVE_MAX_TTL_MS.high`），界面也自动标「最多 30 分钟」。
- 真到用时由 `policy.check({ capability, scope })` 判，`scopeMatches` 支持 `类型:值` 与 `*` 通配（如 `app:notepad`、`dir:I:/work/*`）；撤销会按 `grant.id` 连带清掉已采集的观察数据。
- 所以「加一个新授权项」= 往 `CAPABILITIES` 数组加一行 + 在对应 `runTool` 分支里 `policy.check`。**界面、按钮、倒计时、撤销、清理全部复用。**

**建议登记成这几项（对应 §2 的分级）：**

| 新增授权 id | 面板文字 | scope 建议 | sensitive | 对应工具 | 门禁级别 |
|---|---|---|---|---|---|
| `windows.list` | 列窗口与句柄 | `window` | low | `ListWindows` | 观察授权（30 分钟） |
| `windows.inspect_ui` | 读窗口控件树 | `window` | medium | `InspectWindow(controls)` | 观察授权 |
| `windows.inspect_text` | 读窗口文字 | `window` | medium | `InspectWindow(text)` | 观察授权 |
| `windows.inspect_ocr` | 认窗口上的字 | `window` | high | `InspectWindow(ocr)` | 观察授权（含真实坐标，high 更稳） |
| `windows.capture` | 截窗口带标尺 | `window` | high | `InspectWindow(image)` | 观察授权 |
| `windows.uia_act` | 后台操作控件 | `app:<key>` | high | `UiaAction` | **观察授权 + danger 逐次确认（双闸门）** |
| `windows.send_text` | 往窗口输入文字 | `app:<key>` | high | `SendToWindow` | **观察授权 + danger 逐次确认** |
| （不登记） | — | — | — | `BatchActions` | C 级暂缓，连授权项都不上架 |

**两条必须分清的闸门，不能互相替代：**

1. **观察授权（30 分钟门禁）** 解决「她这一段时间能不能看这类东西 / 碰这类资源」，管的是**范围**。只读的 `ListWindows` / `InspectWindow` 走这一道就够。
2. **danger 逐次确认（能力矩阵 allow/ask/deny，`code_run` 那套打字确认）** 解决「这一次具体动作你同不同意」，管的是**单次**。写操作 `UiaAction` / `SendToWindow` 要**两道都过**——先有 30 分钟授权，再每次确认；`BatchActions` 更要把步数上限写进确认条。
   - 注意 `DISALLOW_ALLOW`（`hub/core/permission/capability-matrix.js`）已禁止桌面动作整体设成 `allow`，新写能力应照此办理：进 `DISALLOW_ALLOW`，且能力清单里 `danger:true`（默认 `ask`）。

**资源级 scope 怎么做：** 授权面板目前一行对应一个 `scope`（如 `window`、`app`）。要细到「只准动记事本」，scope 写成 `app:notepad`、要细到「只准这个窗口」写 `window:<hwnd>`；`scopeMatches` 已支持，白名单那种「本来就可以」的范围用 `addStanding()` 挂进去，不占用户授权条。这样确认条和授权表都能说清「哪个软件 / 哪个窗口」，而不是笼统一句「调 MCP」。

**验收补充点（并入 §5 P2）：** 面板出现新增行；未授权时中枢拒绝；授 30 分钟后 `policy.check` 通过、撤销后立即失效；`high` 项请求 24 小时仍只写 30 分钟；写操作在授权后仍弹逐次确认；`app:<key>` 授权不能作用于别的软件。

### 3.4 要不要下载源码内嵌（2026-11-27 决策）

**结论：不内嵌，按外部工具接。** 用户曾问「下载源码变成自己的代码是不是就不冲突」——误解了冲突的性质。

| 问题 | 真相 |
|---|---|
| 冲突是代码归属冲突吗 | **不是。** 合流冲突在灵溪自己的 `hub/capabilities.js:52`——`mcp_call` 标 `danger:false`，闸门 A/B 都不认它。这是灵溪的代码，跟第三方源码在不在仓库里无关 |
| 下载源码能补上闸门吗 | **不能。** 补闸门要改的是灵溪的 `capability-policy.json` 或 `win_*` 能力拆分，跟服务端源码无关 |
| 有许可风险吗 | **没有。** 仓库 MIT（Copyright 2026 Sensrey），底层 `windows-mcp==0.9.0` 也是 MIT（Copyright 2025 JEOMON GEORGE）。本地自用随便改；再分发须保留署名与许可文本（注意 `fastmcp==4.2.5` 是 Apache-2.0） |
| 内嵌的代价 | 背上 Python + FastMCP + UIA + OCR 的维护责任；上游 3.1 的 12 项自检、错误码、`operation_id` 幂等都要自己跟；改了源码后 `MANIFEST.json` 的 SHA-256 校验失效，出 bug 无法对照官方 |

**什么时候才值得 fork / 内嵌（三个真实理由）：**

1. **要改行为**：比如永久移除那 7 个旁路工具、把 `WINDOWS_MCP_EXCLUDE_PROCESSES` 硬编码、把 `--no-control` 的倒计时弹窗逻辑改掉——这些改配置做不到时才 fork。
2. **离线 / 便携终端不能联网**：需要把 76 KB 包 + venv（含 Python 3.14）一起打包，不依赖 `uv` 现场下载。
3. **要改工具签名**：比如给 `UiaAction` 加灵溪的 `operation_id` / 审计字段，或加灵溪专属的错误码映射。

即便 fork，也要**保留上游 LICENSE 与版权声明**，并把 fork 放在独立目录（如 `vendor/windows-computer-use-pro/`），不要混进 `hub/`，以便上游更新时对照合并。

### 3.5 能力对标：换手眼、学技巧、守规矩（2026-11-27 用户意图澄清）

用户真实意图：**灵溪哪项能力不如它，就替换成它的；并学它的做法。** 这是能力对标，不是代码归属。按「换 / 学 / 守」三分：

| 能力项 | 灵溪现状（已核实代码） | 判定 |
|---|---|---|
| 窗口精确识别 | `hub/desktop/control.js:189` 只有 `Get-Process MainWindowTitle` → pid/进程/标题，**无 hwnd、DWM 矩形、UIPI 状态**，重名窗口无法消歧 | **换**：接 MCP `ListWindows` |
| UIA 控件树 | 完全没有；`desktop_look` 只给截图路径 | **换**：接 MCP `InspectWindow(controls)` |
| 后台零鼠标操作 | `control.js:101` 用 `SetCursorPos` + `mouse_event`，**真实移动用户鼠标** | **换**：接 MCP `UiaAction` |
| 私密剪贴板 + 回读 | `control.js:128` 用 `Set-Clipboard` 全局剪贴板 + `SendKeys ^v`，**污染剪贴板、无回读校验** | **学**：移植 Owner-HWND + token + 回读机制到灵溪自己的 `desktop_type` |
| 词级中文 OCR 坐标 | 已有 Windows OCR 优先（`vision/manager.js:59`），但整图文字、**无词框与坐标** | **学**：移植词级命中 + 唯一性/遮挡判定 |
| 授权 / 确认 / 审计 / 群聊隔离 | 完整治理链（30 分钟授权、danger 逐次确认、`actions.jsonl`、会话隔离），**服务端完全没有** | **守**：绝不替换，这是灵溪的立身之本 |

**从源码学到的 5 个硬机制**（`server/enhanced_server.py`，176 KB，头部注释自述经两轮独立安全审计）：

1. **隔离 STA 子进程的 UIA Invoke**：`--internal-uia-invoke` 独立进程、独立 COM apartment、独立 `CUIAutomation8`，不与主进程共享 COM 对象；`PHASE:LOCATED → PHASE:INVOKED` 阶段信号，pre-locate 超时可 0-click 杀掉，避免卡死后乱点。
2. **词级 OCR + 严格唯一性与遮挡门**：匹配行内连续词框而非整行中心；重复命中报 `AMBIGUOUS_OCR_TEXT`；被遮挡的 `desktop_crop` 报 `OCR_OCCLUDED`，不猜。
3. **Message-Only Owner-HWND 原子私密剪贴板**：预分配 `CF_UNICODETEXT` + `AntigravityClipToken` + Win+V/云同步排除标志；任何失败回滚；`Ctrl+V` 前验 token，恢复时在 `OpenClipboard` 内再验；回读未验则**扣住回车**（`PASTE_UNVERIFIED`）。
4. **MSDN 合规 `PrintWindow` + `GetDIBits` + DPI 虚拟化检测**：`GetDIBits` 前把 HBITMAP 从 HDC 选出；限制 raw bitmap 内存（5120×3200）；DPI 虚拟化窗口 >96 DPI 跳过 `PrintWindow`；按 DWM 可见帧 1:1 裁剪；单窗口捕获严格限定（`CAPTURE_UNAVAILABLE`）。
5. **Live UIA RuntimeId 重验 + 真 offscreen 子树裁剪 + 指纹化 `operation_id` 幂等**：用 `RuntimeIdPropertyId=30000`（`VARIANT(array('i',...))`）在使用前重新定位控件，防快照过期；混淆点击靠指纹而非字符串 ID。

**关键判断**：这 5 条里，1/2/4/5 是「她怎么把 GUI 操作做稳」的技术，值得学；3（私密剪贴板）灵溪**必须学**，因为 `desktop_type` 现在污染用户剪贴板，是真实缺陷。但**学习 ≠ 把 176 KB Python 塞进灵溪**——按 §3.4 的决定，用 MCP 当外挂手眼，再把这 5 条逐条转化为灵溪自己的 Node 实现与验收用例。

---

## 4. 移植前必须补的安全设计

1. **确认闸门**：阶段一先把 `mcp_call` 升为 `ask`；阶段二按工具拆分 danger。QQ 群聊不得触发 B 级写操作，私聊按 `code_run` 的白名单口径。
2. **自写防护**：`WINDOWS_MCP_EXCLUDE_PROCESSES` 必须覆盖灵溪壳；同时留意“显式 `hwnd:` 可绕过自写阻止”，所以不能让模型自由拼 `hwnd:` 去指向壳自己。
3. **只读优先**：阶段一只暴露 `mcp_tools`、`ListWindows`、`InspectWindow(bring_to_front=false)`。
4. **写操作审计**：`mcp_call` 的调用要在 `actions.jsonl` 里能看出 `server/tool/operation_id`；若当前通用记录不够，补字段后再开写。
5. **幂等**：写操作一律带 `operation_id`（建议用 action cid 派生），避免重复执行；遇到 `INVOKED_DISPATCHED_TIMEOUT` / `SUBMITTED_UNVERIFIED` 禁止重试。
6. **不限时确认**：沿用 `code_run` 已定的规则——危险动作确认不限 60s，由人决定何时回“确认”。
7. **回滚**：所有改动只在 `config/hub.json` 的 `mcp.servers` 与可选的 `data/capability-policy.json`；删掉该条目并重启中枢即回滚，不动 Antigravity / Claude Code / Codex 的配置。

---

## 5. 分阶段实施与验收

| 阶段 | 做什么 | 验收点 |
|---|---|---|
| **P0 隔离准备** | clone 到独立目录；用 `uv venv --python 3.14` 建独立 venv；`uv pip install -r requirements.txt`；跑 `verify.ps1` 12 项自检；按 `MANIFEST.json` 核 SHA-256 | 12/12 通过；0 物理鼠标移动、0 真实剪贴板修改；Python ≥3.14 |
| **P1 只读接入** | 加 `mcp.servers` 条目；重启中枢；`mcp_tools windows-mcp` 应列出 5 个核心工具 + 7 个排除项不在列；`ListWindows`；对记事本跑 `InspectWindow(controls/ocr/text)` | `ListWindows` <10ms；`controls` 返回 `snapshot_id`；OCR 中文命中且坐标为真实桌面像素；无鼠标位移、无剪贴板变化 |
| **P2 受控写** | 设 `mcp_call: ask`；先计算器 `UiaAction(invoke)`，再记事本 `SendToWindow`（中文 + `{"code":200}` 多行）；测 `PASTE_UNVERIFIED` 与 `operation_id` 复用 | 确认链触发且不限时；动作后回读正确；审计含 server/tool/operation_id；重复 ID 返回 `DEDUP` 或 `OPERATION_ID_CONFLICT`；自写窗口被拒 |
| **P3 便携终端** | 同一包搬到终端；重填 `{{SHELL_EXE}}`；确认桌面会话可用；迁移人格/记忆/音色；`tts_speak` 本地出声 | 终端上 QQ 说“在本地说出来”能由终端音箱出声；`UiaAction` 不抢鼠标；中枢接口不变 |

**P0 的 Python 卡点**：`install.ps1` 原样跑会用系统 3.13；应显式 `uv venv --python 3.14 <dir>/.venv` 让 uv 下载 3.14（首次需联网），再 `uv pip install --python <dir>/.venv/Scripts/python.exe -r requirements.txt`。

---

## 6. 专用便携终端移植清单

- **可原样带走**：中枢 `hub/`、能力/权限策略、`data/personality/`、`data/brain/`、GSVI 音色与模型、`config/hub.json` 中除绝对路径外的结构。
- **必须改**：`config/hub.json` 里的绝对路径（语音模型、`cwdRoot`、QQ/NapCat 路径、`mcp.servers` 路径）；`WINDOWS_MCP_EXCLUDE_PROCESSES` 的壳进程名。
- **必须另存**：`private/` 下的 key/token 不进版本库、不写进文档；在新终端按最小权限重建。
- **渠道**：QQ 走 NapCat/AstrBot 时保持“出站优先”，中枢端点仍只绑回环；便携终端不需要新开对外监听端口。
- **非 Windows 终端**：替换 `windows-mcp` 为对应平台的控制栈（Android: ADB/uiautomator；Linux: AT-SPI/xdotool；浏览器场景: CDP），中枢侧仍用“能力 → `mcp_call` 或适配器 → 本地动作”的同一形态。
- **本地动作**：`tts_speak` 已真机验证发声成功；它和 `windows-mcp` 一样属于“壳在本地执行”，终端换了也只需换壳，不用改能力语义。

---

## 7. 风险与待决

1. **Python 3.14 阻塞**：仓库钉 `windows-mcp==0.9.0`（PyPI `requires_python >=3.14`），本机 3.13；未验证 uv 下载 3.14 后的完整安装。
2. **文档口径冲突**：`enhanced_server.py` 的片段推断可能把 `--no-control` 理解成“禁用控制类工具”，但官方 `SKILL.md` 明确说 5 个核心工具可用。**以 P1 实测为准**：若 `mcp_tools` 里看不到 `UiaAction`/`SendToWindow`，本方案的 B 级部分需重新设计。
3. **通用 `mcp_call` 的确认信息不足**：`ask` 能挡住未确认调用，但确认条未必展示“哪个窗口/哪个工具/什么参数”。阶段二拆专用能力前，B 级写操作不建议长期依赖通用确认。
4. **坐标体系不同**：比例坐标（0–1000）与真实像素不能混用；不写适配层会出现“看得到点不对”。
5. **UIA 覆盖不稳定**：微信/DirectUI/登录器可能 UIA 控件为空，需靠 OCR 兜底；OCR 被遮挡会拒识，不能静默改成全屏截图。
6. **许可证**：本地自用无问题；若把该便携包随灵溪一起分发，需保留 MIT / Apache-2.0 许可文本。
7. **本文件只是方案**：截至写入时未安装、未改配置、未提交代码。

---

## 8. 参考来源

- `https://github.com/Sensrey/windows-computer-use-pro`（README、AGENT_INSTALL.md、MANIFEST.json、install.ps1、mcp_config.template.json）
- `plugin/windows-computer-use/skills/windows-computer-use/SKILL.md`（工具参数、错误码、安全契约）
- `server/enhanced_server.py` / `server/requirements.txt`（环境变量、进程排除、固定依赖）
- PyPI：`windows-mcp 0.9.0`（`requires_python >=3.14`，MIT）、`fastmcp`（最新 4.2.6，Apache-2.0）
- 项目内：`hub/core/mcp/client.js`、`hub/core/mcp/index.js`、`hub/capabilities.js`、`hub/core/action/contract.js`、`hub/core/permission/capability-matrix.js`、`config/hub.json`、`hub/desktop/control.js`
