@echo off
title TruCut Quotation App - Stop Server
echo Stopping TruCut Quotation Server on port 8080...

set FOUND=0
for /f "tokens=5" %%a in ('netstat -ano ^| findstr ":8080 " ^| findstr "LISTENING"') do (
    set FOUND=1
    taskkill /F /PID %%a >nul 2>nul
    echo Stopped server process (PID: %%a).
)

if %FOUND%==0 (
    echo No active server found on port 8080.
)

timeout /t 2 /nobreak >nul
exit /b 0
