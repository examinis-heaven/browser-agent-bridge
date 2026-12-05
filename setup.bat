@echo off
setlocal
cd /d "%~dp0"

echo === browser-agent-bridge ===

if not exist ".env" (
  echo [1/3] Membuat .env dari .env.example...
  copy /Y ".env.example" ".env" >nul
)

if not exist "node_modules" (
  echo [2/3] Install dependencies...
  call npm install
  if errorlevel 1 exit /b 1
)

echo [3/3] Menjalankan Chrome + server dalam satu proses...
echo - Base URL OpenAI/9router: http://127.0.0.1:3099/v1
echo - Tutup jendela Chrome atau tekan Ctrl+C di sini untuk menutup semuanya sekaligus.
echo.
call npm run cli -- serve --with-chrome
