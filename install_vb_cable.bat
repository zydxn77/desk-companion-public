@echo off
chcp 65001 >nul
title VB-CABLE 虚拟声卡安装 - 灵溪队友模式
cd /d "%~dp0"

echo.
echo  ============================================================
echo   VB-CABLE 虚拟声卡安装（灵溪队友模式专用）
echo  ============================================================
echo.
echo  接下来的步骤：
echo    1. 会弹出 Windows 的 UAC 窗口，请点「是」
echo    2. 然后弹出 VB-CABLE 安装窗口，请点 「Install Driver」
echo    3. 装完后请重启电脑
echo.
echo  正在启动官方安装程序...
echo.

set "PY=%~dp0vendor\asr-stream-venv\Scripts\python.exe"
set "SETUP=%~dp0drivers\vb-cable\setup\VBCABLE_Setup_x64.exe"
if not exist "%SETUP%" (
  echo  安装器没找到，正在从安装包解压...
  "%PY%" -c "import sys;sys.path.insert(0,r'%~dp0tools');import install_vb_cable as m;from pathlib import Path;z=m.download();m.safe_extract(z,m.repo_root()/'drivers'/'vb-cable'/'setup')"
)

"%SETUP%"

echo.
echo  ============================================================
echo   安装窗口已关闭。请重启电脑让驱动生效。
echo   重启后双击本文件可查看是否装好（下方显示状态）。
echo  ============================================================
echo.
echo  当前状态：
"%PY%" "%~dp0tools\install_vb_cable.py" --check
echo.
pause
