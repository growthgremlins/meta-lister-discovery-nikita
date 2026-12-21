# Loads the pilot settings into THIS PowerShell window (Option 1: cloud and testmarket on this PC).
# Dot-source it from the root of this copy of the code (for the pilot: appDir, %USERPROFILE%\MetaListerPilot\app):
#   . .\scripts\pilot-env.ps1                     settings only
#   . .\scripts\pilot-env.ps1 -AskDemoPassword    also asks for the dealership admin password (for pilot-demo.ts)
#   . .\scripts\pilot-env.ps1 -AskPasswords       also asks for every password pilot-seed.ts needs
# Passwords are typed at a hidden prompt and live only in this window's memory: never in a file, never in history.
param(
  [string] $PilotHome = (Join-Path $env:USERPROFILE 'MetaListerPilot'),
  [switch] $AskPasswords,
  [switch] $AskDemoPassword
)

$configFile = Join-Path $PilotHome 'pilot.json'
if (-not (Test-Path -LiteralPath $configFile)) { throw "Missing $configFile. Create it as described in docs/ops/PILOT_CLOUD.md, step 2." }
$PilotConfig = Get-Content -Raw -LiteralPath $configFile | ConvertFrom-Json
if (-not $PilotConfig.lanIp) { throw "$configFile has no lanIp." }
$pilotCloudPort = if ($PilotConfig.cloudPort) { [int]$PilotConfig.cloudPort } else { 8443 }
$pilotTestmarketPort = if ($PilotConfig.testmarketPort) { [int]$PilotConfig.testmarketPort } else { 4100 }
$PilotPaths = [pscustomobject]@{
  Home      = $PilotHome
  # The code the pilot runs: appDir (the pilot's own pinned copy), or this script's copy when appDir is empty.
  App       = if ($PilotConfig.appDir) { [string]$PilotConfig.appDir } else { Split-Path -Parent $PSScriptRoot }
  Data      = Join-Path $PilotHome 'cloud'
  Tls       = Join-Path $PilotHome 'cloud\tls'
  Logs      = Join-Path $PilotHome 'logs'
  Backups   = if ($PilotConfig.backupDir) { [string]$PilotConfig.backupDir } else { Join-Path $PilotHome 'backups' }
  TokenFile = Join-Path $PilotHome 'secrets\testmarket-control-token.txt'
}

$env:CLOUD_DATA_DIR = $PilotPaths.Data
$env:CLOUD_HOST = [string]$PilotConfig.lanIp
$env:CLOUD_PORT = [string]$pilotCloudPort
$env:CLOUD_TLS_CERT_FILE = Join-Path $PilotPaths.Tls 'server.crt'
$env:CLOUD_TLS_KEY_FILE = Join-Path $PilotPaths.Tls 'server.key'
$env:TESTMARKET_HOST = [string]$PilotConfig.lanIp
$env:TESTMARKET_PORT = [string]$pilotTestmarketPort
$env:PILOT_CLOUD_URL = "https://$($PilotConfig.lanIp):$pilotCloudPort"
$env:TESTMARKET_URL = "http://$($PilotConfig.lanIp):$pilotTestmarketPort"
$env:PILOT_STATE_FILE = Join-Path $PilotPaths.Data 'pilot-seed.json'
$env:NODE_EXTRA_CA_CERTS = Join-Path $PilotPaths.Tls 'ca.crt'
if (Test-Path -LiteralPath $PilotPaths.TokenFile) { $env:TESTMARKET_CONTROL_TOKEN = (Get-Content -Raw -LiteralPath $PilotPaths.TokenFile).Trim() }
if ($PilotConfig.adminEmail) { $env:PILOT_ADMIN_EMAIL = [string]$PilotConfig.adminEmail }
if ($PilotConfig.tenantAdminEmail) { $env:PILOT_TENANT_ADMIN_EMAIL = [string]$PilotConfig.tenantAdminEmail }
if ($PilotConfig.operatorEmail) { $env:PILOT_OPERATOR_EMAIL = [string]$PilotConfig.operatorEmail }
if ($PilotConfig.testmarketUsers) { $env:PILOT_TESTMARKET_USERS = [string]$PilotConfig.testmarketUsers }
if ($PilotConfig.dealershipName) { $env:PILOT_DEALERSHIP_NAME = [string]$PilotConfig.dealershipName }
if ($PilotConfig.timezone) { $env:PILOT_TIMEZONE = [string]$PilotConfig.timezone }

function Read-PilotSecret([string] $Prompt) {
  $secure = Read-Host -Prompt $Prompt -AsSecureString
  return [System.Net.NetworkCredential]::new('', $secure).Password
}

# The running node process that wrote this pid file, or $null. Pid files outlive forced stops, crashes and power cuts,
# and Windows soon gives their numbers to other processes: a process that started after the file was written only
# reuses the number, so it is never treated as ours (never adopted, never killed).
function Get-PilotProcess([string] $PidFile) {
  if (-not (Test-Path -LiteralPath $PidFile)) { return $null }
  $file = Get-Item -LiteralPath $PidFile -ErrorAction SilentlyContinue
  $text = [string](Get-Content -Raw -LiteralPath $PidFile -ErrorAction SilentlyContinue)
  $id = 0
  if (-not $file -or -not [int]::TryParse($text.Trim(), [ref]$id) -or $id -le 0) { return $null }
  $p = Get-Process -Id $id -ErrorAction SilentlyContinue
  if (-not $p -or $p.ProcessName -ne 'node') { return $null }
  try { $started = $p.StartTime } catch { return $null }
  if ($started -gt $file.LastWriteTime.AddSeconds(2)) { return $null }
  return $p
}

if ($AskPasswords) {
  $env:PILOT_ADMIN_PASSWORD = Read-PilotSecret 'Platform admin password'
  $env:PILOT_TENANT_ADMIN_PASSWORD = Read-PilotSecret 'Dealership admin password (10 or more characters)'
  if ($env:PILOT_OPERATOR_EMAIL) { $env:PILOT_OPERATOR_PASSWORD = Read-PilotSecret 'Operator password (10 or more characters)' }
  $env:PILOT_TESTMARKET_PASSWORD = Read-PilotSecret 'testmarket TEST user password (10 or more characters, test app only)'
} elseif ($AskDemoPassword) {
  $env:PILOT_TENANT_ADMIN_PASSWORD = Read-PilotSecret 'Dealership admin password'
}
