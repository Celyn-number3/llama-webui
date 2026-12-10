@echo off
chcp 65001 >nul
cd /d "%~dp0"

where python >nul 2>nul
if errorlevel 1 (
  echo [error] python not found in PATH.
  pause
  exit /b 1
)

echo ============================================
echo   Dev mode: Vite (5173) + backend (8890)
echo   Edit src/*.css  -^> hot update, no reload
echo   Edit src/*.js   -^> page reload, draft kept
echo ============================================
echo.

echo [1/2] starting backend ...
start "LLM-Backend" python app.py
timeout /t 2 >nul

echo [2/2] starting vite ...
start "LLM-Vite" npm run dev
timeout /t 4 >nul

start "" http://127.0.0.1:5173

echo.
echo Backend window: LLM-Backend   Vite window: LLM-Vite
echo Close those two windows to stop.
pause
