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

set "PKG=I:\desk-companion\backups\realtek-driver-20261201\driver-package"
set "LOG=I:\desk-companion\logs\realtek-driver-rollback.log"

echo === Rollback Realtek driver to 6.0.9661.1 ===
echo.

if not exist "%PKG%\hdxmsi.inf" (
  echo ERROR: backup driver package not found at %PKG%
  pause
  exit /b 1
)

echo [%date% %time%] rollback start > "%LOG%"
pnputil /add-driver "%PKG%\hdxmsi.inf" /install >> "%LOG%" 2>&1
set RC=%errorlevel%
echo [%date% %time%] pnputil exit code = %RC% >> "%LOG%"

echo.
if "%RC%"=="0" (
  echo Driver package re-added. A REBOOT is required.
  echo If the device still shows the new driver, use Device Manager:
  echo   Device Manager - Sound controllers - Realtek High Definition Audio
  echo   - right click - Properties - Driver - Roll Back Driver.
) else (
  echo Rollback exit code = %RC%. Check log: %LOG%
)
echo.
pause
exit /b 0
