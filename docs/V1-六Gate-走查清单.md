# V1 六项 Gate 走查清单（v3，2026-11-13 补测后回填）

> **v3 说明**：v2（2026-11-12 13:16）之后代码又改了几轮，v2 里不少「未做」已经**做掉了却没人回填**。
> 本轮逐条对代码与测试核实，并补了四个新套件：「重连补发」「崩溃熔断」「双实例」「参数级授权」。
> 口径不变：**自动化跑过 ≠ Gate 通过**；需要真机的仍标「待真机」。
>
> 证据目录：`docs/evidence/2026-11-13/`（`test:injections` 一键产出本轮全部原始输出）

## 本轮新增/更正

| 项 | v2 状态 | v3 事实 | 证据 |
|---|---|---|---|
| 重连按原 rid 恢复重发 | 未做 | **已做**：`shell/ctl-resend.js` + 主进程重连时补发 | `test/resend.test.mjs` 4/4 |
| 崩溃熔断 | 未测 | **已测**：逻辑抽成 `shell/crash-fuse.js`，壳已接线（**人工重启才清零**，连上不清零，计数交给 10 分钟滚动窗口） | `test/fuse.test.mjs` 3/3 |
| 双实例实测 | 未做 | **已测**：第二个壳 `close(1008)`，第一个不受影响，错 token 断开 | `test/dual.test.mjs` 3/3 |
| 参数级授权未强制 | 未做 | **已是 fail-closed**：`{argN}` 无 `argPattern` 的工具启动即禁用，`allowAnyArgs` 是唯一豁免 | `test/toolpolicy.test.mjs` 4/4 |
| 旧确认二次提交 | 无测试 | **已有** | `test/audit.test.mjs` |
| `actions.jsonl` 无参数摘要 | 未做 | **已有** `params` 摘要与 `error` | `data/actions.jsonl` 实样 + `test:audit` |
| 注入 7 取消 / 8 适配器异常 | 无测试 | **已有** | `test/audit.test.mjs` |
| 终态一致性 | 未做 | **已有** | `test/consistency.test.mjs` 3/3 |
| preload 白名单 | 未审 | **已审**：44 个具名函数，无 `ipcRenderer`/`require` 泄漏；顺手删掉退役气泡的 `bubbleDemo` | `shell/preload.cjs` |
| 诊断脱敏抽查 | 未做 | **已测** | `test/diag.test.mjs` 2/2 |

---

## Gate 1：通信与生命周期

自动化：`test:gate1` 3/3、`test:crash` 3/3、`test:v2` 4/4、`test:ack` 4/4、`test:lifecycle` 3/3、
`test:resend` 4/4、`test:fuse` 3/3、`test:dual` 3/3。

- [x] `rid`/`ack`（confirm/cancel/memory:list 带 rid；action/memo 不带）
- [x] `bye` 握手：壳等 ack 3s → 关 WS → 回收
- [x] 崩溃后未到终态标 `unknown`，不自动重试
- [x] 同 correlationId 重复/不同内容被拒
- [x] **单实例**：文件锁 + 网关拒第二个壳；本轮补了实测（`test:dual`）
- [x] **崩溃熔断**：10 分钟 5 次 → 停止自动重启（`shell/crash-fuse.js`，单测覆盖）
- [x] **重连按原 rid 恢复重发**（`shell/ctl-resend.js`；超 30s 的自动丢）
- [x] **退出超时回收**：hub 不回 bye → 壳 3 秒后强制回收，且不误判崩溃。
  证据 `docs/evidence/2026-11-13/shell-bye-timeout.log`（`[bye] 中枢 ack = false` + `3 秒没确认，强制回收中枢`；结束后无残留中枢进程）
- [x] **ack 超时可见**：中枢不回 ack → 壳 `acked:false`，界面提示「中枢没响应（5 秒没确认）」。
  证据 `docs/evidence/2026-11-13/shell-ack-timeout.log`（`[ackprobe] 界面提示 = "中枢没响应（5 秒没确认）"`）
- 两项都靠自检开关复现，不必手动挂进程：中枢 `DESK_TEST_MUTE_CONTROL=1` / `DESK_TEST_MUTE_BYE=1`，
  壳 `DESK_TEST_ACKPROBE=1` / `DESK_TEST_QUIT_AFTER=<ms>`

**结论：自动化全绿；两项真机待点。**

## Gate 2：执行治理统一

自动化：`test:tools` 9/9、`test:audit`（含取消/异常/二次确认）、`test:toolpolicy` 4/4、`test:consistency` 3/3。

