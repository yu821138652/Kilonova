@echo off
setlocal
node "%~dp0bin\kilonova.js" %*
exit /b %ERRORLEVEL%
