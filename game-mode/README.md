# 灵溪游戏模式（自包含逻辑模块）

已换入灵溪项目内，管灵溪自己的组件：中枢 8790、语音 9882、QQ 桥 8792、大脑、记忆、开机自启。
纯 Node 逻辑模块 + CLI，无网页界面，零新增依赖，**不再依赖大肥鱼工作台**。

## 用法

```bash
cd I:/desk-companion/game-mode
node cli.mjs status          # 看各组件状态（JSON 加 --json）
node cli.mjs game-on         # 打游戏模式：卸语音显存 + 装开机恢复钩子（危险动作）
node cli.mjs game-off        # 打完了：装回语音 + 删钩子
node cli.mjs game-off --boot # 开机恢复钩子用：等中枢起来再装语音
node cli.mjs voice-stop      # 同 game-on
node cli.mjs voice-start     # 同 game-off
node cli.mjs autostart-fix   # 补开机自启
node cli.mjs diag            # 诊断信息
node cli.mjs help            # 帮助
```

指向别的灵溪目录：`DESK_HOME=路径 node cli.mjs ...`（默认从本模块位置推导项目根）。
中枢数据目录被 `HUB_DATA_DIR` 改过时要带上同名环境变量，否则会读不到 token 和游戏态。

被项目内代码调用：

```js
import { collectStatus, runAction, gameState } from '../game-mode/index.mjs';
const status = await collectStatus();
const r = await runAction('game-on');
```

## 关键机制（2026-11-26 复核后重写，别退回老做法）

1. **游戏态落盘**：`hub/game-state.js` 把状态写到 `data/game-mode.json`，中枢重启后仍然有效。
2. **总闸在 `ensure()`**：`hub/tts-gsvi.js` 的 `ensure()` 一进来就查游戏态，`on=true` 时直接返回 false。
   启动预热、热切换、`tts.loadModel` 全都经过这里——这是显存不被偷偷吃回去的关键。
3. **控制走 8763 `/game`**：本模块用中枢 token 发 `POST /game {action:'on'|'off'|'status'}`，
   中枢自己收/拉语音进程。不开新端口，不连 WS（中枢是单壳，外部连不上）。
4. **绝不重启中枢**：老方案外部 `taskkill` 中枢会被壳记成崩溃（10 分钟 5 次熔断），
   而且新中枢启动预热又会把 9882 拉回来，显存白腾。现在中枢 PID 全程不变。
5. **快速切换的竞态已修**：`tts-gsvi.js` 用 `startGen` 作废"拉起一半"的 `ensure()`，
   否则残留的 `starting` promise 会把下一次装回挡到 300 秒超时。
6. **UI 按钮和 CLI 同一套状态**：花瓣上的「打游戏模式 / 打完了」走 `tts.unloadModel` / `tts.loadModel`，
   它们同样会写游戏态，所以两条入口不会打架。

## 实测结果（2026-11-26）

- `game-on` 后 9882 关闭；等过 25 秒预热窗口仍未被拉回，中枢 PID 不变。
- 游戏态下重启中枢：预热被挡住，`/api` 显示"已卸下"，显存继续空着。
- 连续 3 轮 `game-on → game-off` 快速切换全部成功，中枢 PID 稳定、未触发熔断。
- `game-off --boot` 在中枢已运行时正常装回；开机场景靠启动文件夹里的恢复钩子兜底。

## 文件

- `index.mjs`：对外 API（`collectStatus` / `runAction` / `ACTIONS`）+ 动作分发。
- `cli.mjs`：命令行入口。
- `lib/probe.mjs`：只读状态探测（端口 + 文件）。
- `lib/hubctl.mjs`：通过中枢 `/game` 端点卸/装语音，等待就绪。
- `lib/hook.mjs`：开机恢复钩子、开机自启（带归属标记，不覆盖用户同名文件）。
- `lib/paths.mjs`：路径/端口常量、原子写、日志。

中枢侧配套文件：`hub/game-state.js`、`hub/tts-gsvi.js`（ensure 总闸）、`hub/notify.js`（`/game` 端点）、
`hub/adapters/tts/index.js`（UI 动作接同一套状态）。

> 项目外的 `I:/desk-companion-game-mode/` 是开发验证副本，正式入口以本目录为准。
