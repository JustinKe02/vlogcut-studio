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

echo [3/3] 安装并校验最新桌面程序，清理重复的 EXE...
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%ROOT%src-tauri\install-desktop.ps1"
if errorlevel 1 (
    echo 安装未完成，请保存工程并关闭程序后重试。
    pause
    exit /b 1
)

echo 构建完成: %ROOT%VlogCut Studio.exe
pause
