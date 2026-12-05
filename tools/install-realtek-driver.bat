@echo off
setlocal
net session >nul 2>&1
if errorlevel 1 (
  echo Requesting administrator privileges via UAC...
  powershell -NoProfile -ExecutionPolicy Bypass -Command "Start-Process -FilePath '%~f0' -Verb RunAs"
  echo.
  echo If no UAC prompt appeared, right-click this file and choose Run as administrator.
  exit /b 0
)

set "SETUP=I:\desk-companion\downloads\realtek-audio\rtl10007\setup.exe"
set "RESP=I:\desk-companion\downloads\realtek-audio\rtl10007\silent.iss"
set "LOG=I:\desk-companion\logs\realtek-driver-install.log"

echo === Realtek HD Universal Driver 6.0.10007.1 install ===
echo Installing silently. This takes 1-3 minutes, no windows will appear.
echo Target: MSI MAG B550M MORTAR (MS-7C94)
echo.

if not exist "%SETUP%" (
  echo ERROR: setup.exe not found at %SETUP%
  pause
  exit /b 1
)

copy /Y "I:\desk-companion\downloads\realtek-audio\rtl10007\setup.iss" "%RESP%" >nul 2>&1

echo [%date% %time%] install start > "%LOG%"
"%SETUP%" /s /f1"%RESP%" /f2"%LOG%"
set RC=%errorlevel%
echo [%date% %time%] setup exit code = %RC% >> "%LOG%"

echo.
if "%RC%"=="0" (
  echo Installer finished. A REBOOT is required to activate the new driver.
  echo After reboot, run apply-audio-format-fix.bat to restore 16bit/48kHz if needed.
) else (
  echo Installer exit code = %RC%. Check log: %LOG%
)
echo.
pause
exit /b %RC%
