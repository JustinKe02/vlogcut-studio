@echo off
chcp 65001 >nul
title 重新构建 VlogCut Studio (Rust Tauri v2 桌面版)

set "ROOT=%~dp0"
set "CARGO_HOME=%ROOT%.cargo_cache"
if exist "%ROOT%.rustup\settings.toml" set "RUSTUP_HOME=%ROOT%.rustup"
if exist "%ROOT%.cargo_cache\bin" set "PATH=%ROOT%.cargo_cache\bin;%PATH%"

echo [1/3] 构建前端 React + TypeScript + WebGL 资源...
cd /d "%ROOT%frontend"
call npm run build
if errorlevel 1 (
    echo 前端构建失败!
    pause
    exit /b 1
)

echo [2/3] 使用 Rust 编译原生桌面 APP (VlogCut Studio.exe)...
cd /d "%ROOT%src-tauri"
cargo build --release --features custom-protocol
if errorlevel 1 (
    echo Rust 编译失败!
    pause
    exit /b 1
)

echo [3/3] 关闭旧进程并更新可执行文件...
taskkill /F /T /IM "VlogCut Studio.exe" >nul 2>&1
timeout /t 1 /nobreak >nul

copy /Y "%ROOT%src-tauri\target\release\vlogcut-studio.exe" "%ROOT%VlogCut Studio.exe" >nul
if errorlevel 1 (
    echo 复制 VlogCut Studio.exe 失败，请检查文件是否仍被占用!
    pause
    exit /b 1
)
if exist "%ROOT%src-tauri\target\release\WebView2Loader.dll" (
    copy /Y "%ROOT%src-tauri\target\release\WebView2Loader.dll" "%ROOT%WebView2Loader.dll" >nul
    if errorlevel 1 (
        echo 复制 WebView2Loader.dll 失败!
        pause
        exit /b 1
    )
)

echo 构建完成: %ROOT%VlogCut Studio.exe
pause
