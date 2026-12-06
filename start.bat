@echo off
chcp 65001 >nul
title VlogCut Studio - 个人长 Vlog 智能粗剪工作台

set "ROOT=%~dp0"
set "PY=%ROOT%.conda_env\python.exe"
set "FF_DIR=%ROOT%.conda_env\Library\bin"
set "PATH=%FF_DIR%;%ROOT%.conda_env\Scripts;%ROOT%.conda_env;%PATH%"
set "PYTHONIOENCODING=utf-8"

if not exist "%PY%" (
    echo 未找到内置 Python 环境: %PY%
    pause
    exit /b 1
)

if not exist "%ROOT%frontend\dist\index.html" (
    echo 警告: 尚未检测到前端打包产物 frontend\dist\index.html，请先运行 build_desktop.bat 或在 frontend 目录执行 npm run build。
)

echo =====================================================
echo   VlogCut Studio 正在启动...
echo   本地地址: http://127.0.0.1:8765
echo   LUT 目录: %ROOT%luts
echo   工程目录: %ROOT%projects
echo =====================================================

start "" /B powershell -NoProfile -WindowStyle Hidden -Command "for ($i=0; $i -lt 45; $i++) { try { $r = Invoke-WebRequest -UseBasicParsing -TimeoutSec 1 http://127.0.0.1:8765/api/system/health; if ($r.StatusCode -eq 200) { Start-Process 'http://127.0.0.1:8765'; break } } catch {}; Start-Sleep -Milliseconds 400 }"
cd /d "%ROOT%backend"
"%PY%" -m uvicorn main:app --host 127.0.0.1 --port 8765
pause
