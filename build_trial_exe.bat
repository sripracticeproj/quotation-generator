@echo off
title TruQuote Trial - Build Windows EXE
cd /d "%~dp0"

echo Building standalone 15-day Trial EXE (TruQuote_Trial.exe) ...
python -m PyInstaller --noconfirm --clean TruQuote_Trial.spec

if %errorlevel% neq 0 (
    echo.
    echo [ERROR] Trial build failed. Check Python and PyInstaller output above.
    pause
    exit /b 1
)

echo.
echo [SUCCESS] Built: %~dp0dist\TruQuote_Trial.exe
echo Trial mode: 15-day limit verified online via Google HTTPS time API.
echo If internet is disconnected or trial expires, the app will show an error and refuse to open.
pause
exit /b 0
