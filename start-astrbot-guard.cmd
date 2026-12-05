@echo off
chcp 65001 >nul
rem AstrBot + NapCat self-healing guard: no console window, logs to logs/astrbot-guard*.log
"C:\Users\<用户名>\AppData\Local\Programs\Python\Python313\python.exe" "I:\desk-companion\tools\astrbot-watchdog.py" --interval 10 >> "I:\desk-companion\logs\astrbot-guard-launch.log" 2>&1
exit /b %errorlevel%
