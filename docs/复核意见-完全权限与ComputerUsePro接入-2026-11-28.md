# 复核意见：完全权限 + 私密剪贴板 + Computer Use Pro 接入

> 复核对象：`I:/desk-companion`，HEAD `5f55337`（本地领先 origin 4 个提交，工作树只有本复核文档未跟踪）
> 复核时间：2026-11-27 23:52 – 2026-11-28 00:20
> 方式：读代码 + 逐条对撞你的自述 + 跑了 4 组测试 + 两处**可执行证明**（R2、N1）
> 说明：workbuddy 异源通道第 4 次探活仍返回 `null`，所以这仍是单方意见。

---

## 0. 结论

三条红线**都成立**（§1）。你列的两个疑点里：

- **R2 成立**，而且是可执行的越权：授权窗口 A、实际操作窗口 B。已用一行 JS 证明。
- **R1 成立**，机制和后果都如你所说。

另外我们查出一条**比 R2 影响更大的功能缺陷**（N1）：`win_*` 的授权 scope 与检查用的 scope 对不上，
**非完全权限下四个 win_* 永远被拒**——面板上授了也没用。也就是说 D 的「30 分钟授权」这道闸门目前是死的，
实际能用的只有「完全权限」一种状态。这条已用 PermissionPolicy 实例证明（§4 N1）。

| 编号 | 结论 | 一句话 |
|---|---|---|
| R1 | **成立** | 策略文件不在库里，丢一次就退回 `mcp_call` danger:false，群聊可调 |
| R2 | **成立** | `{ window, ...argsObj }` 顺序错，模型给的 window 覆盖已授权那个 |
| N1 | **成立（新）** | win_* 授权给的是 `app`/`window`，代码查的是 `window:<标题>` → 永远不匹配 |
| N2 | **成立（新）** | 完全权限下 `mcp_call` 无窗口授权、无确认，能绕过 D 的整套映射 |
| N3 | 成立（潜在） | 完全权限的虚拟 grant id 按毫秒生成 → `list/get` 恒空、`candidates.add` 必抛 |
| N4 | 成立（潜在） | R6 的 standing 形状确实会 `chk.grant.id` TypeError，今天不可达 |
| N5 | 成立 | 剪贴板恢复把非 HGLOBAL 格式（CF_BITMAP 等）也回灌成句柄，图片类剪贴板可能坏 |
| N6 | 成立 | 全仓没有剪贴板历史排除标记；输入的文字会进 Win+V 历史（R7 的说法与代码不符） |
| N7 | 成立（语义） | 完全权限**不免**桌面动作授权，但文案说「不再要求观察授权」、按钮叫「权限·全」 |

---

## 1. 三条红线（逐条核过）

**红线 1：群聊不能跑 danger 工具。** 成立。
`listTools()` 的 `danger` 仍取 `capabilityMatrix.effectiveDanger(c.id)`（`hub/index.js:762–764`），
`#fullAccess` 只出现在 `request()` 的 `needsConfirm` 计算、观察网关和指标里，没有一处改 `entry.danger`
（`actions.js:544–548`）。闸门 A 依 `tool.danger` + `dangerAllowedFor(session)`
（`hub/adapters/brain/index.js:99–103`：只有 `desktop` 与 `qq:private:<x>` 为 true，群一律 false）。

**红线 2：完全权限只能壳开。** 成立，两道：
`request()` 在入队**之前**拒非 shell（`actions.js:475–482`，`FULL_ACCESS_SHELL_ONLY`）；
handler 里再校验一次 `meta.origin === 'shell'`（`actions.js:856–862`）。
关的动作 `danger: !on` —— 开着时关也要确认，符合你写的「关不能靠总开关自己」。

**红线 3：code_run 契约未动。** 成立。`git show --stat 47f9cdd a6a9f7a 5f55337` 的改动文件里
没有 `hub/core/code/*`、没有 code_run 的契约行；三次提交碰的是 actions / observation gateway /
desktop control / feature-manifest / index / ui / capabilities / contract / permission capabilities / matrix。

---

## 2. R1：策略文件不在版本库 —— 成立

`data/` 被忽略，`capability-policy.json` 放在里面。`hub/index.js:664–670` 读不到就是 `{}`（**fail-open**），
`hub/capabilities.js:52` 里 `mcp_call` 本来就是 `danger: false`。
所以一次「换机器 / 重装 / rm -rf data」就回到：群聊 → `mcp_call` → `UiaAction`，闸门 A/B 都不参与。

