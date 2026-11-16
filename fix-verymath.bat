@echo off
rem ---------------------------------------------------------------------------
rem VeryMath RECOVERY launcher -- NOT the normal way to start the app.
rem
rem Normal use: double-click the shortcut (desktop / Start menu). It points
rem directly at release\win-unpacked\VeryMath.exe, which starts fine on its own.
rem
rem Run THIS file only when double-clicking the shortcut seems to do nothing.
rem The two known causes are:
rem   1. Leftover/stuck VeryMath.exe holding the single-instance lock.
rem      A second launch then exits silently with code 0, so nothing appears.
rem      This script force-closes all VeryMath.exe first, then starts a clean one.
rem   2. A shortcut still pointing at the NSIS-installed copy
rem      (D:\aa\Optimization\VeryMath\VeryMath.exe), which aborts immediately with
rem      STATUS_BREAKPOINT (0x80000003) on this machine even though the file is
rem      byte-identical to the working win-unpacked build.
rem
rem Startup goes through scripts\launch-verymath.ps1, which uses CreateProcessW
rem with DETACHED_PROCESS and logs every attempt to %APPDATA%\VeryMath\launcher.log.
rem
rem Keep this file ASCII-only: cmd.exe parses .bat with the OEM code page, so
rem UTF-8 Chinese text would be garbled before it is echoed.
rem ---------------------------------------------------------------------------
setlocal EnableExtensions

set "ELECTRON_RUN_AS_NODE="
set "NODE_OPTIONS="

set "ROOT=%~dp0"
set "EXE=%ROOT%release\win-unpacked\VeryMath.exe"
set "SCRIPT=%ROOT%scripts\launch-verymath.ps1"
set "PS=%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe"
set "LOG=%APPDATA%\VeryMath\launcher.log"

echo [1/3] Closing any running VeryMath process...
taskkill /F /IM VeryMath.exe >nul 2>&1

echo [2/3] Checking the win-unpacked build...
if not exist "%EXE%" (
  echo   Not found: "%EXE%"
  echo   Build it first with: npm run desktop:pack:win
  pause
  exit /b 1
)
if not exist "%SCRIPT%" (
  echo   Launcher script missing: "%SCRIPT%"
  pause
  exit /b 1
)

echo [3/3] Starting VeryMath...
"%PS%" -NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File "%SCRIPT%" -Exe "%EXE%"
if errorlevel 1 (
  echo   Launch failed. See "%LOG%" for details.
  pause
  exit /b 1
)

rem Give the process a moment, then confirm it is really alive. A silent exit
rem right after launch is the failure mode this whole script guards against.
rem Read the log path from the environment inside PowerShell: %APPDATA% contains
rem non-ASCII characters on this machine and must not round-trip through cmd.
"%PS%" -NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -Command ^
  "Start-Sleep -Milliseconds 2500; $p = @(Get-Process VeryMath -ErrorAction SilentlyContinue); if ($p.Count -eq 0) { Write-Host '  VeryMath exited immediately.'; Write-Host ('  See ' + (Join-Path $env:APPDATA 'VeryMath\launcher.log')); exit 1 } else { Write-Host ('  OK, running with ' + $p.Count + ' processes.') }"
if errorlevel 1 (
  pause
  exit /b 1
)

exit /b 0
