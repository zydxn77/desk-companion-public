# QQ 桥 · 今晚故障复盘（2026-11-12 01:0x）

## 结论

NapCat 的注入链路里，**QQ 本体一直没能正常把 `QQNT.dll` 映射进来**：

```
debug.log: PreReadFile: Failed to initialize memory mapped file:
  I:\dafeiyu\NapCat\NapCat.52230.Shell\QQNT.dll
```

表现是 QQ 启动后立刻退出，或 6099 起了但 OneBot 客户端连不上 6199。

## 试过的组合

| # | 组合 | 结果 |
|---|---|---|
| 1 | NapCat3（要求 QQ 9.9.22）+ 桌面 QQ 9.9.20 | 钩子进去但后端不起（版本不符） |
| 2 | NapCat Shell 自带 QQ 9.9.33（原文件） | `error code v2:-8` / QQ 退出 |
| 3 | 换成桌面 QQ 的干净 9.9.33 文件 | 注入成功，QQ 退出；`QQNT.dll` 映射失败 |
| 4 | launcher-user（挂桌面 QQ） | boot 参数被当 quickLogin，QQ 退出 |
| 5 | 补 `config`（onebot → 6199）后重启 | 6099 起过（旧实例空配置），新实例 QQ 退出 |
| 6 | 换匹配的 boot main + launcher | QQ 窗口终于正常打开、可登录，但 6099 仍不起，`QQNT.dll` 映射失败 |

## 已排除

- 不是我们适配器的问题（`hub/adapters/qq` 测试 6/6）；
- 不是 token（两边 `giox…` 24 位一致）；
- 不是配置路径（`config/onebot11_*` 已就位，指向 `ws://127.0.0.1:6199/ws`）；
- 不是权限（管理员运行同样退出）。

## 指向

`QQNT.dll` 映射失败 + 多份 QQ 安装（`E:\qq`、shell 内两份、`versions.old`）互相抢占文件，
很像**文件被占用或拷贝不完整**。

## 明天建议（按成功概率）

1. **清干净**：退出所有 QQ/NapCat 进程 → 删 `NapCat.52230.Shell\versions` 与 `versions.old-*`
   → 用安装器重建一次 → 只保留一份 QQ，再跑一次 boot；
2. 或者**只留桌面 QQ 9.9.22 + NapCat3**（今晚 22:36 那次成功就是这套）；
3. SnowLuma 作为备选（等下载源可用）。

## 今晚没白熬的部分

- QQ 适配器、主动消息发 QQ（AstrBot OpenAPI）、图片消息、白名单/限流/去重都写好了（测试 6/6）；
- 其余五项 Gate 的证据与修复都在 `docs/` 里；
- 只差"让 NapCat 正常注入 QQ"这一件外部依赖。
---

## 2026-11-12 01:3x 已解决

**换用 `N:\下载\NapCat.Shell.Windows.Node`（NapCat Shell Node 版，QQ 9.9.31 内核）后成功：**

1. `napcat.bat` 启动 → 6099 起来、控制台给二维码；
2. 扫码登录 12345678902；
3. `napcat\config\onebot11_12345678902.json` 指向 `ws://127.0.0.1:6199/ws`（token 与 AstrBot 平台一致）；
4. AstrBot 日志 `01:31:09 aiocqhttp(OneBot v11) 适配器已连接`；
5. QQ 私聊往返成功：`chat.jsonl` 有 `channel:"qq"`，回复「在。 别叫姐，说问题。」

**启动方式固化**：`I:\dafeiyu\start-all.cmd`（NapCat Node → AstrBot → 桌面壳，一条命令）。

**遗留**：6099 的 WebUI 仍绑 `::`（配置文件已改成 `127.0.0.1`，**下次重启 NapCat 生效**）。