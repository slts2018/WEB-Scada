@echo off
REM Start embedded InfluxDB under %%SCADA_HOME%%\influxdb or %%LOCALAPPDATA%%\WebScada\influxdb
setlocal EnableExtensions
cd /d "%~dp0"
if not defined SCADA_HOME set "SCADA_HOME=%~dp0"
set "SCRIPT=%~dp0tools\embedded-influx.ps1"
if not exist "%SCRIPT%" set "SCRIPT=%SCADA_HOME%scripts\embedded-influx.ps1"
if not exist "%SCRIPT%" (
  echo [WARN] embedded-influx.ps1 not found, skip InfluxDB
  endlocal & exit /b 0
)
where powershell >nul 2>&1
if errorlevel 1 (
  echo [WARN] powershell missing, skip InfluxDB
  endlocal & exit /b 0
)
if exist "%~dp0influxdb\influxd.exe" set "SCADA_INFLUX_HOME=%~dp0influxdb"
powershell -NoProfile -ExecutionPolicy Bypass -File "%SCRIPT%" -Action Start
if errorlevel 1 (
  echo [WARN] embedded InfluxDB start failed — history may be unavailable
  endlocal & exit /b 0
)
REM port from runtime-port.txt if present
set "SCADA_INFLUX_PORT_FILE="
if defined SCADA_INFLUX_HOME if exist "%SCADA_INFLUX_HOME%\runtime-port.txt" set "SCADA_INFLUX_PORT_FILE=%SCADA_INFLUX_HOME%\runtime-port.txt"
if not defined SCADA_INFLUX_PORT_FILE if exist "%LOCALAPPDATA%\WebScada\influxdb\runtime-port.txt" set "SCADA_INFLUX_PORT_FILE=%LOCALAPPDATA%\WebScada\influxdb\runtime-port.txt"
if not defined SCADA_INFLUX_PORT_FILE if exist "%~dp0influxdb\runtime-port.txt" set "SCADA_INFLUX_PORT_FILE=%~dp0influxdb\runtime-port.txt"
set "SCADA_INFLUX_PORT_VAL=8087"
if defined SCADA_INFLUX_PORT_FILE (
  set /p SCADA_INFLUX_PORT_VAL=<"%SCADA_INFLUX_PORT_FILE%"
)
for /f "tokens=* delims= " %%i in ("%SCADA_INFLUX_PORT_VAL%") do set "SCADA_INFLUX_PORT_VAL=%%i"
endlocal & (
  set "INFLUX_URL=http://127.0.0.1:%SCADA_INFLUX_PORT_VAL%"
  set "INFLUX_TOKEN=web-scada-dev-token"
  set "INFLUX_ORG=web-scada"
  set "INFLUX_BUCKET=tags"
  set "INFLUX_MEASUREMENT=tag_value"
  set "INFLUX_REQUIRED=false"
)
exit /b 0
