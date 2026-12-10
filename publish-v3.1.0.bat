@echo off
chcp 65001 >nul
cd /d "%~dp0"
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\publish-v3.1.0.ps1"
echo.
echo Press any key to close...
pause >nul
