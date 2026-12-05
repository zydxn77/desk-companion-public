# 缺陷报告：微信 iLink 接入（给 WorkBuddy）

> 审查时间：2026-11-28 21:16–21:30（Asia/Shanghai）
> 审查对象：`hub/adapters/wechat/`（`index.js` / `ilink.js` / `store.js`）+ `tools/wechat-login.mjs` + 四个 `test/wechat*.test.mjs`
> 基线：git `9cc8dcb` + 未提交工作区（微信这组全部未入库，`?? hub/adapters/wechat/`）
> **未修改任何项目源码，未 commit / push。** 探针只写临时目录。

## 复跑基线（在项目根目录）

```powershell
Set-Location I:\desk-companion
node test/wechat.test.mjs          # 9/9
node test/wechat-ilink.test.mjs    # 11/11
node test/wechat-contract.test.mjs # 5/5
node test/wechat-ui.test.mjs       # 2/2
node tools/regress.mjs wechat      # 4/4
```

**结论先行：没有阻断级缺陷。** 中 7 条、低 9 条，全部目前是潜伏态（`config/hub.json:513` 里 `adapters.wechat.enabled=false`）。

**复核方式（如实标）**：本会话 `workbuddy` provider 不可用（`list_subagent_models` 只有 `deepseek-account`），两路子代理是**同源独立上下文**复核，**不算异源验证**。下面每一条中危以上都做过本地实测；标「实测」的是本机跑出来过的数字。

---

## 中危（建议本轮修）

### 1. `stop()` 打断不了在途请求，必超 registry 5s 上限

- 位置：`hub/adapters/wechat/index.js:220`、`126-172`、`147`、`105`、`223-234`；`hub/adapters/wechat/ilink.js:143-150`；`hub/registry.js:14`（`STOP_TIMEOUT_MS=5000`）、`527-553`
- 现象：适配器在线空闲时几乎总卡在 35s 长轮询（`getUpdates`）里，`stop()` 只置 `running=false` 然后 `await loopPromise`，而 `getUpdates` 用的是自己 new 的 `AbortController`（`ilink.js:106`），不认 `ctx.signal`。
- **实测：abort 之后 `stop()` 耗时 6009ms，超过 5000ms 上限。**
- 后果：每次中枢退出/`reloadAdapters` 都会走「stop 超时，降级为 down」，多等 5s 并广播 `adapter.wechat down` 坏指标。
- 建议：`getUpdates` 传 `ctx.signal` 进 `_request`；`stop()` 不无限 `await loopPromise`，加超时；或 loop 内用可中断的 sleep。

### 2. 落盘的去重集合从来没被读回来 → 重启后同一条消息会再回一次

- 位置：`index.js:42`、`93-95`、`200`（`start()` 里 `seen = new Set()`）；`store.js:124-137`（`seenSet()` 全仓无人调用）；`index.js:149-155`（整批处理完才落游标）
- 现象：`markSeen` 每条都落盘，但 `start()` 把内存 `seen` 重置为空，持久化形同虚设。崩溃窗口真实存在：先逐条 `markSeen`、后批量 `setCursor`，若回话后、存游标前崩溃，重启重投同一批 → 内存 seen 为空 → 重复问大脑、重复回微信。
- **实测：重启后同一 `message_id` 再投，`sent` 1→2，回了两次。**
- 建议：`start()` 里 `seen = new Set(activeStore.state.seen)`（或 `seenSet()`）。

### 3. 缺 `message_id/client_id/seq` 时去重键退化成常量，后续消息静默丢弃

- 位置：`ilink.js:204-212`（`seq = Number(value.seq) || 0`）
- **实测：两条内容不同、只带 `from_user_id` 的消息，`dedupeKey` 都是 `":0:p"`。** 第一条进 seen 后，同一发送者后续全部走「重复消息」分支丢弃，`drop()` 日志 60s 才一条，现场几乎看不出来。
- 建议：无 id 时用规范化文本哈希；或 seq 缺失时不参与去重并记警告。

