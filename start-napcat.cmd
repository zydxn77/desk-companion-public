@echo off
rem NapCat launcher, log moved out of dafeiyu (deleted 2026-12-01)
setlocal
set "NC=I:\desk-companion\NapCat.Shell.Windows.Node"
set "LOG=I:\desk-companion\logs\napcat-node.log"
if not exist "%NC%\napcat.bat" exit /b 1
cd /d "%NC%"
call "%NC%\napcat.bat" -q 12345678902 >> "%LOG%" 2>&1
exit /b %errorlevel%
