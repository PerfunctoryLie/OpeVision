@echo off
setlocal DisableDelayedExpansion
cd /d "%~dp0" || exit /b 1
call "backend\portable-env.cmd"
if errorlevel 1 (
  pause
  exit /b 1
)
if not exist ".venv\Scripts\python.exe" exit /b 0
".venv\Scripts\python.exe" -X utf8 launch.py stop
if errorlevel 1 (
  pause
  exit /b 1
)
exit /b 0

