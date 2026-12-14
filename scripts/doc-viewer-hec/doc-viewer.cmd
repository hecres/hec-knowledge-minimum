@echo off
rem Start the doc viewer and open the dashboard. Double-click this file from Explorer.
rem Pass --no-open to start the server without opening a browser.
rem ASCII only: cmd.exe reads this file in the console code page, so non-ASCII text breaks parsing.
setlocal
node "%~dp0open-doc.mjs" --serve
if errorlevel 1 (
  echo.
  echo Failed to start the doc viewer. Check that Node.js is available and the port is free.
  pause
  exit /b 1
)
if /i "%~1"=="--no-open" exit /b 0
start "" "http://127.0.0.1:7357/"
