@echo off
rem ======================================================================
rem  MAS Mailer - setup (Windows 10 / 11)
rem  Sends the MAS system's Packing List mails by Gmail (about 500 a day) from this PC.
rem  For THIS Windows user only. No admin rights. Python 3.9+ (installed for you if missing, no admin).
rem  Download: the system - Settings - Email auto - Mail sending - MAS Mailer
rem ======================================================================
setlocal EnableExtensions EnableDelayedExpansion
chcp 65001 >nul
title MAS Mailer - setup
cd /d "%~dp0"
if not exist "mas_mailer.py" (
  echo  [!] Extract ^(unzip^) the whole folder first, then run setup.bat from there.
  pause
  exit /b 1
)
set "HOME_DIR=%LOCALAPPDATA%\MASMailer"
set "APP_DIR=%HOME_DIR%\app"
set "PS=powershell.exe -NoProfile -ExecutionPolicy Bypass"
set "PYVER=3.12.8"

echo.
echo  MAS Mailer - setup
echo  ---------------------------------------------
echo  Folder: %HOME_DIR%   (this Windows user only, no admin)
echo.

rem ---- 1. Python 3.9 or newer (installed for this user if missing - no admin)
call :findpy
if not defined PY (
  echo  Python was not found on this PC.
  choice /c YN /m "  Install Python %PYVER% for this Windows user now (about 25 MB, no admin)"
  if errorlevel 2 (
    echo  Install it yourself: https://www.python.org/downloads/windows/ - tick "Add python.exe to PATH",
    echo  untick "Use admin privileges when installing py.exe", Install Now. Then run setup.bat again.
    pause
    exit /b 1
  )
  echo  Downloading Python %PYVER% from python.org ...
  %PS% -Command "[Net.ServicePointManager]::SecurityProtocol=[Net.SecurityProtocolType]::Tls12; Invoke-WebRequest -UseBasicParsing -Uri 'https://www.python.org/ftp/python/%PYVER%/python-%PYVER%-amd64.exe' -OutFile (Join-Path $env:TEMP 'mas-python-setup.exe')"
  if not exist "%TEMP%\mas-python-setup.exe" (
    echo  [!] The download did not work ^(network / proxy^). Install Python from python.org yourself, then run setup.bat again.
    pause
    exit /b 1
  )
  echo  Installing Python for this user ^(a minute^) ...
  "%TEMP%\mas-python-setup.exe" /quiet InstallAllUsers=0 PrependPath=1 Include_launcher=0 Include_test=0 Include_doc=0 Include_tcltk=0 SimpleInstall=1
  del /q "%TEMP%\mas-python-setup.exe" >nul 2>&1
  call :findpy
  if not defined PY (
    echo  [!] Python did not install. Install it from python.org yourself, then run setup.bat again.
    pause
    exit /b 1
  )
)
set "PYW=!PYDIR!\pythonw.exe"
if not exist "!PYW!" set "PYW=!PYDIR!\python.exe"
echo  [1/4] Python: !PY!

rem ---- 2. stop an older MAS Mailer, copy the program (and the set-up file from the system, if here or in Downloads)
%PS% -Command "Get-CimInstance Win32_Process -Filter \"Name='powershell.exe' OR Name='pwsh.exe' OR Name='pythonw.exe' OR Name='python.exe'\" | Where-Object { $_.CommandLine -like '*mas_mailer.*' -and $_.ProcessId -ne $PID } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }" >nul 2>&1
if not exist "%APP_DIR%" mkdir "%APP_DIR%"
for %%F in (mas_mailer.py README.md uninstall.bat) do if exist "%%F" copy /y "%%F" "%APP_DIR%\" >nul
for %%F in (mas_mailer.ps1 launcher.vbs) do if exist "%APP_DIR%\%%F" del /q "%APP_DIR%\%%F" >nul 2>&1
if exist "mas-mailer-setup.json" copy /y "mas-mailer-setup.json" "%HOME_DIR%\" >nul
if not exist "%HOME_DIR%\mas-mailer-setup.json" if exist "%USERPROFILE%\Downloads\mas-mailer-setup.json" copy /y "%USERPROFILE%\Downloads\mas-mailer-setup.json" "%HOME_DIR%\" >nul
%PS% -Command "Get-ChildItem -LiteralPath '%APP_DIR%' | Unblock-File" >nul 2>&1
echo  [2/4] Program copied

rem ---- 3. the values (the API address + key come from the set-up file; the App password is kept encrypted for this user)
"!PY!" "%APP_DIR%\mas_mailer.py" --setup
if errorlevel 1 (
  echo.
  echo  [!] Setup did not finish - check the values and run setup.bat again.
  pause
  exit /b 1
)
echo  [3/4] Set up

rem ---- 4. start with Windows (Startup folder - no admin) and start now, with no window
%PS% -Command "$w=New-Object -ComObject WScript.Shell; $l=$w.CreateShortcut((Join-Path ([Environment]::GetFolderPath('Startup')) 'MAS Mailer.lnk')); $l.TargetPath='!PYW!'; $l.Arguments='\"%APP_DIR%\mas_mailer.py\"'; $l.WorkingDirectory='%APP_DIR%'; $l.WindowStyle=7; $l.Description='MAS Mailer - sends the MAS mails by Gmail'; $l.Save()"
start "" "!PYW!" "%APP_DIR%\mas_mailer.py"
echo  [4/4] Starts with Windows, running now (no window).
echo.
set "TO="
set /p "TO=  Send a test mail to (Enter = skip): "
if not "!TO!"=="" "!PY!" "%APP_DIR%\mas_mailer.py" --test "!TO!"
echo.
echo  Done. In the system: Settings - Email auto - Mail sending shows "MAS Mailer: Online" within a minute.
echo  Log: %HOME_DIR%\mailer.log     Remove: %APP_DIR%\uninstall.bat
pause
exit /b 0

rem ---- finds Python 3.9+ : PY = its python.exe, PYDIR = its folder
:findpy
set "PY="
set "PYDIR="
for %%C in ("%LOCALAPPDATA%\Programs\Python\Python313\python.exe" "%LOCALAPPDATA%\Programs\Python\Python312\python.exe" "%LOCALAPPDATA%\Programs\Python\Python311\python.exe" "%LOCALAPPDATA%\Programs\Python\Python310\python.exe") do (
  if not defined PY if exist %%C set "PY=%%~C"
)
if not defined PY (
  for %%C in (py python) do (
    if not defined PY (
      for /f "usebackq delims=" %%P in (`%%C -c "import sys; print(sys.executable if sys.version_info >= (3,9) else '')" 2^>nul`) do if not "%%P"=="" set "PY=%%P"
    )
  )
)
if defined PY for %%D in ("!PY!") do set "PYDIR=%%~dpD"
if defined PYDIR set "PYDIR=!PYDIR:~0,-1!"
goto :eof
