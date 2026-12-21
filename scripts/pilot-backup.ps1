# Pilot cloud backup and restore for Option 1 (cloud on this PC). Plain-words guide: docs/ops/PILOT_CLOUD.md.
#   Backup:  powershell -NoProfile -ExecutionPolicy Bypass -File scripts\pilot-backup.ps1 [-Keep 28]
#   Restore: powershell -NoProfile -ExecutionPolicy Bypass -File scripts\pilot-backup.ps1 -RestoreFrom <backup folder>
# The cloud is stopped for a few seconds (CLOUD_DATA_DIR\maintenance.lock) so the database copy is consistent; the
# supervisor (scripts\pilot-run.ps1) starts it again once the lock is gone. A backup holds the PGlite database, the
# lease-signing key, the TLS files (including the CA's private key) and the seed state: keep backups private.
param(
  [string] $PilotHome = (Join-Path $env:USERPROFILE 'MetaListerPilot'),
  [ValidateRange(1, 1000)][int] $Keep = 28,
  [string] $RestoreFrom = '',
  [int] $StopTimeoutSeconds = 60
)
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'pilot-env.ps1') -PilotHome $PilotHome

$data = $PilotPaths.Data
$lock = Join-Path $data 'maintenance.lock'
$pidFile = Join-Path $data 'cloud.pid'
$stamp = (Get-Date).ToString('yyyyMMdd-HHmmss-fff')

function Test-PilotBackup([string] $Dir) {
  return (Test-Path -LiteralPath (Join-Path $Dir 'pglite\PG_VERSION')) -and (Test-Path -LiteralPath (Join-Path $Dir 'lease-signing-key.json'))
}

# Lock first, pid second (src/cloud/main.ts writes its pid first and checks the lock second), so a cloud that is just
# starting can never open the database while we copy it. Returns whether a cloud was running. Get-PilotProcess
# (pilot-env.ps1) ignores an empty cloud.pid and one whose number Windows has given to another process.
function Stop-CloudForMaintenance([string] $Why) {
  if (Test-Path -LiteralPath $lock) { throw "$lock already exists: another backup or restore is running. If none is, delete that file and try again." }
  Set-Content -LiteralPath $lock -Value "$Why $stamp" -Encoding ascii
  $cloud = Get-PilotProcess $pidFile
  if ($cloud -and -not $cloud.WaitForExit($StopTimeoutSeconds * 1000)) {
    Remove-Item -LiteralPath $lock -Force
    throw "The cloud (pid $($cloud.Id)) did not stop within $StopTimeoutSeconds seconds. Nothing was changed."
  }
  Remove-Item -LiteralPath $pidFile -Force -ErrorAction SilentlyContinue # left behind by a crash, if any
  return [bool]$cloud
}

if ($RestoreFrom) {
  $source = (Resolve-Path -LiteralPath $RestoreFrom).Path
  if (-not (Test-PilotBackup $source)) { throw "$source does not look like a pilot backup (pglite\PG_VERSION or lease-signing-key.json is missing)." }
  New-Item -ItemType Directory -Force -Path $data | Out-Null
  $aside = Join-Path $PilotPaths.Home "cloud-replaced-$stamp"
  $wasRunning = Stop-CloudForMaintenance 'restore'
  try {
    New-Item -ItemType Directory -Force -Path $aside | Out-Null
    # The lock stays in place the whole time, so nothing can start on a half-restored folder.
    Get-ChildItem -LiteralPath $data -Force | Where-Object { $_.Name -ne 'maintenance.lock' } | Move-Item -Destination $aside
    Get-ChildItem -LiteralPath $source -Force | Where-Object { $_.Name -ne 'backup-info.json' } | Copy-Item -Destination $data -Recurse -Force
  } catch {
    Get-ChildItem -LiteralPath $data -Force | Where-Object { $_.Name -ne 'maintenance.lock' } | Remove-Item -Recurse -Force
    Get-ChildItem -LiteralPath $aside -Force | Move-Item -Destination $data
    Remove-Item -LiteralPath $lock -Force -ErrorAction SilentlyContinue
    throw
  }
  Remove-Item -LiteralPath $lock -Force
  Write-Host "Restored $source into $data. The data it replaced is in $aside."
  if ($wasRunning) { Write-Host 'The supervisor starts the cloud again within a few seconds.' }
  Write-Host 'Next: node --import tsx scripts/pilot-demo.ts status, then reconcile any UNKNOWN job before new work.'
  exit 0
}

if (-not (Test-Path -LiteralPath (Join-Path $data 'pglite\PG_VERSION'))) { throw "No pilot database in $data (pglite\PG_VERSION is missing)." }
New-Item -ItemType Directory -Force -Path $PilotPaths.Backups | Out-Null
$target = Join-Path $PilotPaths.Backups "cloud-$stamp"
$started = Get-Date
$wasRunning = Stop-CloudForMaintenance 'backup'
try {
  New-Item -ItemType Directory -Path $target | Out-Null
  Get-ChildItem -LiteralPath $data -Force | Where-Object { $_.Name -notin @('maintenance.lock', 'cloud.pid') } | Copy-Item -Destination $target -Recurse -Force
  if (-not (Test-PilotBackup $target)) { throw "The copy in $target is incomplete." }
  $files = @(Get-ChildItem -LiteralPath $target -Recurse -File -Force)
  $bytes = ($files | Measure-Object -Property Length -Sum).Sum
  [ordered]@{ created_at = $started.ToString('o'); source = $data; files = $files.Count; bytes = $bytes; cloud_was_running = $wasRunning } |
    ConvertTo-Json | Set-Content -LiteralPath (Join-Path $target 'backup-info.json') -Encoding UTF8
} catch {
  Remove-Item -LiteralPath $target -Recurse -Force -ErrorAction SilentlyContinue
  throw
} finally {
  Remove-Item -LiteralPath $lock -Force -ErrorAction SilentlyContinue
}
$stoppedFor = [int]((Get-Date) - $started).TotalSeconds
Get-ChildItem -LiteralPath $PilotPaths.Backups -Directory -Filter 'cloud-*' | Sort-Object Name -Descending | Select-Object -Skip $Keep | ForEach-Object { Remove-Item -LiteralPath $_.FullName -Recurse -Force }
Write-Host "Backup written: $target ($($files.Count) files, $bytes bytes; the cloud was stopped for about $stoppedFor s)."
if ($wasRunning) { Write-Host 'The supervisor starts the cloud again within a few seconds. If you started the cloud by hand, start it again now.' }
