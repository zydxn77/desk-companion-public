# 灵溪分发安装器 · 最小版 v0.1（2026-12-02）

发给别人时装灵溪用的。把整个 `installer/` 文件夹放进对方的技能目录：
- WorkBuddy：`%USERPROFILE%\.workbuddy\skills\lingxi-install\`
- DeepSeek Harness：`%USERPROFILE%\.agents\skills\lingxi-install\`

对方说「帮我装灵溪」，agent 读 `SKILL.md` 就会按流程走。

## 这版做了什么

只做**解压适配**这一环，不做 AstrBot/NapCat/QQ 的完整安装（那些沿用 `dafeiyu-install`）：

| 脚本 | 作用 |
|---|---|
| `scripts/relocate.mjs` | 把写死的 `I:\desk-companion` 换成对方实际装的目录 |
| `scripts/secrets.ps1` | 建 8 个空密钥模板，**不覆盖已有文件** |
| `scripts/fill-persona.mjs` | 把装机时问到的称呼填进人设，走 propose→promote |
| `scripts/fill-config.mjs` | 把小号 QQ / 群号填进 hub.json |
| `scripts/verify.mjs` | 静态验收：路径、密钥、占位符、泄漏扫描 |

模板：
- `pack/persona/persona.template.md` —— 7 处 `{{称呼}}` 占位符
- `pack/config/hub.template.json` —— 4 处 `{{QQ号}}` + 2 处 `{{群号}}` 占位符

## 顺序（关键）

```
填配置 → 填人设 → 密钥 → 路径重写 → 验收
```

路径重写**必须最后跑**：`fill-config` 会用模板覆盖 `config/hub.json`，模板里带旧路径。先重写再填，旧路径就回来了。端到端自测抓过这个坑，SKILL.md 里也标红了。

## 自测

```bash
node installer/scripts/_test-relocate.mjs   # 路径重写的四种写法 + 幂等
node installer/scripts/e2e-test.mjs         # 全流程（临时目录，不碰真实人格）
```

`secrets.ps1` 单独用 PowerShell 测（它带 UTF-8 BOM，Windows PowerShell 5.1 必须）。

## 两个坑

1. **ps1 必须带 UTF-8 BOM**：Windows PowerShell 5.1 默认按 GBK 读无 BOM 的 ps1，中文会变成乱码还会引发语法错误。改完 `secrets.ps1` 记得保持 BOM。
2. **人设填充依赖 `LINGXI_AGENTS_FILE`**：测试时用这个环境变量把宿主文件重定向到临时文件，绝不碰真实的 `~/.dsh/AGENTS.md`。

## 边界

- 本体压缩包**不含** `private/` 密钥值、`data/brain/` 记忆账本、`data/backups/`——隐私不发。
- `vendor/`（TTS/ASR 运行时）不是 npm 能重建的，缺了就整个包重发。
- `tools/game-scripts/`（两个游戏辅助 pyw + 配置模板）随本体发，路径运行时按本体目录算，`relocate.mjs` 不用管；对方要装 Python 3 才能用（仅标准库），配置已清空成模板，第一次用自己设。
- 第 7–8 步依赖 `dafeiyu-install` 的脚本，以它自己的 SKILL.md 为准。
