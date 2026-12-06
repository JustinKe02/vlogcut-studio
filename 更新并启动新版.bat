@echo off
chcp 65001 >nul
echo 正在关闭旧版 VlogCut Studio 窗口并更新到最新多轨版...
taskkill /F /IM "VlogCut Studio.exe" >nul 2>&1
timeout /t 1 /nobreak >nul
copy /Y "F:\vlogcut-studio\src-tauri\target\release\vlogcut-studio.exe" "F:\vlogcut-studio\VlogCut Studio.exe" >nul
copy /Y "F:\vlogcut-studio\src-tauri\target\release\WebView2Loader.dll" "F:\vlogcut-studio\WebView2Loader.dll" >nul
echo 更新完成，正在启动新版 VlogCut Studio...
start "" "F:\vlogcut-studio\VlogCut Studio.exe"