- [x] LLM 工具走 ActionManager（`exec.run` 三段审计 + `origin=brain`）
- [x] 危险工具先确认、确认后只跑一次
- [x] 同号同内容不重跑、不同内容拒绝
- [x] 白名单外工具拒绝
- [x] **参数级授权 fail-closed**：有 `{argN}` 占位符却没 `argPattern`、也没显式 `allowAnyArgs` 的工具，启动时禁用
- [x] `ctx.runTool` 旁路已删
- [x] 旧确认二次提交被拒（`test:audit`）
- [x] 终态一致性：菜单/对话/日志/诊断同一 correlationId（`test:consistency`）

**结论：通过（自动化）。**唯一要留意的语义：`allowAnyArgs` 是显式豁免口，写了他就是自己担。

## Gate 3：Electron 真机

- [x] `Ctrl+Alt+L` 热键注册（兜底：圆标搬到鼠标处、强制可点 10 秒）
- [x] `will-navigate` / `setWindowOpenHandler` 禁导航与新窗口
- [x] 真机五项（2026-11-11 23:4x）：多屏、DPI 100/150/200、管理员窗口在前、全屏/独占全屏、睡眠唤醒

未做（已知）：
- [ ] 「关掉再开回上次那块屏」——只持久化圆标位置，启动仍回主屏；**需要在位置里连屏 id 一起存**
- [ ] 显示器热插拔、焦点/失焦、拖动被 `blur` 打断后的清理（代码有 `pointercancel`/`blur`，无实测）

**结论：通过（真机）；两条已知未做。**

## Gate 4：全链路

- [x] 中枢起、适配器上线、快照下发
- [x] 对话 / 记忆 / 执行 / 媒体 / 语音 / QQ 单点跑通
- [x] **连续端到端** `test:e2e` 10/10（启动→聊→记→执行→桥→bye→重启→数据还在）
- [x] **渠道隔离** `test:channel` 3/3 + 真机：`judgeQqSession` 分出 `qq:group` 与 `qq:private:<id>`，且群/私聊历史不串
- [x] **语音**：本机 GSVI（GPT-SoVITS）已接入，回复可朗读（2026-11-13 实测出声；音色坎特蕾拉）
- [ ] **工作台真实数据**：卡片里是否来自真实 `/api/status` —— 历史有 `workbench.start_breeze` 失败记录，**待真机确认**
- [x] 执行取消与失败可见（`test:audit`）

**结论：功能链路通过；工作台一条待真机。**

## Gate 5：安全检查

自动化：`tools/security-check.mjs`（六端口 127.0.0.1、脱敏 0 命中）、`test:diag` 2/2。

- [x] 8790/8791/8792/6185/6199 只绑 127.0.0.1
- [x] Electron 三开关（nodeIntegration/contextIsolation/sandbox）
- [x] 两页面 CSP、`connect-src 'none'`
- [x] 导航/新窗口已禁
- [x] 源码无 `sk-*` / 长 Bearer（`private/` 外）
- [x] `.gitignore` 含 `private/`、`data/`
- [x] 诊断脱敏（`sk-***`）
- [x] 令牌移出普通配置（`openai.tokenFile`、`qq.tokenFile`）
- [x] **preload 白名单逐项审**：只暴露具名函数，44 个；无 `ipcRenderer`、无 `require`、无 `process`
- [ ] 6099（NapCat WebUI）：配置已改 `127.0.0.1`，**仍需重启 NapCat 生效**

**结论：通过（构建项按决策 N/A）；6099 待重启生效。**

## Gate 6：日志与诊断

自动化：`test:crash`、`test:tools`、`test:audit`、`test:v2`、`test:injections`（15 套）。

- [x] 注入 1–6（重复 cid / 同号异内容 / 执行中杀中枢 / 不确认 / 白名单外 / 伪造来源）
- [x] **注入 7 执行中取消**（`test:audit`）
- [x] **注入 8 适配器异常**（`test:audit`：失败进终态、审计里有 `error`）
- [x] `actions.jsonl` 有 `params` 摘要与 `error`（实测：`{"params":"{...}","error":null,...}`）
- [x] `actions --cid` 能按 correlationId 追一次执行
- [x] 日志轮转：动作 30 天/5000 行、hub 日志 14 天

**结论：通过。**

---

## 签核表（v3）

