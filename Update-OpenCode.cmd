@echo off
setlocal
cd /d "%~dp0"
if errorlevel 1 exit /b 1
where bun >nul 2>nul
if errorlevel 1 (
    echo Bun is required. See README.md for build requirements.
    pause
    exit /b 1
)
call bun run update --latest
set "result=%errorlevel%"
if not "%result%"=="0" echo Update failed. See the error above. Your existing APK is unchanged.
pause
exit /b %result%
