@echo off
title TruQuote - Build Windows EXE
cd /d "%~dp0"

echo Building standalone TruQuote.exe ...
python -m PyInstaller --noconfirm --clean --onefile --windowed ^
  --name "TruQuote" ^
  --icon "logo.ico" ^
  --add-data "index.html;." ^
  --add-data "app.js;." ^
  --add-data "logo.png;." ^
  --add-data "logo.ico;." ^
  --add-data "master_config.json;." ^
  desktop_app.py

if %errorlevel% neq 0 (
    echo.
    echo [ERROR] Build failed. Check Python and PyInstaller output above.
    pause
    exit /b 1
)

echo.
echo [SUCCESS] Built: %~dp0dist\TruQuote.exe
echo Copy dist\TruQuote.exe anywhere you want to run it.
echo It will automatically store master_config.json and quotations.json next to the EXE.
pause
exit /b 0
