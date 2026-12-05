@echo off
setlocal
net session >nul 2>&1
if errorlevel 1 (
  echo Requesting administrator privileges...
  powershell -NoProfile -ExecutionPolicy Bypass -Command "Start-Process -FilePath '%~f0' -Verb RunAs"
  echo If no UAC prompt appears, right-click this file and choose Run as administrator.
  exit /b 0
)

echo Restoring Realtek default format 24-bit 48000 Hz...
if not exist "%~dp0restore-realtek-format-24bit.reg" (
  echo Missing file: %~dp0restore-realtek-format-24bit.reg
  pause
  exit /b 1
)
reg import "%~dp0restore-realtek-format-24bit.reg"
if errorlevel 1 goto failed
echo Restarting Windows Audio service...
net stop Audiosrv /y
net start Audiosrv
echo Done.
pause
exit /b 0

:failed
echo Failed to import registry. Please run as administrator.
pause
exit /b 1