建议（二选一，别都做）：
1. 把这份策略移进 `config/`（跟着仓库走），启动时**校验**：`mcp.servers` 非空而覆盖表里没有
   `mcp_call: ask` 就拒绝启动或强制降级为 ask；
2. 在代码里判定：**只要配了能操作窗口的 MCP 服务器，`mcp_call` 就是 danger:true**，用户想放行才覆盖成 allow。
   （更符合「安全默认由代码守、用户覆盖要走确认」的既有风格。）

---

## 3. R2：`win_act` 的 window 可被覆盖 —— 成立

`hub/index.js:1216–1217`：

```js
checkWindowsGrant('windows.uia_act', `window:${window}`);   // 按 A 判
const r = await mcp.call('windows-mcp', 'UiaAction', { window, ...argsObj });  // 实际用 B
```

`argsObj` 是模型自由给的 JSON（1207 行只做 JSON.parse，没有键过滤）。展开在后 → 覆盖生效。
可执行证明：

```
{ window: '记事本', ...{ window: '秘密文档' } }.window  →  '秘密文档'
```

后果：授权 scope 只约束了「检查时的那个窗口」，真正的操作目标由模型决定。

**修**：`{ ...argsObj, window }`，并在解析后 `delete argsObj.window`（双保险）。
`win_inspect`（1200）与 `win_type`（1227）都是字面量、不展开，不受影响。

---

## 4. 新发现

### N1（最要紧）：`win_*` 的授权 scope 与检查 scope 对不上 —— 非完全权限下永远被拒

- 面板授的是描述符里的 scope：`hub/core/permission/capabilities.js:22–28`
  `windows.uia_act` → `scope: 'app'`，`windows.list` → `'window'`，`windows.send_text` → `'app'`。
  壳只发 `{ capability: cap.id, scope: cap.scope }`（`shell/ui/app.js:3117–3122`），没有按窗口授的入口。
- 代码查的是 `window:<标题/hwnd>`：`hub/index.js:1184/1198/1216/1226`。
- `policy.check()` 的匹配是 `scopeMatches(g.scope, wanted)`（`policy.js:177–180`），
  锚定等值或 glob，`'app'` 对 `'window:记事本'` → false。

可执行证明（用真的 `PermissionPolicy`）：

```
授权 windows.uia_act / scope='app' 之后
check({capability:'windows.uia_act', scope:'window:记事本'})  →  {"allowed":false,"reason":"没有有效授权"}
check({capability:'windows.uia_act', scope:'app'})            →  {"allowed":true, ...}
scopeMatches('app','window:记事本')                            →  false
```

后果：**没开完全权限时，`win_list` / `win_inspect` / `win_act` / `win_type` 全部不可用**；
面板上授了 30 分钟也没用；唯一能用的状态是完全权限——而那正好是「不要求授权、不要确认」的状态。
所以 D 的「双闸门」实际退化成单闸门，而且是把人往总开关上推。
你文档里「未授权时被拒已实测」成立，但那是因为**授权后也被拒**；「授权后仍需逐次确认」这条没有实测，也不可能成立。

**修**（两条路，选一条）：
- 让描述符与检查对齐：把 22–28 行的 scope 改成 `app` 之外的真实形状，或让面板支持「授这个窗口」并把
  `window:<标题>` 传下去（同时保留一个「整类放行」的粗粒度项，scope 用 `app` 并在代码里 `app` 视为通配）；
- 或者反过来：代码侧接受「capability 已授 + scope 为 app/desktop」作为整类放行，只把这些 scope 记进审计
  （放弃逐窗口粒度，诚实一点）。

### N2：完全权限下 `mcp_call` 是绕过 D 的后门

`mcp_call`（`hub/index.js:1231–1247`）不查任何窗口授权，直接把 `{server, tool, args}` 交给 MCP。
在完全权限下 `needsConfirm=false`（`actions.js:548`），而 `mcp_call` 的 danger 是靠 runtime 覆盖变成 true 的
（R1）——一旦开了完全权限，这条路径**既无确认、也无窗口 scope**，模型可以直接
`mcp_call|windows-mcp|UiaAction|{"window":"任意窗口",...}`。
`--exclude-tools`（PowerShell/FileSystem/Registry/Clipboard/Process/Scrape/Notification）挡的是另一类工具，
挡不住 UIA 本身。

