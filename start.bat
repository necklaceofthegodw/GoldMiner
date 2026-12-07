@echo off
setlocal
cd /d "%~dp0"
title Gold Miner

rem The portable Node.js bundled by publish.bat takes precedence over a system install.
if exist "%~dp0node\node.exe" set "PATH=%~dp0node;%PATH%"

where node >nul 2>nul
if errorlevel 1 (
  echo [ERROR] Node.js not found. The "node" folder is missing - prepare the package with publish.bat
  echo         or install Node.js 20+ ^(LTS recommended^).
  goto :fail
)

rem All arguments are passed on, e.g.:  start.bat --port 4180   start.bat --host
rem The package contains a ready build (dist) - nothing is built here and Vite is not needed.
rem The key for the arms (ARM_API_KEY) is read from .env in this folder or from the environment.
echo To stop the server, close this window or press Ctrl+C.
node "%~dp0server.mjs" %*
if errorlevel 1 goto :fail
exit /b 0

:fail
rem Set GOLDMINER_NO_PAUSE=1 when start.bat is run by another program (no console to press a key in).
if not defined GOLDMINER_NO_PAUSE pause
exit /b 1
