@echo off
chcp 65001 >nul
rem DSH -> Lingxi ledger mirror: read-only sync of DSH conversations into chat.jsonl
"C:\Users\<用户名>\AppData\Local\Programs\Python\Python313\python.exe" "I:\desk-companion\tools\launch-hidden.py" dsh-mirror >> "I:\desk-companion\logs\dsh-mirror-launch.log" 2>&1
exit /b %errorlevel%