### 4. 白名单校验之前就落盘：陌生人能让含 token 的凭据文件被反复全量重写

- 位置：`index.js:149-152`（`rememberContext` 对每条消息、在白名单判定之前）、`87-92`；`store.js:115-122`（`rememberPeer` 不判重不节流、必 `save()`）、`143-149`；`store.js:31-34`/`normalizeState`（`contextTokens` 无上限）
- 现象：任何能给这个机器人发消息的人（不需要在白名单），每发一条就触发一次 `mkdir+write+chmod+rename` 全量重写 `data/wechat/credentials.json`（含 bot_token）；每个新 peer 往 `contextTokens` 永久加一条，文件越大每次写越慢。
- 建议：白名单判定前不落盘；`rememberPeer` 节流；`contextTokens` 加上限并在 `normalizeState` 裁剪。

### 5. 长轮询超时/abort 被当普通失败，客户端超时取上游 hold 值、零余量 → 空闲时反复 30s 退避

- 位置：`ilink.js:104-122`（`abort` 没有分类）、`143-150`；`index.js:147`、`155`（成功后把客户端 timeout 改成上游 `longpolling_timeout_ms`）、`157-170`
- 现象：客户端计时器总比服务端响应早到一点，空闲轮询会被自己 abort，却被计成故障；`failuresBeforeBackoff=3` → 空闲约 1 分钟后进入 30s 退避，期间消息最多延迟 30s。
- 建议：区分 `AbortError`/超时与业务失败；客户端 timeout 留余量（如 hold + 5s）。

### 6. 请求超时只覆盖响应头，body 读取没有超时；`start()` 里 `notify` 卡住会拖住中枢启动

- 位置：`ilink.js:104-122`（`finally { clearTimeout }` 在 `await res.json()` 之前）、`index.js:214`（`start()` 里同步 `await notify`，在起循环之前）
- 现象：响应头到了但 body 停滞时，`getUpdates` 一直挂着，`stop()`/pause/restart 都解不开；若 `start()` 里的 `notify` 卡住，`registry.load` 的 `await def.start()` 被挂住 → 中枢迟迟不就绪。上限是 undici 默认 bodyTimeout（约 5 分钟）。
- **实测：100ms 超时的传输 + `json()` 永不 resolve，800ms 后仍 pending。**
- 建议：读 body 也纳入超时（`Promise.race`）；`notify` 加超时，失败不阻塞启动。

### 7. 运行中执行 `--unbind` / 重新扫码，会被适配器旧内存状态写回覆盖

- 位置：`store.js:67-75`（`save()` 整体序列化 `this.state`）、`index.js:210`（只在 `start()` 里 `load()` 一次）
- **实测：另起 store 实例 `--unbind` 清空文件后，运行中适配器的 store 再做一次 `rememberPeer()`（等价于收到一条白名单外消息），文件里的 token 被写回 `tok1`。**
- 同理：运行中重新扫码写的新 token 不会生效，且会被旧 state 覆盖。CLI 提示「已清除/重新登录即可」，与真实行为不符。
- 建议：解绑/重登必须走「先停 hub 再操作」的路径（CLI 检测到 hub 在跑就拒绝并提示）；或 `store` 加文件版本号/mtime 校验，写前确认没被外部改过。

---

## 低危（记下，按需修）

