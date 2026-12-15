@echo off
cd /d "%~dp0"
where node >nul 2>nul || (echo Please install Node.js 22+ from nodejs.org & pause & exit /b)
start "" /b powershell -NoProfile -Command "Start-Sleep -Seconds 1; Start-Process 'http://127.0.0.1:43871'"
node server.mjs
pause
