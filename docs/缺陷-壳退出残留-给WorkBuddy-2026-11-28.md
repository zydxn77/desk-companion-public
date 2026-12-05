# 缺陷报告：壳退出后残留进程（给 WorkBuddy）

> 审查时间：2026-11-28 22:36–22:50（Asia/Shanghai）
> 审查对象：`shell/main.js` 退出链路 + `shell/selection-reader.js` / `shell/f3-reader.js` + `data/logs/quit.log`
> 基线：git `9cc8dcb` + 未提交工作区；Electron 45.2.3；Node `C:\Program Files\nodejs`
> **未修改任何源码、未 commit / push。** 实验只写 `%TEMP%`，跑完即删。

## 结论先行

「退出后残留壳」不是偶发，是**退出链路的固定行为**：

- `quit.log` 现存 **45 次退出**，全部走完 `before-quit` 最后一行；
- 其中 **36 次** `process.exit(0)` 之后进程仍存活，约 8.5–9s 后被外部 watchdog SIGKILL 强杀（32 次 `process.kill` + 4 次 taskkill）；
- **6 秒硬兜底 0 次触发**（结构性不可能触发）；
- 只有 4 次在 9s 内自己死掉，而且也是磨了约 8.5s。

根因：**Electron 主进程把 `process.exit` 映射成了 `app.exit`（native 优雅退出）**，代码里「用 Node 层直接退，不进 native」的注释是误解。项目 native 句柄一多，优雅退出就卡 8–9 秒；`app.exit` 卡住时 JS 主线程停摆，所以 6s 兜底跑不到，唯一生效的是外部 watchdog 的 SIGKILL。

## 实测证据

### 1. `process.exit` 的真实实现（Electron 45.2.3，最小 app 实测）

```
process.exit.toString() → e=>{e!==void 0&&(process.exitCode=e),Q.exit(process.exitCode||0)}
process.exit === app.exit → false（外层包装不同，内部调用的 Q.exit 即 app.exit）
process.reallyExit → function（存在）
```

### 2. quit.log 统计（334 行）

| 项 | 数 |
|---|---|
| 退出次数（`before-quit 开始`） | 45 |
| 走到最后一行（`走到末尾`） | 45（100%） |
| `process.exit(0)` 后仍活着、被强杀 | **36**（32 SIGKILL + 4 taskkill） |
| watchdog 探活发现壳已不在 | 4 |
| watchdog 上线前、无结果 | 5 |
| `6s 硬兜底触发` | **0** |
| 最后一行出现时间（相对退出开始） | 23ms–3.0s（多数 80–110ms） |
| 最后一行 → 被杀 | 8.52–8.98s |

### 3. 最近三次退出

- 22:15:43 — 末行后自己死（约 8.5s）
- 22:24:01 — 末行后 8.6s 被 SIGKILL；**新壳在旧壳被杀前 4.7s 已启动**（并发双壳窗口）
- 22:41:30 — 末行后自死，watchdog 9s 到点才发现「壳已不在」

### 4. 业务收尾本身是好的

每次 `before-quit` 的存盘、`stopF3Reader`、bye 握手、关 WS、kill 中枢、destroy 主窗都在 23ms–3.0s 内完成。**失败点唯一且固定：这行之后进程没消失。**

## 缺陷清单

### P0-1：`process.exit` / `app.exit` 不是强退，是优雅退出

- 位置：`shell/main.js:2944-2946`（正常路径）、`2895-2896`（6s 兜底内）、`main.js:58`（第二实例）
- 现象：调用后卡 8–9s 等 native 收尾；`app.exit(0)` 按顺序永远不可达（`process.exit` 不返回）。
- 影响：正常退出慢 9 秒；异常退出永久残留。

### P0-2：6 秒硬兜底结构性无效

- 位置：`shell/main.js:2888-2897`
- 原因：硬兜底设在 `before-quit` 开头，到期 = 退出开始 + 6s；而退出调用发生在 +0.023–3.0s，调用后 JS 事件循环停摆，定时器不执行。且 handler 内所有 await 上界加起来 4.5s（ack 3s + 等中枢 1.5s）< 6s，「调用前卡超 6s」这个唯一有意义的场景被自己排除了。回调里还是走 `process.exit` + `app.exit`，同一条已卡住的路。
- 证据：全文件「6s 硬兜底触发」0 条。

### P0-3：异常退出完全没有兜底

- 位置：`shell/main.js` 全文
- 现象：主进程没有 `uncaughtException`、`unhandledRejection`、`child-process-gone`；watchdog 只在 `before-quit`（`2880`）派发。
- 后果：崩溃、任务管理器结束、关机/注销都不会派发 watchdog，进程与 hub 子孙直接残留。Windows 关机/注销时 Electron 根本不发 `before-quit`（本机 `node_modules/electron/electron.d.ts:288-290`）。

