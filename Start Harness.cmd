@echo off
setlocal
cd /d "%~dp0" || goto :failed
if not exist "node_modules\electron\dist\electron.exe" (
  echo Install the project dependencies with pnpm install, then try again.
  goto :failed
)
if not exist "out\main\index.js" (
  call npm.cmd run build
  if errorlevel 1 goto :failed
)
set "ELECTRON_RUN_AS_NODE="
start "" "node_modules\electron\dist\electron.exe" "%CD%"
if errorlevel 1 goto :failed
exit /b 0

:failed
pause
exit /b 1
