@echo off
setlocal
chcp 437 >nul
net session >nul 2>&1
if errorlevel 1 (
  echo Requesting administrator privileges via UAC...
  powershell -NoProfile -ExecutionPolicy Bypass -Command "Start-Process -FilePath '%~f0' -Verb RunAs"
  exit /b 0
)

set "LOG=I:\desk-companion\logs\audio-full-restore-v2.log"
echo [%date% %time%] === AUDIO DRIVER RESTORE V2 START === > "%LOG%"

echo.
echo Step 1/4: Make sure OLD driver 6.0.9661.1 (oem4.inf) is in driver store...
pnputil /add-driver "I:\desk-companion\backups\realtek-driver-20261201\driver-package\hdxmsi.inf" >> "%LOG%" 2>&1
echo   exit code = %errorlevel%

echo Step 2/4: UNINSTALL + DELETE NEW driver 6.0.10007.1 (oem67.inf)...
pnputil /delete-driver oem67.inf /uninstall /force >> "%LOG%" 2>&1
echo   exit code = %errorlevel%

echo Step 3/4: UNINSTALL + DELETE NEW extension (oem66.inf)...
pnputil /delete-driver oem66.inf /uninstall /force >> "%LOG%" 2>&1
echo   exit code = %errorlevel%

echo Step 4/4: Rescan so the device re-enumerates...
pnputil /scan-devices >> "%LOG%" 2>&1
echo   exit code = %errorlevel%

echo.
echo [%date% %time%] === REMAINING REALTEK DRIVER PACKAGES === >> "%LOG%"
pnputil /enum-drivers >> "%LOG%" 2>&1

echo.
echo ============================================================
echo DONE. Full log: %LOG%
echo.
echo A REBOOT IS REQUIRED.
echo After reboot the Realtek card should fall back to 6.0.9661.1.
echo Then run apply-audio-format-fix.bat to set 16-bit format,
echo set Windows volume to 40, and test the high notes.
echo.
echo IF STILL ON 6.0.10007.1 AFTER REBOOT:
echo   Device Manager - Sound controllers - Realtek High Definition Audio
echo   - right click - Properties - Driver tab - ROLL BACK DRIVER.
echo ============================================================
pause
exit /b 0