### P1-1：退出时只关主窗

- 位置：`shell/main.js:2937` 只 `win?.destroy()`。
- 未关的窗口：信息卡/对话面板 `panelWins`（1168）、媒体窗 `mediaWin`（1440）、Live2D `live2dWin`（1035-1075）、快捷输入 `quickWin`（1266）、圈选 `lassoWin`（233）、划词工具条 `selToolWin`（471）、翻译浮层 `selTransWin`（365）、裁剪窗 `cropWin`（629）。
- 影响：卡住的 8.5–9s 里它们可能可见、没人关；隐藏窗继续占 renderer 进程。

### P1-2：globalShortcut 从不注销

- 位置：注册在 `main.js:526`（划词）、`2436`（Ctrl+Shift+Q）、`2453`（Ctrl+Alt+L）；全文件 0 次 `unregister*`。
- 影响：旧壳卡着的 9s 里热键仍归它；新壳 `register` 失败且返回值被忽略，热键失灵到旧壳被杀。

### P1-3：watchdog 注释与实现不一致，且不杀树

- 位置：`main.js:405` 注释「只杀壳的子树」，实际 `426-427` 只对壳 PID 调 `process.kill(pid,'SIGKILL')`，`taskkill` 也不带 `/T`（`432`）。
- 影响：hub 的孙进程（`vendor/gsvlite-venv` python、`vendor/windows-computer-use-pro` python、`tools/media.ps1 -Watch`）不归 watchdog 管，只能靠 hub 自己 `shutdown()`（`hub/index.js:2454-2493`）。`ack=false` 时 `hub.child.kill()`（`main.js:2926`）是 TerminateProcess，hub 的 shutdown 根本不跑，这些子孙有孤儿风险。

### P1-4：watchdog 自身边界

- `main.js:440-451`：没有 `wd.on('error')`；`spawn('node', ...)` 依赖 PATH；失败只打一行「已派发 wd=undefined」。
- `main.js:426-427`：只凭 PID、不校验身份。quit.log 里 PID 19668 几分钟内既当过壳又当过 watchdog，9s 窗口内 PID 被复用会误杀无关进程。

### P2-1：全程只凭 byе 链，没有第二条出口

- `main.js:2870` 无条件 `e.preventDefault()`，`quitting` 永不复位；若后续链路静默失败，应用永久无法退出，再点退出只走「二次进入，跳过」→ 再 preventDefault。
- `main.js:2903-2909`：`acksBye` 超时 3s；断线时 `acks.rejectAll`（2343）不 reject `acksBye`，bye 白等满 3s。

## 修复建议（按顺序）

### 1. 收尾改真强退（P0-1）

`shell/main.js:2944-2946`：

```js
quitLog('走到末尾，SIGKILL 自退');
try { process.kill(process.pid, 'SIGKILL'); } catch { /* 已退 */ }
try { process.reallyExit(0); } catch { /* 已退 */ }
```

`main.js:58` 第二实例分支同样处理。
`2895-2896` 的 6s 兜底也改成同样两行（或直接删掉——见第 2 条）。

依据：`process.kill` 自杀在 Windows 上是 `TerminateProcess`，实测 node 下立即终止、不执行后续代码。

### 2. 6s 兜底要么删、要么换机制（P0-2）

卡在 native 退出时 JS 定时器不跑，进程内定时器无论 6s 还是 600s 都没用。建议删掉这段注释与代码，把兜底职责收归外部 watchdog，延迟改成 **3s**。

### 3. watchdog 3s + error 监听（P0-2、P1-4）

- `main.js:438`：`setTimeout(..., 9000)` → `3000`。
- `main.js:440-451`：加 `wd.on('error', ...)`，并记录 `wd.pid` 是否为 undefined。
- 若要杀树，用 `taskkill /PID <pid> /T /F`（不要 `/T` 自杀的旧坑已不存在，因为这里是外部进程）。

### 4. 退出时全窗口 + 热键清干净（P1-1、P1-2）

`before-quit` 里 `win.destroy()` 之前：

```js
for (const w of [win, ...Object.values(panelWins || {}), mediaWin, live2dWin, quickWin,
                 lassoWin, selToolWin, selTransWin, cropWin]) {
  try { if (w && !w.isDestroyed()) w.destroy(); } catch {}
}
try { globalShortcut.unregisterAll(); } catch {}
```

### 5. 异常路径补 watchdog（P0-3）

`app.whenReady()` 之后尽早注册：

```js
process.on('uncaughtException', (err) => { try { armExternalQuitWatchdog(); } catch {} ; process.exit(1); });
process.on('unhandledRejection', (err) => { try { armExternalQuitWatchdog(); } catch {} ; process.exit(1); });
```

