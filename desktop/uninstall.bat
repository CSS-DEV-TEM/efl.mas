@echo off
rem MAS Messenger - uninstall (this Windows user only, no admin)
setlocal
chcp 65001 >nul
rem run from TEMP, so the folder can be removed while this runs
if /i not "%~1"=="--run" ( copy /y "%~f0" "%TEMP%\mas-uninstall.bat" >nul & "%TEMP%\mas-uninstall.bat" --run & exit /b )
set "HOME_DIR=%LOCALAPPDATA%\MASMessenger"
echo.
echo  This removes MAS Messenger from this Windows user:
echo    %HOME_DIR%   (app, Python environment, sign-in data)
echo    Start menu / Desktop shortcuts, start with Windows
echo.
choice /c YN /m "  Remove MAS Messenger"
if errorlevel 2 exit /b 0
taskkill /f /fi "WINDOWTITLE eq MAS Messenger*" >nul 2>&1
powershell -NoProfile -ExecutionPolicy Bypass -Command "Get-CimInstance Win32_Process -Filter \"Name='pythonw.exe' OR Name='python.exe'\" | Where-Object { $_.CommandLine -like '*mas_messenger.py*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }" >nul 2>&1
reg delete "HKCU\Software\Microsoft\Windows\CurrentVersion\Run" /v MASMessenger /f >nul 2>&1
del /q "%APPDATA%\Microsoft\Windows\Start Menu\Programs\MAS Messenger.lnk" >nul 2>&1
powershell -NoProfile -Command "Remove-Item -Force -ErrorAction SilentlyContinue (Join-Path ([Environment]::GetFolderPath('Desktop')) 'MAS Messenger.lnk')" >nul 2>&1
cd /d "%TEMP%"
timeout /t 2 >nul
rmdir /s /q "%HOME_DIR%"
echo  Removed.
pause
