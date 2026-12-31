#Requires -Version 5.1
<#
  内置 MariaDB（Windows x64 绿色版）
  - 默认装到 %LOCALAPPDATA%\WebScada\mysql（避开中文工程路径）
  - 默认端口 3306，账号 root/root，库 web_scada
  - 端口被别的软件占用时改用空闲端口，写入 runtime-port.txt；下次启动先读该文件
  用法:
    powershell -File scripts/embedded-mysql.ps1 -Action Start
    powershell -File scripts/embedded-mysql.ps1 -Action Stop
    powershell -File scripts/embedded-mysql.ps1 -Action Status
#>
param(
  [ValidateSet('Ensure', 'Start', 'Stop', 'Status', 'Env')]
  [string]$Action = 'Start',
  [string]$HomeDir = '',
  [int]$Port = 3306,
  [string]$RootPassword = 'root',
  [string]$Database = 'web_scada',
  [string]$Version = '11.4.4'
)

$ErrorActionPreference = 'Stop'

function Get-MysqlInstallDir {
  if ($HomeDir -and $HomeDir.Trim()) {
    return [IO.Path]::GetFullPath($HomeDir)
  }
  if ($env:SCADA_MYSQL_HOME -and (Test-Path (Join-Path $env:SCADA_MYSQL_HOME 'bin\mysqld.exe'))) {
    return (Resolve-Path $env:SCADA_MYSQL_HOME).Path
  }
  if ($env:SCADA_HOME) {
    $beside = Join-Path $env:SCADA_HOME 'mysql'
    if (Test-Path (Join-Path $beside 'bin\mysqld.exe')) {
      return (Resolve-Path $beside).Path
    }
  }
  return Join-Path $env:LOCALAPPDATA 'WebScada\mysql'
}

function Test-PortOpen([int]$p) {
  try {
    $c = New-Object System.Net.Sockets.TcpClient
    $iar = $c.BeginConnect('127.0.0.1', $p, $null, $null)
    $ok = $iar.AsyncWaitHandle.WaitOne(400)
    if ($ok -and $c.Connected) { $c.Close(); return $true }
    try { $c.Close() } catch {}
  } catch {}
  return $false
}

