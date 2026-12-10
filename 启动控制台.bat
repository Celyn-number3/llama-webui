@echo off
chcp 65001 >nul
cd /d "%~dp0"

where python >nul 2>nul
if errorlevel 1 (
  echo [error] python not found in PATH. Install Python 3.10+ and retry.
  pause
  exit /b 1
)

if not exist "dist\index.html" (
  echo [build] dist not found, running: npm run build
  call npm run build
  if errorlevel 1 (
    echo [error] build failed, check node / npm
    pause
    exit /b 1
  )
)

start "" http://127.0.0.1:8890
python app.py

pause