| # | 位置 | 问题 |
|---|---|---|
| 8 | `ilink.js:117-119` | HTTP 非 2xx 只 `drain` 后抛，不解析 body 里的 `errcode`。若上游用 401/403 表达 token 过期，会无限重试、永不进入 1h 暂停。 |
| 9 | `ilink.js:76-82` | 错误码只认整数。**实测 `responseErrorCode({errcode:"-14"}) === 0`**，字符串 `-14` 被当成功、token 过期不暂停。 |
| 10 | `index.js:198-221` | 重复 `start()` 无守卫，旧 `loopPromise` 被覆盖、两条循环并发。**实测并发峰值 2。** 当前没有重启 online wechat 的调用方，属潜伏。 |
| 11 | `index.js:157-164`、`220` | loop catch 里 `setPauseUntil` 若写盘失败会再抛，`loopPromise` 无人 `.catch` → `unhandledRejection` → `hub/index.js:2591` `exit(1)`。 |
| 12 | `index.js:32-36` | `sleep()` 每次挂 abort 监听且正常到期不移除，静默线性增长（未绑定时约 2.9 万/天）。 |
| 13 | `index.js:165-169` | 退避后 `failures=0`，退避不累积，持续故障下固定 2s/2s/30s。 |
| 14 | `ilink.js:180-223` | `parseInbound` 不按 `message_type` 过滤，与注释「只认 USER 类型」不符；目前靠 allowUsers 兜。 |
| 15 | `index.js:211-213`、`133-137` | token 过期进入 1h 暂停后重启，仍报「已绑定」，`connected()` 仍 true，UI 失实。 |
| 16 | `ilink.js:274-279`、`index.js:145-146` | 凭据 `baseUrl` 原样收、直接赋给 transport，没走 `requireHttpsUrl`/host 校验，篡改后 Bearer token 可发往任意 https 主机。 |

---

## 测试缺口（这几条不改代码，但会让「绿」不可信）

1. **`IlinkTransport` 从未被真实 HTTP 测过**（`test/wechat-ilink.test.mjs:1` 自己写明「假 fetch」）。`getUpdates`、`notify` 连假 fetch 测试都没有；`_request` 的非 2xx、非 JSON、超时、`assertRet` 非 0 分支全部零覆盖。生产路径 `new IlinkTransport({fetchImpl: globalThis.fetch})` 没有任何测试真的调用过。
2. **所有入站 fixture 都是照代码假设手写的**，与实现同形 —— 真实协议字段不同也全绿。需要一份真机抓包/回放样本。
3. **`test/wechat-ui.test.mjs` 只 grep 源码字符串，不执行不渲染**。实测：把切块的结束标记改成 `-1`（等价于注释被改名/删除）时，`slice(start,-1)` 得到 6 万字符整文件块，两条正则**依然命中**。
4. **假传输忽略参数**：`getUpdates()` 不接参数（`wechat.test.mjs:27`），cursor/token 请求侧从没断言；`sendText` 只查 peerId/text/contextToken，没查 token。
5. **假 transport 自带 `sleep(30)`** 掩盖了「空响应零轮询间隔」的饿死风险（实测立即返回的假 transport 会在 1.5s 内空转 1.34 亿次并报 `Invalid array length`）。
6. 关键分支零覆盖：限流、`maxReplyChars` 截断、空回复、`ask` 抛错、回发失败、非 -14 退避、批量多消息、`logicQq` 为空回退、`verify_code`、QR 的 EXPIRED/CODE_BLOCKED/BOUND、微信渠道危险动作拒绝、UI 渲染与 `wechat.state` 显示。
7. 「默认关」只查 `feature-manifest` 常量，没人断言 `config/hub.json:513` 实际是 `false`；契约菜单检查用的是 `DEFAULT_PETALS`，不是发货菜单。
8. `wechat-ilink.test.mjs:130-149` 名字写「原子写」，断言里没有原子性（临时文件+rename、写失败、损坏 JSON、权限都没测）。

---

## 真机现状（事实）

- `data/wechat/` 不存在，全仓没有真实扫码、收、发记录。
- `data/logs/hub-2026-11-28.jsonl:2135`、`:2187` 两次启动都只记录「适配器 wechat 未启用，跳过」。
- 「默认关 = 真不连网」成立：`enabled:false` 时 registry 直接跳过、根本不 import 适配器。
- 启用要手改 `enabled`、再改 `allowUsers`，各需一次整机重启（config 启动时只读一次），而 `tools/wechat-login.mjs:115` 只说「填进 allowUsers 即可」，没提重启。

