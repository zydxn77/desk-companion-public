@echo off
chcp 65001 >nul
title AstrBot (standalone - port 6285)
set PYTHONUTF8=1
set PYTHONIOENCODING=utf-8
cd /d "I:\desk-companion\astrbot\astrbot"
"I:\desk-companion\astrbot\uv\bin\astrbot.exe" run >> "I:\desk-companion\astrbot\astrbot\run.log" 2>&1