建议：`mcp_call` 进 `LOCKED_TO_ASK`（完全权限也不跳），或对 `server === 'windows-mcp'` 强制走 win_* 映射
（把通用调用限制成 `ListWindows/InspectWindow` 这类只读白名单）。

### N3：完全权限的虚拟 grant id 不稳定（潜在功能缺陷）

`gateway.js:40–47` 每次调用都 `expiresAt = Date.now() + 30min`，id = `fullaccess:${expiresAt}` —— 毫秒级，
两次调用必然不同。而 `list()` / `get()` 用 `o.permissionRef === chk.grant.id` 比对（`:78`、`:88`），
所以**完全权限下写进去的观察永远读不回来**；
更要紧的是 `candidates.add` 用 `policy.findValid(ref)` 校验（`:96`），合成 id 从不在 `#grants` 里 →
必抛 `PERMISSION_GONE`。今天只有 `observation-mock` 走 observe+candidates（默认关），所以是潜在；
一旦 browser/desktop 的观察要记候选，这条会现形。
**修**：会话级稳定 id（例如 `fullaccess:session:<startedAt>`，在 gateway 构造时生成一次），
并把该 grant 注册进 policy 或让 `candidates.add` 对 `source:'fullaccess'` 放行。

### N4：R6 的 standing 形状 —— 确实有问题，今天不可达

`policy.js:204` 返回 `{ allowed: true, standing: {...} }`，**没有 `grant` 字段**；
而网关三处都写 `chk.grant.id`（`gateway.js:64/78/88`）。若某个观察能力和 standing 撞上，就会 TypeError。
今天 standing 只挂了 `desktop.open_app` / `desktop.focus_window` / `desktop.send_keys`（`index.js:622–626`），
观察能力的命名是 `browser.read_*` / `desktop.read_*`，不会撞 —— 属脆弱耦合，不是活 bug。
建议网关统一 `const ref = chk.grant?.id ?? 'standing'`，或让 `check()` 对 standing 也返回一个稳定 grant。

### N5：剪贴板「保存全部格式再恢复」会把非 HGLOBAL 格式搞坏

`SaveAll()`（`control.js:190–211`）枚举**所有**格式，对每个 `GetClipboardData(f)` 做 `GlobalSize` + `GlobalLock` + 拷字节；
`Restore()`（`:230–243`）再把每个 `(format, bytes)` 用 `GlobalAlloc` 包回去 `SetClipboardData`。
但 `CF_BITMAP` / `CF_PALETTE` / `CF_ENHMETAFILE` / `CF_METAFILEPICT` / `CF_OWNERDISPLAY` 不是 HGLOBAL 句柄，
`GlobalSize` 对它们无意义。轻则这些格式丢失，重则把一个 HGLOBAL 当 HBITMAP 塞回剪贴板 ——
用户剪贴板里的图片可能变成一个坏条目。
**修**：只保存 HGLOBAL 类格式（`CF_UNICODETEXT`/`CF_TEXT`/`CF_DIB`/`CF_HDROP`/HTML/RTF），其余跳过；
或对 GDI 类用 `CopyImage`/`CopyEnhMetaFile` 单独处理（成本高，不建议）。

### N6：没有剪贴板历史排除标记，R7 的说法与代码不符

全仓搜不到 `ExcludeClipboardContentFromMonitorProcessing` / `CanIncludeInClipboardHistory`。
而 `SetPrivate()` 同时写了 `CF_UNICODETEXT`（`control.js:220`），所以打字期间那段文字是**明文在全局剪贴板**上，
Windows 的剪贴板历史（Win+V）会照收。所谓「私密」只体现在「用完恢复原剪贴板」，不是「不落历史」。
R7 写「验证了 Win+V 排除标志」——代码里没有这个标志，这句要删掉或改成实测结论。
（另外：崩溃在 SetPrivate 与 Restore 之间时，用户的剪贴板会停在私有内容上，`finally` 覆盖不到进程被杀。）

### N7：完全权限不免桌面动作授权，文案要改

`index.js:618` 给 desktop 的 `authorize` 是 `permissions.check`，**没有接 fullAccess**；
所以开着完全权限时 `desktop_type` / `desktop_click` 仍要 30 分钟 grant。
但开启时的通知写「不再逐次确认、**不再要求观察授权**」（`actions.js:872`），面板按钮写「权限·全」——
用户会以为桌面动作也免了。要么把文案改成「免逐次确认、免观察授权；桌面动作仍按授权走」，
要么把 desktop 授权也纳入完全权限（不建议，那是另一类闸门）。

