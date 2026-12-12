@echo off
title TruQuote - Launcher
cd /d "%~dp0"

if exist "%~dp0dist\TruQuote.exe" (
    start "" "%~dp0dist\TruQuote.exe"
    exit /b 0
)

where python >nul 2>nul
if %errorlevel%==0 (
    start "" pythonw "%~dp0desktop_app.py"
    if %errorlevel%==0 exit /b 0
    start "TruQuote_App" /min cmd /c "python desktop_app.py"
    exit /b 0
)

echo Python or TruQuote.exe not found. Falling back to static browser app mode...
netstat -ano | findstr ":8080 " | findstr "LISTENING" >nul
if %errorlevel% neq 0 (
    where npx >nul 2>nul
    if %errorlevel%==0 (
        start "TruQuote_Server" /min cmd /c "npx --yes serve -l 8080"
        timeout /t 2 /nobreak >nul
    ) else (
        echo [ERROR] Neither TruQuote.exe, Python, nor Node.js was found.
        pause
        exit /b 1
    )
)

if exist "C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe" (
    start "" "C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe" --app="http://localhost:8080/index.html"
    exit /b 0
)
if exist "C:\Program Files\Google\Chrome\Application\chrome.exe" (
    start "" "C:\Program Files\Google\Chrome\Application\chrome.exe" --app="http://localhost:8080/index.html"
    exit /b 0
)
start "" "http://localhost:8080/index.html"
exit /b 0
