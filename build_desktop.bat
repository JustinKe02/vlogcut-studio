@echo off
chcp 65001 >nul
title 重新构建 VlogCut Studio (Rust Tauri v2 桌面版)

set "ROOT=%~dp0"
set "CARGO_HOME=%ROOT%.cargo_cache"

echo [1/2] 构建前端 React + TypeScript + WebGL 资源...
cd /d "%ROOT%frontend"
call npm run build
if errorlevel 1 (
    echo 前端构建失败!
    pause
    exit /b 1
)

echo [2/2] 使用 Rust 编译原生桌面 APP (VlogCut Studio.exe)...
cd /d "%ROOT%src-tauri"
cargo build --release --features custom-protocol
if errorlevel 1 (
    echo Rust 编译失败!
    pause
    exit /b 1
)

copy /Y "%ROOT%src-tauri\target\release\vlogcut-studio.exe" "%ROOT%VlogCut Studio.exe" >nul
copy /Y "%ROOT%src-tauri\target\release\WebView2Loader.dll" "%ROOT%WebView2Loader.dll" >nul

echo 构建完成: %ROOT%VlogCut Studio.exe
pause
