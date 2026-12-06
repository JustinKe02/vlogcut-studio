@echo off
chcp 65001 >nul
set "ROOT=%~dp0"

echo 正在关闭旧版 VlogCut Studio 窗口并更新到最新桌面版...
taskkill /F /T /IM "VlogCut Studio.exe" >nul 2>&1
timeout /t 1 /nobreak >nul

if not exist "%ROOT%src-tauri\target\release\vlogcut-studio.exe" (
    echo 未找到编译产物 src-tauri\target\release\vlogcut-studio.exe，请先运行 build_desktop.bat !
    pause
    exit /b 1
)

copy /Y "%ROOT%src-tauri\target\release\vlogcut-studio.exe" "%ROOT%VlogCut Studio.exe" >nul
if errorlevel 1 (
    echo 复制 VlogCut Studio.exe 失败，请手动关闭已运行的程序后重试!
    pause
    exit /b 1
)

if exist "%ROOT%src-tauri\target\release\WebView2Loader.dll" (
    copy /Y "%ROOT%src-tauri\target\release\WebView2Loader.dll" "%ROOT%WebView2Loader.dll" >nul
)

echo 更新完成，正在启动新版 VlogCut Studio...
start "" "%ROOT%VlogCut Studio.exe"
