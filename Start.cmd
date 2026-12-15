@echo off
cd /d "%~dp0"
where node >nul 2>nul || (echo Please install Node.js 22+ from nodejs.org & pause & exit /b 1)
node server.mjs --open
if errorlevel 1 pause
