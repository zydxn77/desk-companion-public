@echo off
chcp 65001 >nul
cd /d "%~dp0"
set "PY=%~dp0vendor\asr-stream-venv\Scripts\python.exe"
if not exist "%PY%" set "PY=py -3"
echo  测试中文显示与路径解析
echo  PY=%PY%
%PY% tools\install_vb_cable.py --check