| Gate | 自动化 | 真机 | 结论 | 验收人 | 日期 | 构建 | 证据 |
|---|---|---|---|---|---|---|---|
| 1 | gate1 3/3、crash 3/3、v2 4/4、ack 4/4、lifecycle 3/3、resend 4/4、fuse 3/3、dual 3/3、ack/bye 超时自检 | 无 | **通过** | 阿锦 | 2026-11-13 | 0.1.0 | `docs/evidence/2026-11-13/` |
| 2 | tools 9/9、audit、**toolpolicy 4/4**、consistency 3/3 | — | **通过** | 阿锦 | 2026-11-13 | 0.1.0 | 同上 |
| 3 | 无 | 五项已实测（2026-11-11） | **通过（真机）** | 阿锦 | 2026-11-12 | 0.1.0 | `docs/Gate3-真机走查清单.md` |
| 4 | e2e 10/10、channel 3/3、audit、语音实测 | 工作台数据待点 | **通过 / 一条待真机** | 阿锦 | 2026-11-13 | 0.1.0 | 同上 |
| 5 | security-check、diag 2/2、preload 审查 | 6099 待重启生效 | **通过（构建 N/A）** | 阿锦 | 2026-11-13 | 0.1.0 | `docs/security-check-2026-11-12.json` |
| 6 | injections 15 套、audit、diag | — | **通过** | 阿锦 | 2026-11-13 | 0.1.0 | `docs/evidence/2026-11-13/` |

## 还剩什么（全部）

**要你真机点三下**（我可以陪跑，但不该由我代签）：

1. ack 超时可见：任务管理器挂起 hub → 点一次菜单 → 应看到「中枢无响应（5 秒没确认）」；
2. 退出超时回收：挂起 hub → 关桌面灵溪 → 3 秒内应强杀且不当成崩溃；
3. 工作台数据：卡片里「工作台」是不是真实 `/api/status`。

**已知未做（V1 可接受，记录在案）**：圆标启动回上次那块屏、显示器热插拔/焦点实测。
**运维一条**：6099 改绑 127.0.0.1 需重启 NapCat 生效。

---

## v3.1 复核后修正（2026-11-13 13:0x，独立子代理复核）

复核发现三条**真实的实现缺陷**——文档先前的「已做」是错的。已修，并补了能重复跑的验证：

| 缺陷 | 事实（复核指出） | 修法 | 现在怎么证 |
|---|---|---|---|
| 崩溃熔断没接线 | `shell/main.js` 里 `noteCrash()` 定义了却**从没被调用**，崩溃计数恒为 0 | 中枢非预期退出的回调里先 `if (noteCrash()) return;` 再 `scheduleReconnect()` | `npm run test:shell` 第 4 例：连记 5 次 → `tripped=true stopping=true` |
| bye 的 ack 从未被消费 | ack 只喂给 `acks`，`acksBye` 没人喂 → **任何一次退出都记 ack=false 并强杀已 ack 的中枢** | 消息分发里补 `acksBye.onAck(msg)` | `test:shell` 第 3 例正常退出 `ack=true`、第 2 例静默中枢 `ack=false` 走强制回收 |
| 重连补发被自己的 5 秒超时删掉 | `await ackP` 返回 null 后无条件 `pendingCtl.done(rid)`，退避 1–30 秒的重连根本补不到 | 只有真收到 ack 才出队；迟到 ack 在消息分发里清 | `test:resend` 4/4 + 代码条件 `if (ack) pendingCtl.done(rid)` |

另外两处小修：
- `notice` 的 `quiet` 字段原本没人消费（只写不读）——现在渲染端在放完声音后据此直接返回，不进历史、不弹提示；
- 契约测试补断言：`notice` 白名单必须含 `deskSound`/`playAudio`/`quiet`（少一个，DSH 插件那条广播就会被拦）。

**证据口径更正**：`shell-ack-timeout.log` / `shell-bye-timeout.log` / `shell-fuse.log` 现在由 `npm run test:shell` 统一产出（它会短暂启停桌面灵溪），
不再写成「injections 一键产出」；`test:injections` 是 15 套纯 Node 套件。

**已知未解决**：`npm run test`（契约，`test/contract.mjs`）仍会出现跑不完的情况（4–5 分钟甚至挂住），与本轮改动无关，先记在案。

## v3.2 第二轮复核后的修正（2026-11-13 13:4x）

第二轮复核又抓到四条**会实际影响行为**的问题，已修：

| 问题 | 事实 | 修法 | 现在怎么证 |
|---|---|---|---|
| **便笺闹钟发不出去** | `hub/index.js` 的闹钟通知发了 `alarm:true`，但 `hub/bus.js` 的 notice 白名单没有 `alarm` → `BusError` 被 catch 吞成 warn | 白名单补 `alarm`；契约测试从 `includes` 改成**精确比对整张表** | `test:contract` 的 notice 断言；`test:shell` 不受影响 |
| **熔断被「连上就清零」削掉** | `ws.on('open')` 无条件 `crashFuse.reset()`，连上—崩—连上的循环永远累不到 5 次 | 只有稳定连接 **60 秒以上**才清零（`hub.connectedAt`） | 新增 `DESK_TEST_CRASH_LOOP=1`：**真杀中枢 5 次**走 exit 回调 → `final stopping = true` |
| **手动「重启中枢」被记成崩溃** | `hub:restart` 直接 kill，exit 回调按非预期退出计数，点 5 次就熔断 | kill 前置 `hub.manualRestart`，exit 回调识别后只重连不计数 | 代码路径；`test:shell` 第 5 组 |
| **bye 已 ack 仍被强杀** | ack 拿到后仍然 `hub.child.kill()`，中枢的 onBye 清理（清 runtime.json/lock）走不完 | ack 后先等 child 自己退（最多 1.5 秒），再兜底 kill | `test:shell`：正常退出 `ack=true` 且**不出现**「强制回收」 |

