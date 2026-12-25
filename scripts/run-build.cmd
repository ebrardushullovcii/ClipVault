@echo off
setlocal

set "SCRIPT_DIR=%~dp0"
set "ROOT_DIR=%SCRIPT_DIR%.."
set "PWSH_PATH=%ProgramFiles%\PowerShell\7\pwsh.exe"
set "WINDOWS_PS_PATH=%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe"

if not exist "%PWSH_PATH%" set "PWSH_PATH=%WINDOWS_PS_PATH%"
if not exist "%PWSH_PATH%" (
    echo ERROR: Could not find PowerShell.
    exit /b 1
)

"%PWSH_PATH%" -NoProfile -ExecutionPolicy Bypass -File "%ROOT_DIR%\build.ps1" %*
exit /b %ERRORLEVEL%
