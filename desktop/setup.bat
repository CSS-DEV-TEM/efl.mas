@echo off
rem ======================================================================
rem  MAS Messenger - setup (Windows 10 / 11)
rem  Installs for THIS Windows user only. No admin rights needed.
rem  Folder: %LOCALAPPDATA%\MASMessenger   (app, venv, WebView2 data)
rem ======================================================================
setlocal EnableExtensions EnableDelayedExpansion
chcp 65001 >nul
title MAS Messenger - setup
cd /d "%~dp0"
if not exist "mas_messenger.py" (
  echo  [!] Extract ^(unzip^) the whole folder first, then run setup.bat from there.
  pause
  exit /b 1
)

set "HOME_DIR=%LOCALAPPDATA%\MASMessenger"
set "APP_DIR=%HOME_DIR%\app"
set "VENV=%HOME_DIR%\venv"

echo.
echo  MAS Messenger - setup
echo  ---------------------------------------------
echo  Installs for this Windows user only (no admin).
echo  Folder: %HOME_DIR%
echo.

rem ---- 1. Python 3.10 or newer (the py launcher first, then python)
set "PY="
for %%C in ("py -3.13" "py -3.12" "py -3.11" "py -3" "python") do (
  if not defined PY (
    %%~C -c "import sys; sys.exit(0 if sys.version_info >= (3,10) else 1)" >nul 2>&1 && set "PY=%%~C"
  )
)
if not defined PY (
  echo  [!] Python 3.10 or newer was not found.
  echo.
  echo      Install it WITHOUT admin:
  echo        1. https://www.python.org/downloads/windows/  -  "Windows installer (64-bit)", 3.12 or 3.13
  echo        2. In the installer: tick "Add python.exe to PATH",
  echo           UNtick "Use admin privileges when installing py.exe",
  echo           then "Install Now"  ^(it goes to your own user folder^)
  echo        or, in a normal Command Prompt:  winget install -e --id Python.Python.3.12 --scope user
  echo        3. Close this window and run setup.bat again.
  echo.
  pause
  exit /b 1
)
for /f "delims=" %%V in ('%PY% -c "import sys; print(sys.version.split()[0])"') do set "PYV=%%V"
echo  [1/5] Python %PYV%  (%PY%)

rem ---- an older MAS Messenger still running (tray) keeps the old version: close it first
powershell -NoProfile -ExecutionPolicy Bypass -Command "Get-CimInstance Win32_Process -Filter \"Name='pythonw.exe' OR Name='python.exe'\" | Where-Object { $_.CommandLine -like '*mas_messenger.py*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }" >nul 2>&1

rem ---- 2. copy the app
if not exist "%APP_DIR%" mkdir "%APP_DIR%"
for %%F in (mas_messenger.py requirements.txt icon.ico icon.png icon-new.png README.md uninstall.bat) do (
  if exist "%%F" copy /y "%%F" "%APP_DIR%\" >nul
)
rem keep the site address from an earlier install
if not exist "%APP_DIR%\config.json" copy /y "config.json" "%APP_DIR%\" >nul
echo  [2/5] App copied

rem ---- 3. the website address of the MAS system
set "SITE="
for /f "usebackq delims=" %%S in (`powershell -NoProfile -ExecutionPolicy Bypass -Command "try { (Get-Content -Raw '%APP_DIR%\config.json' | ConvertFrom-Json).site } catch { '' }"`) do set "SITE=%%S"
if "!SITE!"=="" (
  for /f "usebackq delims=" %%S in (`powershell -NoProfile -ExecutionPolicy Bypass -Command "try { (Get-Content -Raw 'config.json' | ConvertFrom-Json).site } catch { '' }"`) do set "SITE=%%S"
)
if "!SITE!"=="" (
  echo.
  echo  The website address of the MAS system - the same one you open in Chrome,
  set /p "SITE=  e.g. https://your-site.vercel.app : "
)
if "!SITE!"=="" (
  echo  [!] No address given. Run setup.bat again.
  pause
  exit /b 1
)
set "MAS_SITE=!SITE!"
powershell -NoProfile -ExecutionPolicy Bypass -Command "$s=$env:MAS_SITE.Trim().TrimEnd('/'); if($s -notmatch '^https?://'){ $s='https://'+$s }; @{ site = $s } | ConvertTo-Json | Set-Content -Encoding UTF8 '%APP_DIR%\config.json'"
echo  [3/5] Website: !SITE!

rem ---- 4. own Python environment + packages (pywebview, pystray, pillow)
if not exist "%VENV%\Scripts\python.exe" (
  %PY% -m venv "%VENV%"
  if errorlevel 1 ( echo  [!] Could not make the Python environment. & pause & exit /b 1 )
)
"%VENV%\Scripts\python.exe" -m pip install --disable-pip-version-check -q --upgrade pip
"%VENV%\Scripts\python.exe" -m pip install --disable-pip-version-check -q -r "%APP_DIR%\requirements.txt"
if errorlevel 1 (
  echo  [!] Package install failed - check the internet / proxy and run setup.bat again.
  pause
  exit /b 1
)
echo  [4/5] Packages installed

rem ---- 5. shortcuts (Start menu + Desktop) and optional start with Windows
set "PYW=%VENV%\Scripts\pythonw.exe"
powershell -NoProfile -ExecutionPolicy Bypass -Command ^
  "$w=New-Object -ComObject WScript.Shell; foreach($p in @([Environment]::GetFolderPath('Programs'),[Environment]::GetFolderPath('Desktop'))){ $l=$w.CreateShortcut((Join-Path $p 'MAS Messenger.lnk')); $l.TargetPath='%PYW%'; $l.Arguments='\"%APP_DIR%\mas_messenger.py\"'; $l.WorkingDirectory='%APP_DIR%'; $l.IconLocation='%APP_DIR%\icon.ico'; $l.Description='MAS system - with chat, calls, screen share'; $l.Save() }"
echo  [5/5] Shortcuts: Start menu + Desktop

echo.
choice /c YN /m "  Start MAS Messenger with Windows (in the tray)"
if errorlevel 2 (
  reg delete "HKCU\Software\Microsoft\Windows\CurrentVersion\Run" /v MASMessenger /f >nul 2>&1
) else (
  reg add "HKCU\Software\Microsoft\Windows\CurrentVersion\Run" /v MASMessenger /t REG_SZ /d "\"%PYW%\" \"%APP_DIR%\mas_messenger.py\" --tray" /f >nul
)

echo.
echo  Done. MAS Messenger is starting...
echo  (Uninstall: %APP_DIR%\uninstall.bat)
start "" "%PYW%" "%APP_DIR%\mas_messenger.py"
timeout /t 4 >nul
exit /b 0