---

## 5. 其余疑点判断

- **R3（完全权限跨重启保留）**：可接受，但建议两件事——启动时把 warning notice 改成**常驻**警示（信息卡上已有的 `.warn` 色够用），
  以及 4 小时后自动降级或弹一次「还开着，要不要关」。现在的「只在启动日志/notice 说一次」容易被忘掉。
- **R4（LOCKED_TO_ASK 够不够）**：不够。至少要把 **`mcp_call`**（N2）与**对外发送类**
  （`qq_voice`、`send_qq`、`qq.send` 之类）加进去：一个是「能操作任意窗口」，一个是「话已经发出去了收不回」，
  这两类被一个开关一次抹掉确认，风险与「改记忆」不同但同样不可逆。
- **R5（scope 匹配强度）**：`scopeMatches` 是锚定 glob（`^…$`），本身不会跨匹配，`window:记事本` 不会命中
  `window:记事本2`；带 `*` 的才能扩。真正的问题不在这里，而在 N1——两边 scope 根本不是一种形状。
  若将来面板开放手输 scope，`window:*` 就等于全窗口，那时必须挡。
- **R6（观察网关 standing）**：见 N4。另外 `candidates.add` 的 `policy.findValid` 对完全权限合成的 ref 永远失败（N3）。
- **R7（剪贴板平台覆盖）**：见 N5/N6。只用一台 Win11 26200 验证过，`Add-Type` 编译与 SendKeys 在多语言/Server 版本上的差异仍是未知；
  另外「私密」别当保密，它只保证恢复。

---

## 6. 测试实跑

```
tools/regress.mjs                      → 148 项全过（200.9s）
test/full-access.test.mjs              → 7/7
test/win-capabilities.test.mjs         → 5/5
test/desktop-gui.test.mjs              → 9/9
```

文档里的 163 是 `node --test test/*.test.mjs` 的口径（按 test() 计数），regress 是 148（按文件+两项静态检查），两者不冲突。

**测试没能覆盖到的**（也就是这次复核的价值所在）：
- R2 没有用例（没有「argsObj 带 window」的反向测试）；
- N1 没有用例（`win-capabilities` 只测了「未授权被拒」，没测「授权后能过」——而后者是坏的）；
- N3 没有用例（V14 只断言 `permissionRef` 前缀，没断言 `list()` 能读回）；
- N5/N6 平台相关，单测覆盖不到。

---

## 7. 我核对过、没核对的

**核对过**：三条红线的代码路径；R1 的加载与 fail-open；R2 的展开顺序（可执行证明）；
N1 的 scope 不匹配（可执行证明）；N3/N4 的网关代码；N5/N6 的 C# 与 `SetPrivate`；
`config/hub.json` 的 `--exclude-tools` 与 `WINDOWS_MCP_EXCLUDE_PROCESSES`；`data/capability-policy.json` 内容；
三次提交的 `--stat`（确认没碰 code_run）。

**没核对**：没起真机 MCP 进程跑 `UiaAction`（要真窗口，且会动用户的桌面）；没跑剪贴板 C# 真机；
没验证 windows-mcp `--exclude-tools` 对工具名的实际裁剪效果（要起服务列工具）；
`vendor/windows-computer-use-pro` 的 Python 侧实现没读（不在本次改动面）。

---

## 8. 建议的修复顺序

1. **R2**（3 行）：`{ ...argsObj, window }` + 拒 `argsObj.window` —— 这是活的可执行越权。
2. **N1**（一处或两处 + 面板）：让 scope 两边对齐，否则 D 的授权层是装饰品，把人逼向完全权限。
3. **N2**（一项配置 + 一行）：`mcp_call` 进 `LOCKED_TO_ASK`，或对 windows-mcp 只放只读工具。
4. **R1**（一处 + 启动校验）：策略进 `config/` 或代码里强制 danger:true。
5. **N3/N4**（网关十来行）：稳定 grant id；`chk.grant?.id` 兜底。
6. **N5/N6**（C# 十行）：只恢复 HGLOBAL 类格式；若确实要挡历史，补 `ExcludeClipboardContentFromMonitorProcessing`。
7. **N7/R3**（文案 + 一个降级策略）：把「完全权限」实际覆盖范围说准，别让用户以为桌面也免了。

