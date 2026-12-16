@echo off
rem MAS Mailer - remove (this Windows user only, no admin)
setlocal
chcp 65001 >nul
if /i not "%~1"=="--run" ( copy /y "%~f0" "%TEMP%\mas-mailer-uninstall.bat" >nul & "%TEMP%\mas-mailer-uninstall.bat" --run & exit /b )
set "HOME_DIR=%LOCALAPPDATA%\MASMailer"
echo.
echo  This removes MAS Mailer from this Windows user: %HOME_DIR% (program, settings, saved password)
echo  and the start-with-Windows shortcut. The Gmail script sends the mails again, as before.
choice /c YN /m "  Remove MAS Mailer"
if errorlevel 2 exit /b 0
powershell.exe -NoProfile -ExecutionPolicy Bypass -Command "Get-CimInstance Win32_Process -Filter \"Name='powershell.exe' OR Name='pwsh.exe' OR Name='pythonw.exe' OR Name='python.exe'\" | Where-Object { $_.CommandLine -like '*mas_mailer.*' -and $_.ProcessId -ne $PID } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }" >nul 2>&1
powershell.exe -NoProfile -Command "Remove-Item -Force -ErrorAction SilentlyContinue (Join-Path ([Environment]::GetFolderPath('Startup')) 'MAS Mailer.lnk')" >nul 2>&1
cd /d "%TEMP%"
timeout /t 2 >nul
rmdir /s /q "%HOME_DIR%"
echo  Removed. (In the system you can also remove the MAS Mailer key: Settings - Email auto - Mail sending.)
pause
