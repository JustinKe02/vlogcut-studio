@echo off
setlocal EnableExtensions DisableDelayedExpansion
cd /d "%~dp0" || exit /b 1
set "CHECK_ONLY="
if /I "%~1"=="--check" set "CHECK_ONLY=1"
set "PY=%CD%\.conda_env\python.exe"
set "PYTHONNOUSERSITE=1"
set "PYTHONUTF8=1"
set "PATH=%CD%\.conda_env\Library\bin;%CD%\.conda_env\Scripts;%CD%\.conda_env;%PATH%"
if not exist "backend\main.py" goto :unpacked
if not exist "backend\desktop_check.py" goto :unpacked
if not exist "backend\requirements-desktop.txt" goto :unpacked
if not exist "VlogCut Studio.exe" goto :unpacked
if not exist "WebView2Loader.dll" goto :unpacked
if exist "%PY%" goto :check
if defined CHECK_ONLY goto :noenv
if exist ".conda_env\" goto :partial
set "VCONDA="
if defined CONDA_EXE if exist "%CONDA_EXE%" set "VCONDA=%CONDA_EXE%"
if not defined VCONDA for %%I in (conda.exe conda.bat) do if not "%%~$PATH:I"=="" set "VCONDA=%%~$PATH:I"
if not defined VCONDA for %%I in ("%USERPROFILE%\miniforge3" "%USERPROFILE%\miniconda3" "%USERPROFILE%\anaconda3" "%ProgramData%\miniforge3" "%ProgramData%\miniconda3" "%ProgramData%\anaconda3") do if exist "%%~I\Scripts\conda.exe" set "VCONDA=%%~I\Scripts\conda.exe"
if not defined VCONDA goto :noconda
echo [1/3] Creating Python 3.11 and FFmpeg with libx264. Internet required.
call "%VCONDA%" create --yes --prefix "%CD%\.conda_env" --override-channels -c conda-forge python=3.11 pip "ffmpeg=*=gpl*"
if errorlevel 1 goto :error
:install
echo [2/3] Installing the desktop editing dependencies.
set "VREPAIR=1"
"%PY%" -m pip install -r "backend\requirements-desktop.txt"
if errorlevel 1 goto :error
:check
echo [3/3] Checking the backend and exporting a temporary sample.
"%PY%" -B backend\desktop_check.py
if "%ERRORLEVEL%"=="2" goto :repair
if errorlevel 1 goto :media
echo Done. Start VlogCut Studio.exe.
if not defined CHECK_ONLY pause
exit /b 0
:repair
if defined CHECK_ONLY goto :error
if defined VREPAIR goto :error
choice /C YN /N /M "Install missing Python dependencies into this .conda_env? [Y/N] "
if not "%ERRORLEVEL%"=="1" exit /b 1
goto :install
:noenv
echo No local Python environment. Run Setup-Windows.cmd without --check to install.
goto :error
:media
echo Check write access and that FFmpeg and FFprobe with libx264 are available.
goto :error
:noconda
echo Install 64-bit Miniforge or Miniconda, then run this file from its prompt.
goto :error
:partial
echo An incomplete .conda_env folder exists. Use a fresh folder or repair it first.
goto :error
:unpacked
echo Extract the entire ZIP before running setup.
:error
echo Setup did not complete. See the Windows installation guide and the message above.
if not defined CHECK_ONLY pause
exit /b 1
