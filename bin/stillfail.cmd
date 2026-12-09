@echo off
setlocal
rem still.fail's command on Windows (Unix's is bin/stillfail): the release's station\stillfail-cli.exe (pion/cli;
rem STILLFAIL_CLI names another, a clone's), told which release this is. uninstall is stillfail.ps1's, beside this, which
rem needs no stillfail-cli.exe. uninstall, update and replace replace or remove the release with this file in it, and cmd
rem reads a batch file a line at a time as it runs it: they run from a copy of this file in the temporary folder, which
rem cmd reads on instead (the release named by STILLFAIL_CMD_HOME), update and replace from a copy of stillfail-cli.exe
rem there too, as a program running from the release keeps it from being moved. (The copy of this file stays there: a
rem batch file takes itself away only by leaving cmd, which ends a person's own window.)
if /i "%~1"=="uninstall" goto aside
if /i "%~1"=="update" goto aside
if /i "%~1"=="replace" goto aside
set "STILLFAIL_CLI_APP=%~dp0.."
:cli
if defined STILLFAIL_CLI if exist "%STILLFAIL_CLI%" goto given
if not exist "%STILLFAIL_CLI_APP%\station\stillfail-cli.exe" goto missing
"%STILLFAIL_CLI_APP%\station\stillfail-cli.exe" %*
exit /b %ERRORLEVEL%
:given
"%STILLFAIL_CLI%" %*
exit /b %ERRORLEVEL%
:missing
echo stillfail: no "%STILLFAIL_CLI_APP%\station\stillfail-cli.exe"; reinstall still.fail (in a clone, name one built by STILLFAIL_CLI)>&2
exit /b 1
:aside
if defined STILLFAIL_CMD_HOME goto copied
set "STILLFAIL_CMD_HOME=%~dp0"
set "STILLFAIL_CMD_COPY=%TEMP%\stillfail-%RANDOM%%RANDOM%.cmd"
copy /y "%~f0" "%STILLFAIL_CMD_COPY%" >nul || goto copied
"%STILLFAIL_CMD_COPY%" %*
:copied
rem (both the copy's alone: no program it runs is told them)
set "STILLFAIL_CMD_COPY="
if /i "%~1"=="uninstall" goto uninstall
set "STILLFAIL_CLI_APP=%STILLFAIL_CMD_HOME%.."
set "STILLFAIL_CMD_HOME="
if defined STILLFAIL_CLI if exist "%STILLFAIL_CLI%" goto given
if not exist "%STILLFAIL_CLI_APP%\station\stillfail-cli.exe" goto missing
rem (named after this copy, one of its own; its exit code: cmd puts it into the last line before it runs that line)
copy /y "%STILLFAIL_CLI_APP%\station\stillfail-cli.exe" "%TEMP%\%~n0-cli.exe" >nul || goto cli
"%TEMP%\%~n0-cli.exe" %*
del /f /q "%TEMP%\%~n0-cli.exe" >nul 2>&1 & exit /b %ERRORLEVEL%
:uninstall
set "STILLFAIL_CMD_HOME=" & powershell -NoLogo -NoProfile -ExecutionPolicy Bypass -File "%STILLFAIL_CMD_HOME%stillfail.ps1" %*
exit /b %ERRORLEVEL%