注意 `before-quit` 里的 `e.preventDefault()` 不拦这两条。

### 6. 注释纠正

把「用 Node 层直接退，不进 native」这一类注释全改成事实：**Electron 主进程的 `process.exit` = `app.exit`，是优雅退出**，并写明 `process.kill(process.pid,'SIGKILL')` 才是强退。

## 验证方法

1. 启动后直接退出，看 `data/logs/quit.log`：
   - 必须出现「SIGKILL 自退」，且之后不再有该 pid 的进程；
   - 不再出现「壳仍活着」。
2. 退出后立刻 `Get-Process electron`，应只剩 0 个（或只剩刚启动的新壳）。
3. 开 3–4 个面板（信息卡、媒体、Live2D、快捷输入）再退出，确认无可见窗残留。
4. 退出后立刻按 Ctrl+Shift+Q / Ctrl+Alt+L，确认新壳热键可用。
5. 模拟异常：主进程进程内 throw 一个未捕获异常，确认 watchdog 被派发。
6. 全量回归：`node tools/regress.mjs`（根目录跑）。

## 附：证据索引

- `data/logs/quit.log` 334 行（2026-11-27 11:48 起）
- 关键行：L29（唯一一次 `taskkill /T /F`）、L36-38、L63-64、L100-104、L215-219（ack=false 3s）、L319（自死）、L325-327（22:24 强杀）、L328-334（22:41 自死）
- 代码：`shell/main.js:395-452`（quitLog/watchdog）、`2868-2947`（before-quit）、`2796`（window-all-closed）
- 实验：Electron 45.2.3 最小 app 实测 `process.exit.toString()`；node `process.kill(self,'SIGKILL')` 立即终止

---

## WorkBuddy 修复回执（2026-11-28 23:25）

逐条复核后确认报告属实（quit.log 复核为 46 次退出、37 次 watchdog 探到壳仍活着、6s 兜底 0 次；Electron 45.2.3 实测 `process.exit.toString()` = `Q.exit(...)`，与 `app.exit` 同源；`process.kill(self,'SIGKILL')` 后下一行不执行）。已按建议顺序修完：

1. **P0-1 真强退**：新增 `forceQuitNow(tag)`，统一 `process.kill(process.pid,'SIGKILL')` + `process.reallyExit(0)`；`before-quit` 末尾、第二实例、异常路径全部改走它。代码里已无 `process.exit` / `app.exit` 调用（注释保留历史说明）。
2. **P0-2 进程内硬兜底**：删掉 6s `hardExit` 定时器及全部相关注释；外部 watchdog 由 9s 改为 **3s**，新增 `wd.on('error')`、`wd.pid ?? 'undefined'` 记录。
3. **P0-3 异常路径**：注册 `uncaughtException` / `unhandledRejection` / `session-end`（Windows 关机注销不发 before-quit），统一 `fatalExit()`：同步落盘 → 派 watchdog（带 `watchdogArmed` 去重）→ 真强退。
4. **P1-1 全窗口**：`destroyAllShellWindows()` 在握手前销毁 win / panelWins / mediaWin / live2dWin / quickWin / captionsWin / lassoWin / selToolWin / selTransWin / cropWin。
5. **P1-2 热键**：同函数内 `globalShortcut.unregisterAll()`。
6. **P1-3 杀树**：watchdog 仍不带 `/T`（它是壳的子进程会自杀），给出原因；新增 `killOwnedHubTree()`，只对壳自己 spawn 的中枢用 `taskkill /PID <pid> /T /F` 回收 python 孙进程。
7. **P1-4 watchdog 边界**：到期用 `tasklist /FI "PID eq <pid>"` 校验镜像名与 `process.execPath` 一致才杀，防 PID 复用误杀；spawn error 已监听。
8. **P2-1 断线**：`acksBye.rejectAll('连接断开')`，bye 不再白等 3s。
9. 新增 `DESK_QUIT_LOG` 环境变量，隔离探针不污染用户 quit.log。

**验证**：隔离实例（独立 userData / HUB_PORT / 日志）实测退出，quit.log 出现「走到末尾，SIGKILL 自退」，全程 137ms，3s watchdog 到期前壳已不在、无「壳仍活着」；进程与中枢端口无残留（仅 TIME_WAIT）。新增 `test/quit-chain.test.mjs` **7/7**（真强退/无 6s 定时器/异常兜底/全窗口热键/watchdog 边界/中枢树/日志隔离）。`test/shell-state-ownership.test.mjs` 中锁着旧「6s 硬兜底」的断言已更新为新机制（3s watchdog + SIGKILL），7/7。**全量回归 171/171**（241.5s）。未提交。
