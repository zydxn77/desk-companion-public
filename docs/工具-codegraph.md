# CodeGraph（当工具用，2026-11-21）

不是常驻 MCP，只是命令行研究工具：想看某条调用链时手动跑一次。

## 现状

```
包     @colbymchenry/codegraph  1.6.4（全局 npm，%APPDATA%\npm\codegraph.cmd）
索引   I:\desk-companion\.codegraph   274 文件 / 4,738 节点 / 14,115 边，5.4 秒建好
体积   约 15 MB，--local-only，没进 git
遥测   已关
```

## 怎么用

```powershell
$env:Path += ";$env:APPDATA\npm"      # 这个 shell 里 codegraph 才在 PATH
cd I:\desk-companion                   # 必须在仓库根：它按 cwd 找 .codegraph

codegraph explore "execTool validateArgs registry.runTool 的调用链"
codegraph callers renderMemos
codegraph callees createHub
codegraph impact write.js --depth 2
codegraph files --format tree
codegraph cycles                       # 有环时退出码 1
codegraph affected src/a.js            # 改了哪些文件会影响测试
codegraph sync I:\desk-companion       # 改完代码增量同步
```

## 什么时候值

- **同一进程内的调用链**：实测「execTool → validateArgs → registry.runTool」一次就捞全
  `actions.js` / `contract.js` / `executor.js` / `registry.js`，平时要 3–5 次 grep。
- 找「谁调用 / 被谁调用 / 改动影响面」。

## 什么时候不值

- **跨进程看不见**：hub ↔ 壳 ↔ 渲染层是三条进程，消息不是调用边。
  「媒体面板数据从 hub 到渲染层」这类问题，它只能给一半，还得自己 grep。
- 每次返回 18–24 KB 的**原文**，会留在上下文里（它自己 README 也承认残留比 grep 多约 80%）。
  短问题别用，直接读文件更省。

## 维护

- 升级：`codegraph upgrade`；升级后旧索引要 `codegraph index I:\desk-companion` 重建
- 卸载：`codegraph uninstall`（会同时清 agent 配置与 CLI）
## 提交后自动同步（2026-11-21）

本机装了钩子：每次 `git commit` 之后，后台跑一次 `codegraph sync`，约 2 秒。

```
.git/hooks/post-commit            → 不在仓库里，换机器要重装
  └ tools/codegraph-sync.ps1      → 调 codegraph sync --quiet
      └ data/logs/codegraph-sync.log   每次开始/结束各一行，带退出码
```

- 后台执行，**不挡提交**；失败只记日志。
- `.ps1` 必须带 UTF-8 BOM（PowerShell 5.1 按 ANSI 读无 BOM 的中文会直接语法错）。
- 换机器或重装 git 后，把钩子内容抄回 `.git/hooks/post-commit` 并 `chmod +x`。
- 手动同步：`node_modules`… 不用，直接 `powershell -File tools/codegraph-sync.ps1`。