@echo off
if /i not "%~d0"=="E:" (
  echo Extract OpeVision to E: before starting it.
  exit /b 1
)
set "SUPPLYDESK_HOME=%CD%\.runtime"
set "TEMP=%SUPPLYDESK_HOME%\temp"
set "TMP=%TEMP%"
set "TMPDIR=%TEMP%"
set "PIP_CACHE_DIR=%SUPPLYDESK_HOME%\cache\pip"
set "npm_config_cache=%SUPPLYDESK_HOME%\cache\npm"
set "PYTHONDONTWRITEBYTECODE=1"
if not exist "%TEMP%\" mkdir "%TEMP%"
if not exist "%TEMP%\" exit /b 1
exit /b 0