function Get-MysqldPids([string]$InstallDir) {
  $norm = [IO.Path]::GetFullPath($InstallDir).TrimEnd('\')
  @(
    Get-CimInstance Win32_Process -Filter "name='mysqld.exe'" -ErrorAction SilentlyContinue |
      Where-Object { $_.CommandLine -and ($_.CommandLine -like "*$norm*") } |
      Select-Object -ExpandProperty ProcessId
  )
}


function Get-RuntimePortPath([string]$InstallDir) {
  return Join-Path $InstallDir 'runtime-port.txt'
}

function Read-RuntimePort([string]$InstallDir) {
  $path = Get-RuntimePortPath $InstallDir
  if (-not (Test-Path $path)) { return $null }
  $raw = (Get-Content $path -Raw -Encoding UTF8)
  if ($raw) { $raw = $raw.Trim().TrimStart([char]0xFEFF) }
  $n = 0
  if ([int]::TryParse($raw, [ref]$n) -and $n -gt 0 -and $n -lt 65536) { return $n }
  return $null
}

function Write-RuntimePort([string]$InstallDir, [int]$PortNum) {
  Set-Content -Path (Get-RuntimePortPath $InstallDir) -Value "$PortNum" -Encoding ASCII
}

function Get-ListeningPid([int]$p) {
  try {
    $conn = Get-NetTCPConnection -LocalPort $p -State Listen -ErrorAction SilentlyContinue |
      Select-Object -First 1
    if ($conn -and $conn.OwningProcess) { return [int]$conn.OwningProcess }
  } catch {}
  return $null
}

# 端口上的监听进程是否属于本安装目录下的 mysqld（不能只看端口开着）
function Test-OwnMysqlPort([string]$InstallDir, [int]$PortNum) {
  if (-not (Test-PortOpen $PortNum)) { return $false }
  $own = @(Get-MysqldPids $InstallDir)
  if (-not $own.Count) { return $false }
  $listener = Get-ListeningPid $PortNum
  if ($listener -and ($own -contains $listener)) { return $true }
  # Get-NetTCPConnection 不可用时：本安装 mysqld 已在跑且端口开着，视为自己的
  if (-not $listener -and $own.Count -gt 0) { return $true }
  return $false
}

function Read-PortFromMyIni([string]$InstallDir) {
  $ini = Join-Path $InstallDir 'my.ini'
  if (-not (Test-Path $ini)) { return $null }
  foreach ($line in Get-Content $ini -Encoding ASCII) {
    if ($line -match '^\s*port\s*=\s*(\d+)\s*$') {
      return [int]$Matches[1]
    }
  }
  return $null
}

function Find-FreePort([int]$StartPort, [int]$MaxTries = 50) {
  $p = $StartPort
  for ($i = 0; $i -lt $MaxTries; $i++) {
    if (-not (Test-PortOpen $p)) { return $p }
    $p++
  }
  throw "no free port in range $StartPort..$($StartPort + $MaxTries - 1)"
}

# 先读记下的端口，再默认端口；被占用且不是自己的库则换下一个空闲端口
function Resolve-MysqlPort([string]$InstallDir, [int]$DefaultPort) {
  $preferred = $null
  if ($env:SCADA_MYSQL_PORT) {
    $n = 0
    if ([int]::TryParse("$($env:SCADA_MYSQL_PORT)".Trim(), [ref]$n) -and $n -gt 0) {
      $preferred = $n
    }
  }
  if (-not $preferred) { $preferred = Read-RuntimePort $InstallDir }
  if (-not $preferred) { $preferred = $DefaultPort }

  if (-not (Test-PortOpen $preferred)) {
    return $preferred
  }
  if (Test-OwnMysqlPort $InstallDir $preferred) {
    return $preferred
  }
  Write-Host "==> port $preferred is in use by another process; picking next free port"
  $next = Find-FreePort ($preferred + 1)
  Write-Host "==> will use MySQL port $next (was $preferred)"
  return $next
}

function Write-MyIni([string]$InstallDir, [string]$DataDir, [int]$PortNum) {
  $basedir = ($InstallDir -replace '\\', '/')
  $data = ($DataDir -replace '\\', '/')
  $ini = @"
[client]
port=$PortNum
default-character-set=utf8mb4

[mysqld]
port=$PortNum
basedir=$basedir
datadir=$data
bind-address=127.0.0.1
character-set-server=utf8mb4
collation-server=utf8mb4_unicode_ci
default-storage-engine=InnoDB
innodb_buffer_pool_size=128M
skip-log-bin
max_connections=50
"@
  $iniPath = Join-Path $InstallDir 'my.ini'
  Set-Content -Path $iniPath -Value $ini -Encoding ASCII
  return $iniPath
}

function Invoke-MysqlSql([string]$MysqlExe, [int]$PortNum, [string]$Password, [string]$Sql) {
  $argSets = @()
  if ([string]::IsNullOrEmpty($Password)) {
    $argSets += , @('-uroot', "--port=$PortNum", '-h', '127.0.0.1', '-e', $Sql)
  } else {
    $argSets += , @('-uroot', "--port=$PortNum", '-h', '127.0.0.1', "-p$Password", '-e', $Sql)
    $argSets += , @('-uroot', "--port=$PortNum", '-h', '127.0.0.1', '-e', $Sql)
  }
  foreach ($a in $argSets) {
    $prev = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try {
      & $MysqlExe @a 1>$null 2>$null
      if ($LASTEXITCODE -eq 0) { return $true }
    } catch {
      # mysql may write warnings to stderr; ignore
    } finally {
      $ErrorActionPreference = $prev
    }
  }
  return $false
}

function Ensure-MariaDB {
  param(
    [string]$InstallDir,
    [int]$PortNum,
    [string]$Password,
    [string]$DbName,
    [string]$Ver
  )

  New-Item -ItemType Directory -Path $InstallDir -Force | Out-Null
  $mysqld = Join-Path $InstallDir 'bin\mysqld.exe'
  $mysqlExe = Join-Path $InstallDir 'bin\mysql.exe'
  $dataDir = Join-Path $InstallDir 'data'
  # 设计端「数据库配置」改过 MySQL 数据存储路径时，storage-data-dir.txt 记录新目录。
  $pointer = Join-Path $InstallDir 'storage-data-dir.txt'
  $customData = $false
  if (Test-Path $pointer) {
    $saved = (Get-Content $pointer -Raw -Encoding UTF8)
    if ($saved) { $saved = $saved.Trim().TrimStart([char]0xFEFF) }
    if ($saved) {
      $dataDir = $saved
      $customData = $true
    }
  }
  $cacheRoot = Join-Path $env:LOCALAPPDATA 'WebScada\cache'
  New-Item -ItemType Directory -Path $cacheRoot -Force | Out-Null

  if (-not (Test-Path $mysqld)) {
    $zipName = "mariadb-$Ver-winx64.zip"
    $zip = Join-Path $cacheRoot $zipName
    $url = "https://archive.mariadb.org/mariadb-$Ver/winx64-packages/$zipName"
    if (-not (Test-Path $zip)) {
      Write-Host "==> download MariaDB $Ver (~300MB, first time)"
      Write-Host "    $url"
      Invoke-WebRequest -Uri $url -OutFile $zip
    } else {
      Write-Host "==> use cached $zip"
    }
    $extract = Join-Path $cacheRoot "mariadb-$Ver-extract"
    if (Test-Path $extract) { Remove-Item $extract -Recurse -Force }
    Write-Host '==> extract MariaDB'
    Expand-Archive -Path $zip -DestinationPath $extract -Force
    $inner = Get-ChildItem $extract -Directory | Select-Object -First 1
    if (-not $inner) { throw 'MariaDB zip layout unexpected' }
    Get-ChildItem $InstallDir -Force | Where-Object { $_.Name -notin @('data', 'storage-data-dir.txt', 'runtime-port.txt') } |
      Remove-Item -Recurse -Force -ErrorAction SilentlyContinue
    Copy-Item -Path (Join-Path $inner.FullName '*') -Destination $InstallDir -Recurse -Force
    Remove-Item $extract -Recurse -Force -ErrorAction SilentlyContinue
  }

  if (-not (Test-Path $mysqld)) { throw "mysqld missing: $mysqld" }

  if ($customData -and -not (Test-Path (Join-Path $dataDir 'mysql'))) {
    throw "configured MySQL datadir missing: $dataDir (see $pointer)"
  }

  # 本安装的 mysqld 已在跑：沿用其实际端口，不要连别人的库，也不要再起一份
  $ownPids = @(Get-MysqldPids $InstallDir)
  if ($ownPids.Count -gt 0) {
    $runningPort = Read-PortFromMyIni $InstallDir
    if (-not $runningPort) { $runningPort = Read-RuntimePort $InstallDir }
    if (-not $runningPort) { $runningPort = $PortNum }
    if (-not (Test-OwnMysqlPort $InstallDir $runningPort)) {
      $found = $null
      foreach ($tryPort in (@($runningPort, $PortNum) + (3306..3320))) {
        if (Test-OwnMysqlPort $InstallDir $tryPort) { $found = $tryPort; break }
      }
      if ($found) { $runningPort = $found }
    }
    Write-Host "==> own mysqld already running (PID $($ownPids -join ',')) on :$runningPort"
    Write-RuntimePort $InstallDir $runningPort
    return $runningPort
  }

  $actualPort = Resolve-MysqlPort -InstallDir $InstallDir -DefaultPort $PortNum
  $ini = Write-MyIni -InstallDir $InstallDir -DataDir $dataDir -PortNum $actualPort

  if (-not (Test-Path (Join-Path $dataDir 'mysql'))) {
    Write-Host '==> initialize datadir (mysql_install_db)'
    if (Test-Path $dataDir) { Remove-Item $dataDir -Recurse -Force }
    New-Item -ItemType Directory -Path $dataDir -Force | Out-Null
    $installDb = Join-Path $InstallDir 'bin\mysql_install_db.exe'
    if (-not (Test-Path $installDb)) {
      $installDb = Join-Path $InstallDir 'bin\mariadb-install-db.exe'
    }
    if (-not (Test-Path $installDb)) { throw 'mysql_install_db.exe missing' }
    & $installDb --datadir=$dataDir --password=$Password --port=$actualPort --default-user --silent
    if (-not (Test-Path (Join-Path $dataDir 'mysql'))) {
      throw 'mysql_install_db failed (datadir/mysql missing)'
    }
  }

  if (-not (Test-PortOpen $actualPort)) {
    Write-Host "==> start mysqld :$actualPort"
    $log = Join-Path $InstallDir 'mysqld-err.log'
    if (Test-Path $log) { Remove-Item $log -Force -ErrorAction SilentlyContinue }
    Start-Process -FilePath $mysqld -ArgumentList @("--defaults-file=$ini") -WindowStyle Hidden `
      -RedirectStandardError $log | Out-Null
    $deadline = (Get-Date).AddSeconds(60)
    while (-not (Test-PortOpen $actualPort)) {
      if ((Get-Date) -gt $deadline) {
        if (Test-Path $log) { Get-Content $log -Tail 60 | Write-Host }
        throw "mysqld did not listen on $actualPort within 60s"
      }
      Start-Sleep -Milliseconds 500
    }
  } elseif (Test-OwnMysqlPort $InstallDir $actualPort) {
    Write-Host "==> already listening (own) :$actualPort"
  } else {
    throw "port $actualPort became occupied by another process before mysqld start"
  }

  $prevEap = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  try {
    $ok = Invoke-MysqlSql $mysqlExe $actualPort $Password "CREATE DATABASE IF NOT EXISTS $DbName CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;"
    if (-not $ok) {
      $ok = Invoke-MysqlSql $mysqlExe $actualPort '' "ALTER USER 'root'@'localhost' IDENTIFIED BY '$Password'; CREATE DATABASE IF NOT EXISTS $DbName CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;"
    }
    if (-not $ok) {
      Write-Host '[WARN] could not ensure database (may already be configured)'
    }
  } finally {
    $ErrorActionPreference = $prevEap
  }

  Write-RuntimePort $InstallDir $actualPort
  Write-Host "OK MariaDB dir=$InstallDir port=$actualPort user=root/$Password db=$DbName"
  return $actualPort
}

function Stop-MariaDBInstance([string]$InstallDir) {
  $pids = Get-MysqldPids $InstallDir
  foreach ($id in $pids) {
    Write-Host "stop mysqld PID $id"
    Stop-Process -Id $id -Force -ErrorAction SilentlyContinue
  }
  if (-not $pids.Count) { Write-Host 'mysqld not running (this install)' }
}

function Show-MysqlStatus([string]$InstallDir, [int]$PortNum) {
  $remembered = Read-RuntimePort $InstallDir
  $effective = if ($remembered) { $remembered } else { $PortNum }
  [pscustomobject]@{
    installDir     = $InstallDir
    mysqld         = (Test-Path (Join-Path $InstallDir 'bin\mysqld.exe'))
    portOpen       = (Test-PortOpen $effective)
    port           = $effective
    rememberedPort = $remembered
    ownPort        = (Test-OwnMysqlPort $InstallDir $effective)
    pids           = ((Get-MysqldPids $InstallDir) -join ',')
  } | Format-List
}

function Set-ScadaMysqlEnv([int]$PortNum, [string]$Password, [string]$DbName, [string]$InstallDir) {
  $env:MYSQL_HOST = '127.0.0.1'
  $env:MYSQL_PORT = "$PortNum"
  $env:MYSQL_USER = 'root'
  $env:MYSQL_PASSWORD = $Password
  $env:MYSQL_DATABASE = $DbName
  $env:MYSQL_FALLBACK_FILE = 'false'
  $env:SCADA_MYSQL_HOME = $InstallDir
  Write-Host "env MYSQL=$($env:MYSQL_HOST):$($env:MYSQL_PORT) SCADA_MYSQL_HOME=$InstallDir"
}

$installDir = Get-MysqlInstallDir
New-Item -ItemType Directory -Path $installDir -Force | Out-Null
$installDir = [IO.Path]::GetFullPath($installDir)

switch ($Action) {
  { $_ -in 'Ensure', 'Start' } {
    $actual = Ensure-MariaDB -InstallDir $installDir -PortNum $Port -Password $RootPassword -DbName $Database -Ver $Version
    Set-ScadaMysqlEnv -PortNum $actual -Password $RootPassword -DbName $Database -InstallDir $installDir
  }
  'Stop' { Stop-MariaDBInstance -InstallDir $installDir }
  'Status' { Show-MysqlStatus -InstallDir $installDir -PortNum $Port }
  'Env' {
    $p = Read-RuntimePort $installDir
    if (-not $p) { $p = $Port }
    Set-ScadaMysqlEnv -PortNum $p -Password $RootPassword -DbName $Database -InstallDir $installDir
  }
}
