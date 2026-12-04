@echo off
rem Double-click to start Runa on Windows.
cd /d "%~dp0"
rem If this folder came from git, fetch the latest version first.
where git >nul 2>nul
if not errorlevel 1 (
  git rev-parse --is-inside-work-tree >nul 2>nul
  if not errorlevel 1 (
    echo Checking for updates...
    git pull --ff-only --quiet || echo Could not update ^(offline or local changes^); starting the current version.
    if exist node_modules call npm install --silent
  )
)
where node >nul 2>nul
if errorlevel 1 (
  echo Node.js is not installed. Install it from https://nodejs.org ^(version 22 or newer^), then try again.
  start https://nodejs.org
  pause
  exit /b 1
)
if not exist .env (
  copy .env.example .env >nul
  echo Created .env. Fill in your Supabase and Claude keys ^(see README.md^), save it, then start Runa again.
  notepad .env
  exit /b 0
)
if not exist node_modules (
  echo Installing ^(first run only^)...
  call npm install || (echo Install failed. & pause & exit /b 1)
)
start "" cmd /c "timeout /t 2 >nul & start http://localhost:3100"
echo Runa is running at http://localhost:3100. Close this window to stop it.
node --env-file=.env server.js
pause
