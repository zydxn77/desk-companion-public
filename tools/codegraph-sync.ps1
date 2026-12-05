# 提交后同步 CodeGraph 索引（2026-11-21）
# 由 .git/hooks/post-commit 调起；单独跑也安全。
# 失败只记日志，不抛错、不挡提交。
$ErrorActionPreference = 'Continue'
$root = Split-Path -Parent $PSScriptRoot
$cg = Join-Path $env:APPDATA 'npm\codegraph.cmd'
if (-not (Test-Path $cg)) { exit 0 }
if (-not (Test-Path (Join-Path $root '.codegraph'))) { exit 0 }   # 没索引就不管
$log = Join-Path $root 'data\logs\codegraph-sync.log'
New-Item -ItemType Directory -Force -Path (Split-Path $log) | Out-Null
"$(Get-Date -Format 'yyyy-MM-dd HH:mm:ss')  sync 开始" | Add-Content -Path $log -Encoding utf8
& $cg sync --quiet *>> $log
"$(Get-Date -Format 'yyyy-MM-dd HH:mm:ss')  sync 结束 exit=$LASTEXITCODE" | Add-Content -Path $log -Encoding utf8
exit 0