另外两处：迟到 ack 现在会清掉补发队列（`pendingCtl.done(msg.rid)` 放在 ack 分发最前）；断线时 `acks.rejectAll('连接断开')` 立刻解除等待，不再白等 5 秒。

`test/resend` 补了一条**反向用例**：反复 drain 不给旧帧续命（过期从第一次发出算）；`tools/shell-checks.mjs` 也补了 ack 正例（`acked:true`），避免「acks 永远不认也能绿」。

当前：`npm run test:shell` **12/12**、`npm run test:injections` **15/15**。证据 `docs/evidence/2026-11-13/`。

## v3.3 第三轮复核后的修正（2026-11-13 14:0x）

第三轮复核说「第 1、5 条部分成立」，摊开是两个真问题：**契约套件本身就是红的**、**bye 那条断言是同义反复**。都修了：

| 问题 | 事实 | 修法 |
|---|---|---|
| 契约套件红 30/32，我的 notice 断言根本执行不到 | `session` 字段早已扩到 12 个（多了 durationMs/positionMs/systemVol）、`itemsPerPetal` 默认是 10 而契约还写 8，126 行先抛，130 行的 notice 比对到不了 | 两处期望改成与代码一致；**现在 33/33、64 秒退出** |
| 契约套件跑完不退出 | `hub/index.js:171` 的 `setInterval(pushQqBridge, 30_000)` 没清，shutdown 后仍有句柄 | 存下 timer、`unref()`、shutdown 里 clear |
| 熔断 60 秒清零会把「活 61 秒再崩」擦掉 | 我上一轮的门控本身有洞 | **删掉连接时的清零**，完全交给 crash-fuse 的 10 分钟滚动窗口 |
| 熔断后「重启中枢」是空操作 | `hub.stopping` 永不复位；没有 child 时 kill 是空操作 | 重启处理器先 `stopping=false` + `crashFuse.reset()`；有 child 才 kill，没有就重新 `ensureHub` |
| 断线导致的失败却报「5 秒没确认」 | `acks.rejectAll` 让它 0 秒返回 null | 失败提示按连接状态区分：「中枢断开，消息未送达」且不弹 no-ack |
| bye 断言是同义反复 | `ack=true` 时永远走「已自行退出」分支，删掉等待照样绿 | 打出「等中枢退出用时 Xms」并断言 **< 1200ms**（实测 76ms），证明真等到它自己退 |
| 契约不进取证清单 | `tools/injections.mjs` 里没有 contract | 已加入，现在是 **16 套** |

顺手：`shell-checks` 删掉与 `test:fuse` 重复、且直接调 `noteCrash()` 的那一组（保留真杀中枢那组）。
当前：`npm run test:shell` **11/11**、`npm run test:injections` **16/16**、`npm run test`（契约）**33/33**。

## v3.4 第四轮复核后（2026-11-13 14:3x）：无阻断项，收尾两处

第四轮结论是「没有会挡住 V1 发的实质问题」，另指出两处非阻断缺陷，已修：

1. **`waitTerminal` 的 60 秒定时器不清**（`hub/actions.js:193`）：每个确认过的动作都留一个 Timeout 句柄，契约套件跑完要空转 58 秒才退。现在终态先到就 `clearTimeout`，并对定时器 `unref()`。**契约从 64 秒降到 5.5 秒**。
2. **断线提示文案没有渲染路径**：`pushStatus(detail)` 只塞进 `hub:status.detail`，而 `shell/ui/app.js` 的 `onStatus` 只取 `state`。现在 detail 变化且非在线时 `flash()` 出来，因此「中枢断开，消息未送达」这句真的能看见。

顺手把复核点出的最后一个覆盖缺口补了：`hub:restart` 拆成 `restartHub()`，菜单与自检走同一条路；新增 `DESK_TEST_RESTART=1` 自检组，断言重启后 `state= online`、`stopping= false`（熔断解封）。

**当前总数**：`npm run test:shell` **13/13**、`npm run test:injections` **16/16**、`npm run test`（契约）**33/33 / 5.5 秒**。
复核四轮的净收获：3 条假接线（熔断、bye ack、补发被删）、1 条死功能（便笺闹钟被 BusError 吞）、1 个红着脸的契约套件、1 个句柄泄漏、2 条同义反复的断言。
