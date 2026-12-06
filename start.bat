@echo off
chcp 65001 >nul
title VlogCut Studio - 个人长 Vlog 智能粗剪工作台

set "ROOT=%~dp0"
set "PY=%ROOT%.conda_env\python.exe"
set "FF_DIR=%ROOT%.conda_env\Library\bin"
set "PATH=%FF_DIR%;%ROOT%.conda_env\Scripts;%ROOT%.conda_env;%PATH%"

echo =====================================================
echo   VlogCut Studio 正在启动...
echo   本地地址: http://127.0.0.1:8765
echo   LUT 目录: %ROOT%luts
echo   工程目录: %ROOT%projects
echo =====================================================

start "" http://127.0.0.1:8765
cd /d "%ROOT%backend"
"%PY%" -m uvicorn main:app --host 127.0.0.1 --port 8765
pause
