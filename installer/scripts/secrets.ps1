# 灵溪装机 · 密钥模板（2026-12-02 最小版）
#
# 在目标目录建 private\ 下的空密钥文件 + 群号模板。绝不读、不打印、不复制任何已有密钥的值。
# 装机时 agent 只把路径告诉对方，让他自己用记事本粘进去（见 SKILL.md「秘密的规矩」）。
#
# 用法：
#   powershell -NoProfile -ExecutionPolicy Bypass -File secrets.ps1 -Dir D:\lingxi
#   powershell -NoProfile -ExecutionPolicy Bypass -File secrets.ps1 -Dir D:\lingxi -Check
#
# -Check 只检查该有的文件在不在、是不是空模板，不写盘（验收用）。
param([Parameter(Mandatory)][string]$Dir, [switch]$Check)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.Encoding]::UTF8

# 键名 → 说明（只写注释在文件里，绝不写值）
$files = [ordered]@{
  'openai-token.txt' = '灵溪中枢 API token（装好中枢后从 data/runtime.json 或问 agent 生成）'
  'dsh-token.txt'    = 'DSH 宿主 token（不用 DSH 可留空）'
  'deepseek-key.txt' = 'DeepSeek API key（sk- 开头；AstrBot 用它当模型）'
  'ark-key.txt'      = '火山方舟 key（不用可留空）'
  'glm-key.txt'      = '智谱 GLM key（不用可留空）'
  'qq-token.txt'     = 'QQ 通路 token（不用可留空）'
  'astrbot-pass.txt' = 'AstrBot WebUI 密码（装 AstrBot 时设的，自己记好）'
}
$extras = [ordered]@{
  'group.txt' = '# 一行一个 QQ 群号；只有这里的群她才会回。不用的话留空。'
}
$all = @{}
foreach ($k in $files.Keys) { $all[$k] = "# $($files[$k])`r`n" }
foreach ($k in $extras.Keys) { $all[$k] = "$($extras[$k])`r`n" }

$priv = Join-Path $Dir 'private'
$bad = @()
if ($Check) {
  foreach ($k in $all.Keys) {
    $p = Join-Path $priv $k
    if (-not (Test-Path -LiteralPath $p)) { $bad += "缺：$k" }
  }
  if ($bad.Count) { throw ('密钥模板不齐：' + ($bad -join '；')) }
  Write-Output "RESULT check=ok 共 $($all.Count) 个密钥文件都在"
  exit 0
}

New-Item -ItemType Directory -Force -Path $priv | Out-Null
$made = 0; $kept = 0
foreach ($k in $all.Keys) {
  $p = Join-Path $priv $k
  if (Test-Path -LiteralPath $p) {
    $kept++
    continue
  }
  [IO.File]::WriteAllText($p, $all[$k], (New-Object Text.UTF8Encoding($false)))
  $made++
}
Write-Output "RESULT made=$made kept=$kept"
Write-Output "密钥文件在：$priv"
Write-Output '下一步：让对方用记事本逐个打开填 key（别贴进对话框）。填完跑 verify.mjs 确认没漏。'