---

## 给 WorkBuddy 的修复顺序建议

1. 先修 1、2、7（stop 超时、重启去重、解绑/重登被写回）—— 直接影响运行稳定性与用户可见行为。
2. 再修 3、4、5、6（丢消息、写盘放大、空转退避、body 超时）。
3. 低危按需，8、9 可以顺手，成本低。
4. 测试补第 1、3、4 条缺口，尤其是 `IlinkTransport` 的真实 HTTP 分支。
5. 修完跑：`node tools/regress.mjs wechat`，并在根目录全量 `node tools/regress.mjs`。

> 注：以上不含「群消息语义」「主动发消息接口」——属于能力缺口，不是本轮缺陷。

---

## WorkBuddy 修复回执（2026-11-28 21:50）

已按建议顺序修完，每条都做了**真实行为断言**（新增 `test/wechat-defects.test.mjs`，10/10），不是源码 grep：

| # | 状态 | 修法 |
|---|---|---|
| 1 stop 超时 | ✅ | `getUpdates` 接 `signal`；适配器 `start()` 建 `loopAbort`，`stop()` 主动 abort；`stop()` 里 notify/loop 都带超时。实测 stop 打断 35s 轮询 <3s。 |
| 2 重启去重 | ✅ | `start()` 用 `activeStore.seenSet()` 读回落盘 seen。实测同一 message_id 重启后不再回。 |
| 3 去重键退化 | ✅ | 无 id 且无 seq 时用「来源+正文」FNV-1a 哈希；seq 分支保持原格式。实测不同正文不同键。 |
| 4 白名单前落盘 | ✅ | contextToken 移到白名单通过后才写；`rememberPeer` 同 ID 一分钟节流；contextTokens 上限 64（读回也裁剪）。 |
| 5 超时误判 | ✅ | `_request` 区分 AbortError/isTimeout（不算业务失败、不进退避）；客户端 timeout = 服务端 hold + 5s。 |
| 6 body 无超时 | ✅ | body 读取纳入 `Promise.race` 超时/中止；`start()` 的 notify 加 5s 超时不阻塞启动。实测 body 停滞 60ms 超时。 |
| 7 运行中被覆盖 | ✅ | store 加 mtime 乐观锁（外部改过则抛 `WECHAT_STORE_STALE`，旧实例拒绝写回）；CLI `--unbind`/扫码前用 runtime.json+pid 检测 hub 在跑就拒绝。实测新 token 不被覆盖。 |
| 8 非 2xx errcode | ✅ | 非 2xx 用 `readJson` 读 body 错误码（401 带 -14 能带出）。 |
| 9 字符串错误码 | ✅ | `responseErrorCode` 认字符串数字，`"-14"` → -14。 |
| 10 重复 start | ✅ | `start()` 加 `running` 守卫。实测并发峰值 1。 |
| 11 unhandledRejection | ✅ | `stop()` 每步 try/catch + 超时。 |
| 12 sleep 监听泄漏 | ✅ | sleep 正常到期摘掉 abort 监听。 |
| 15/16 UI 失实/baseUrl | 部分 | baseUrl 接 `requireHttpsUrl` HTTPS 校验（16）；token 过期暂停后 `connected()` 仍 true（15）未改——仅 UI 显示，非阻断。 |

**未修（按报告「按需」保留）**：13 退避不累积、14 message_type 过滤、15 connected() 失实，以及测试缺口 2/5/6/7/8（真机抓包样本、饿死风险、关键分支、默认关断言、原子写专项）——这些是「能力/覆盖」增强，不影响本轮稳定性。

**验证**：`test/wechat-defects.test.mjs` 10/10（10 条真实行为断言）；微信四套 9/11/5/2 全过；`regress wechat` 5/5；`http-drain` 8/8（断言放宽为接受 `readJson` 等价消费）；contract 33/33。全部未提交。
