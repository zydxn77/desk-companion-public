@echo off
rem 独立启动桌面灵溪：不挂在 DSH 的进程树下，DSH 关掉也不影响
cd /d I:\desk-companion
start "" "I:\desk-companion\node_modules\electron\dist\electron.exe" .
