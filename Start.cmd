@echo off
setlocal DisableDelayedExpansion
cd /d "%~dp0" || exit /b 1
call "backend\portable-env.cmd"
if errorlevel 1 (
  pause
  exit /b 1
)
if exist "OpeVision.exe" goto packaged
if /I not "%~1"=="--no-browser" if exist "web\brand\opevision.ico" cscript.exe //nologo "backend\refresh_shortcut.vbs"
if not exist ".venv\Scripts\python.exe" (
  python -m venv .venv
  if errorlevel 1 goto fail
)
".venv\Scripts\python.exe" -c "import psycopg, fastapi, uvicorn, openpyxl, defusedxml, scipy.special" >nul 2>&1
if errorlevel 1 (
  ".venv\Scripts\python.exe" -m pip --version >nul 2>&1
  if errorlevel 1 (
    ".venv\Scripts\python.exe" -m ensurepip --upgrade
    if errorlevel 1 goto fail
  )
  ".venv\Scripts\python.exe" -m pip --disable-pip-version-check --timeout 20 --retries 2 install --only-binary=:all: -r requirements.txt
  if errorlevel 1 goto fail
)
if not exist "node_modules\@embedded-postgres\windows-x64\native\bin\pg_ctl.exe" (
  call npm.cmd ci --ignore-scripts --no-audit --no-fund
  if errorlevel 1 goto fail
)
".venv\Scripts\python.exe" -X utf8 launch.py start %*
if errorlevel 1 goto fail
exit /b 0

:packaged
if /I not "%~1"=="--no-browser" if exist "web\brand\opevision.ico" cscript.exe //nologo "backend\refresh_shortcut.vbs"
"OpeVision.exe" start %*
exit /b %errorlevel%

:fail
echo Failed to start OpeVision. See .runtime\service.log if available.
pause
exit /b 1
