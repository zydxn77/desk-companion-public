@echo off
setlocal
net session >nul 2>&1
if errorlevel 1 (
  echo Requesting administrator privileges...
  powershell -NoProfile -ExecutionPolicy Bypass -Command "Start-Process -FilePath '%~f0' -Verb RunAs"
  exit /b 0
)

echo Restoring ORIGINAL Realtek speaker format (24-bit 48kHz, driver default)...
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0fix-audio-format-auto.ps1" -Bits 24
if errorlevel 1 goto failed

echo Restarting Windows Audio service...
net stop Audiosrv /y
net start Audiosrv
echo Done. Please test high notes at system volume 40.
pause
exit /b 0

:failed
echo Failed. Check that a Realtek speaker is the active output device.
pause
exit /b 1