---

## 9. 修复记录（2026-11-28 00:05 前，阿锦说「修修」）

七条全做了，另外补了三条回归断言。

| 项 | 改了什么 | 文件 |
|---|---|---|
| **R2** | `win_act` 解析后 `delete argsObj.window`，并把已授权的 `window` 放到展开之后：`{ ...argsObj, window }` | `hub/index.js` |
| **N1** | 七个 `windows.*` 授权项的 scope 统一成 `window:*`（glob 覆盖 `window:<标题>`），`win_list` 的检查范围也从 `desktop` 改成 `window:*`；标签补「（全部窗口）」，让面板上看得见粒度 | `hub/core/permission/capabilities.js`、`hub/index.js` |
| **N2/R1** | `mcp_call` 与 `qq_voice` 进 `LOCKED_TO_ASK`：`mcp_call` 从此恒为 ask（完全权限也跳不过），这同时把 R1 的 fail-open 堵上了 —— 即使 `data/capability-policy.json` 丢了，`managedDefault` 也会因为 lockedToAsk 给出 ask，群聊闸门 A 照常生效 | `hub/core/permission/capability-matrix.js` |
| **N3** | 虚拟 grant 改成会话级稳定 id `fullaccess:session:<创建时刻>`；`candidates.add` 对这条 id 放行（关掉完全权限后仍会被 `policy.list()` 那次过滤筛掉） | `hub/core/observation/gateway.js` |
| **N4** | 新增 `refOf()`：真实 grant 用 `grant.id`，standing 合成 `standing:<cap>:<scope>`；`observe/list/get` 三处不再直接 `chk.grant.id`；standing 没有 expiresAt 时给 30 分钟兜底 | `hub/core/observation/gateway.js` |
| **N5** | C# 加 `IsCopyableFormat()`：跳过 CF_BITMAP / CF_METAFILEPICT / CF_PALETTE / CF_ENHMETAFILE、OWNERDISPLAY 与 DSP 系列、GDI 私用区；`SaveAll` 里 `if (!IsCopyableFormat(f)) continue;` | `hub/desktop/control.js` |
| **N6** | `SetPrivate()` 写入 `CanIncludeInClipboardHistory=0` 与 `CanUploadToCloudClipboard=0`（DWORD 0），让 Win10/11 的剪贴板历史与云同步跳过这段；新增 `AllocDword()` | `hub/desktop/control.js` |
| **N7** | 开启提示改成「危险动作不再逐次确认、观察不再要求 30 分钟授权。桌面动作授权与文件授权仍然生效，硬规则不变，每个动作都会留痕」 | `hub/actions.js` |

**没做的**：R3 的「自动降级」没加（会把用户正在用的模式替他关掉，属于产品决定）；启动时那条 `完全权限仍开着` 的 warning notice 保留原样，不自动关。

### 验证

```
node test/full-access.test.mjs        → 8/8（新增 V15：standing 不 TypeError；V14 扩了 id 稳定性、list/get、候选放行/关闭后拒绝）
node test/win-capabilities.test.mjs   → 8/8（新增：scope 对齐、真授权一次后放行、R2 源码回归）
node test/desktop-gui.test.mjs        → 9/9（新增：SaveAll 跳过非 HGLOBAL、两条历史标记）
node test/capability-matrix.test.mjs  → 13/13（LOCKED_TO_ASK 动态遍历，自动覆盖新加的两项）
node tools/regress.mjs                → 148 项全过
```

另外单独做了一次 **C# 编译验证**：用 `makeDesktop({ runImpl })` 截获 `typeText` 真正要跑的 PowerShell 文本，
抽出 `Add-Type` 块交给 PowerShell 5.1 编译 → `COMPILED_OK`。
（第一次按原样抽会报错，原因是我把 PS1 以无 BOM UTF-8 落盘、PS5.1 按 GBK 读中文注释把 here-string 弄坏了；
实际运行路径是 `-Command` 传 argv，不受这个影响。加 BOM 后编译通过，说明改动本身语法没问题。）

**仍然没验证**：真机 MCP 的 `UiaAction`/`SendToWindow` 没跑（要真窗口，会动桌面）；
真机剪贴板没跑（会碰用户剪贴板）；`CanIncludeInClipboardHistory` 在这台 Win11 上是否真被遵守没实测——
只保证「写了这个标记、编译通过、不影响粘贴」。
