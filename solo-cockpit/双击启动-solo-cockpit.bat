@echo off
chcp 65001 >nul
title solo-cockpit (http://127.0.0.1:3721)
cd /d "%~dp0"
if not exist "apps\hub\dist\index.js" (
  call pnpm build
  if errorlevel 1 (
    pause
    exit /b 1
  )
)
node "..\setup\start-core.mjs" %*
if errorlevel 1 pause
