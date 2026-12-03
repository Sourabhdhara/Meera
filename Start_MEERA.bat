@echo off
setlocal EnableExtensions EnableDelayedExpansion

set "APP_DIR=%~dp0"
if "%APP_DIR:~-1%"=="\" set "APP_DIR=%APP_DIR:~0,-1%"
cd /d "%APP_DIR%"

set "LOG_DIR=%LOCALAPPDATA%\MEERA"
if not exist "%LOG_DIR%" mkdir "%LOG_DIR%" >nul 2>&1
set "LOG_FILE=%LOG_DIR%\launcher.log"
set "STAMP_FILE=%APP_DIR%\node_modules\.meera_deps.sha256"

set "IS_STARTUP=0"
set "FORCE_INSTALL=0"
set "CHECK_ONLY=0"
for %%A in (%*) do (
  if /I "%%~A"=="--startup" set "IS_STARTUP=1"
  if /I "%%~A"=="--install" set "FORCE_INSTALL=1"
  if /I "%%~A"=="--check" set "CHECK_ONLY=1"
)

if "%CHECK_ONLY%"=="1" (
  call :CHECK_READY
  echo NEEDS_SETUP=!NEEDS_SETUP!
  exit /b !NEEDS_SETUP!
)

if "%IS_STARTUP%"=="1" (
  timeout /t 8 /nobreak >nul
)

where node >nul 2>&1
if errorlevel 1 (
  echo [MEERA Launcher] Error: Node.js is not installed or not in PATH.>> "%LOG_FILE%"
  powershell -NoProfile -ExecutionPolicy Bypass -Command "Add-Type -AssemblyName PresentationFramework; [System.Windows.MessageBox]::Show('Node.js is not installed or not in PATH. Please install Node.js and try again.', 'MEERA Setup Error', 'OK', 'Error')" >nul 2>&1
  exit /b 1
)

call :CHECK_READY
if "%NEEDS_SETUP%"=="0" if "%FORCE_INSTALL%"=="0" (
  goto :LAUNCH_APP
)

echo ==================================================>> "%LOG_FILE%"
echo [%DATE% %TIME%] Starting MEERA dependency setup...>> "%LOG_FILE%"
echo [MEERA] Checking and installing dependencies...

set "PUPPETEER_SKIP_DOWNLOAD="
call npm install >> "%LOG_FILE%" 2>&1
if not errorlevel 1 goto :INSTALL_OK

echo [MEERA] Initial npm install failed. Running SETUP_GUIDE.md recovery...
echo [%DATE% %TIME%] Initial npm install failed. Running EBUSY and Puppeteer recovery...>> "%LOG_FILE%"

call :CLEAN_MEERA_LOCKS

set "PUPPETEER_SKIP_DOWNLOAD=true"
call npm install >> "%LOG_FILE%" 2>&1
if not errorlevel 1 goto :PUPPETEER_CHROME

echo [MEERA] Retrying npm install after lock cleanup...
timeout /t 2 /nobreak >nul
call npm install >> "%LOG_FILE%" 2>&1

:PUPPETEER_CHROME
echo [MEERA] Installing Chrome browser for Puppeteer per SETUP_GUIDE.md...
call npx puppeteer browsers install chrome >> "%LOG_FILE%" 2>&1
call npm install >> "%LOG_FILE%" 2>&1
if errorlevel 1 goto :INSTALL_FAILED

:INSTALL_OK
if exist "%APP_DIR%\dist\server.cjs" goto :BUILD_OK

echo [MEERA] Building server bundle...
echo [%DATE% %TIME%] Building dist\server.cjs...>> "%LOG_FILE%"
call npm run build >> "%LOG_FILE%" 2>&1
if errorlevel 1 goto :BUILD_FAILED

:BUILD_OK
call :WRITE_HASH
echo [%DATE% %TIME%] Setup and build verified successfully.>> "%LOG_FILE%"

:LAUNCH_APP
if not exist "%APP_DIR%\dist\server.cjs" (
  call npm run build >> "%LOG_FILE%" 2>&1
)
set "ELECTRON_RUN_AS_NODE="
start "" "%APP_DIR%\node_modules\electron\dist\electron.exe" "%APP_DIR%\electron\main.cjs"
exit /b 0

:INSTALL_FAILED
echo [MEERA] Setup failed. See %LOG_FILE% for details.
echo [%DATE% %TIME%] Final npm install failed.>> "%LOG_FILE%"
powershell -NoProfile -ExecutionPolicy Bypass -Command "Add-Type -AssemblyName PresentationFramework; [System.Windows.MessageBox]::Show('MEERA dependency installation failed. Check log: ' + $env:LOG_FILE, 'MEERA Setup Error', 'OK', 'Error')" >nul 2>&1
start "" notepad.exe "%LOG_FILE%"
exit /b 1

:BUILD_FAILED
echo [MEERA] Build failed. See %LOG_FILE% for details.
echo [%DATE% %TIME%] npm run build failed.>> "%LOG_FILE%"
powershell -NoProfile -ExecutionPolicy Bypass -Command "Add-Type -AssemblyName PresentationFramework; [System.Windows.MessageBox]::Show('MEERA build failed. Check log: ' + $env:LOG_FILE, 'MEERA Build Error', 'OK', 'Error')" >nul 2>&1
start "" notepad.exe "%LOG_FILE%"
exit /b 1

:CHECK_READY
set "NEEDS_SETUP=0"
if not exist "%APP_DIR%\node_modules\electron\dist\electron.exe" set "NEEDS_SETUP=1"
if not exist "%APP_DIR%\node_modules\puppeteer\package.json" set "NEEDS_SETUP=1"
if not exist "%APP_DIR%\node_modules\whatsapp-web.js\package.json" set "NEEDS_SETUP=1"
if not exist "%APP_DIR%\node_modules\sql.js\package.json" set "NEEDS_SETUP=1"
if not exist "%APP_DIR%\node_modules\@google\genai\package.json" set "NEEDS_SETUP=1"
if not exist "%APP_DIR%\dist\server.cjs" set "NEEDS_SETUP=1"
if not exist "%STAMP_FILE%" set "NEEDS_SETUP=1"
if "%NEEDS_SETUP%"=="1" exit /b 0

set "CUR_HASH="
set "SAVED_HASH="
for /f "skip=1 delims=" %%H in ('certutil -hashfile "%APP_DIR%\package.json" SHA256 2^>nul') do (
  if not defined CUR_HASH set "CUR_HASH=%%H"
)
set /p SAVED_HASH=<"%STAMP_FILE%"
set "CUR_HASH=!CUR_HASH: =!"
set "SAVED_HASH=!SAVED_HASH: =!"
if /I not "!CUR_HASH!"=="!SAVED_HASH!" set "NEEDS_SETUP=1"
exit /b 0

:WRITE_HASH
set "NEW_HASH="
for /f "skip=1 delims=" %%H in ('certutil -hashfile "%APP_DIR%\package.json" SHA256 2^>nul') do (
  if not defined NEW_HASH set "NEW_HASH=%%H"
)
set "NEW_HASH=!NEW_HASH: =!"
if defined NEW_HASH (
  >"%STAMP_FILE%" (echo !NEW_HASH!)
)
exit /b 0

:CLEAN_MEERA_LOCKS
taskkill /F /IM electron.exe /T >nul 2>&1
powershell -NoProfile -ExecutionPolicy Bypass -Command "Get-CimInstance Win32_Process -Filter \"Name='node.exe'\" | Where-Object { $_.CommandLine -like '*MEERA*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }" >nul 2>&1
timeout /t 2 /nobreak >nul
exit /b 0
