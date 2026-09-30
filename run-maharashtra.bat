@echo off
setlocal
cd /d "%~dp0"
title MapMatch Analytics (Maharashtra)

where node >nul 2>nul
if errorlevel 1 (
  echo Node.js is not installed. Get the LTS version from https://nodejs.org and run this again.
  pause
  exit /b 1
)
for /f "delims=" %%v in ('node -v') do echo Using Node %%v

echo.
echo [1/3] Installing dependencies...
call npm install
if errorlevel 1 (
  echo npm install failed.
  pause
  exit /b 1
)

if not exist data mkdir data
set "PBF=data\western-zone-latest.osm.pbf"
set "URL=https://download.geofabrik.de/asia/india/western-zone-latest.osm.pbf"

echo.
if exist "%PBF%" (
  echo [2/3] Map data already downloaded: %PBF%
) else (
  echo [2/3] Downloading Western Zone map data, about 210 MB...
  curl.exe -fL --retry 3 -o "%PBF%.part" "%URL%"
  if errorlevel 1 (
    echo Download failed. Check your internet connection and run this again.
    if exist "%PBF%.part" del "%PBF%.part"
    pause
    exit /b 1
  )
  curl.exe -fsSL -o "%PBF%.md5" "%URL%.md5"
  powershell -NoProfile -Command "$e=(Get-Content '%PBF%.md5').Split(' ')[0]; $a=(Get-FileHash '%PBF%.part' -Algorithm MD5).Hash.ToLower(); if ($e -ne $a) { Write-Host 'Checksum mismatch, download is corrupt.'; exit 1 }"
  if errorlevel 1 (
    del "%PBF%.part"
    pause
    exit /b 1
  )
  move /y "%PBF%.part" "%PBF%" >nul
  echo Download verified.
)

echo.
echo [3/3] Starting the server.
echo First start parses the whole state and takes several minutes. Later starts use network-cache.json.
echo When the server is ready, open http://127.0.0.1:4173/dashboard
echo (http://127.0.0.1:4173 is the landing page; /tracker is the phone tracker).
echo Close this window to stop the server.
echo.
set "OSM_PBF=%PBF%"
set "OSM_BBOX=72.6,15.6,80.9,22.1"
set "NODE_OPTIONS=--max-old-space-size=6144"
rem Persistence: put your MySQL connection string in database-url.txt, e.g.
rem   mysql://root:YOUR_PASSWORD@localhost:3306/mapmatch
rem The mapmatch database and its tables are created automatically.
if not defined DATABASE_URL if exist database-url.txt set /p DATABASE_URL=<database-url.txt
if defined DATABASE_URL (echo Database: persistence ON) else (echo Database: not configured, persistence OFF)
rem API keys: to keep the same admin key across restarts, put one in admin-key.txt
rem (copy the key the server prints the first time).
if not defined ADMIN_API_KEY if exist admin-key.txt set /p ADMIN_API_KEY=<admin-key.txt
rem Ingest key: devices and the /tracker page send this as their API key.
rem Created once in ingest-key.txt; add more keys there separated by commas.
if not exist ingest-key.txt node -e "process.stdout.write(require('crypto').randomBytes(24).toString('hex'))" > ingest-key.txt
if not defined INGEST_API_KEYS set /p INGEST_API_KEYS=<ingest-key.txt
echo Ingest API key (paste into /tracker): %INGEST_API_KEYS%
call npm start
pause
