# Keeps one pilot service running on this PC (Option 1). It starts the service, checks its health every
# -HealthEverySeconds, restarts it when it exits or fails four checks in a row, and waits while a backup holds
# CLOUD_DATA_DIR\maintenance.lock.
#   powershell -NoProfile -ExecutionPolicy Bypass -File scripts\pilot-run.ps1 -Service cloud
#   powershell -NoProfile -ExecutionPolicy Bypass -File scripts\pilot-run.ps1 -Service testmarket
param(
  [Parameter(Mandatory = $true)][ValidateSet('cloud', 'testmarket')][string] $Service,
  [string] $PilotHome = (Join-Path $env:USERPROFILE 'MetaListerPilot'),
  [int] $MaxStarts = 0,
  [int] $HealthEverySeconds = 30
)
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'pilot-env.ps1') -PilotHome $PilotHome
# The pilot runs only the code in appDir (a pinned commit), never whatever a development folder holds right now.
# Refusals go straight to stderr: PowerShell's error display would wrap them at the console width.
$here = (Resolve-Path -LiteralPath (Split-Path -Parent $PSScriptRoot)).Path
if (-not (Test-Path -LiteralPath $PilotPaths.App)) {
  [Console]::Error.WriteLine("appDir $($PilotPaths.App) does not exist. Make it as described in docs/ops/PILOT_CLOUD.md, Step 0.")
  exit 1
}
if ((Resolve-Path -LiteralPath $PilotPaths.App).Path -ne $here) {
  [Console]::Error.WriteLine("This pilot runs its code from $($PilotPaths.App) (appDir in pilot.json), not from $here. Start $(Join-Path $PilotPaths.App 'scripts\pilot-run.ps1') instead.")
  exit 1
}
New-Item -ItemType Directory -Force -Path $PilotPaths.Logs | Out-Null
$supervisorLog = Join-Path $PilotPaths.Logs "$Service-supervisor.log"
$pidFile = Join-Path $PilotPaths.Logs "$Service.pid"
$cloudPidFile = Join-Path $PilotPaths.Data 'cloud.pid'
$lockFile = Join-Path $PilotPaths.Data 'maintenance.lock'
$node = (Get-Command node -ErrorAction Stop).Source

function Write-Log([string] $Message) {
  $line = "$(Get-Date -Format o) [$Service] $Message"
  Add-Content -LiteralPath $supervisorLog -Value $line -Encoding UTF8
  Write-Host $line
}

if ($Service -eq 'cloud') {
  $entry = 'src/cloud/main.ts'
  $healthUrl = "$($env:PILOT_CLOUD_URL)/healthz"
} else {
  if (-not $env:TESTMARKET_CONTROL_TOKEN) { throw "Missing $($PilotPaths.TokenFile). Create it as described in docs/ops/PILOT_CLOUD.md, step 2." }
  $entry = 'src/testmarket/main.ts'
  $healthUrl = "$($env:TESTMARKET_URL)/login"
}
# Health check through Node's fetch, so HTTPS trust is the same as the worker's (NODE_EXTRA_CA_CERTS).
$healthJs = 'fetch(process.argv[1],{signal:AbortSignal.timeout(5000)}).then(r=>process.exit(r.status===200?0:1),()=>process.exit(1))'

function Test-Healthy {
  $ErrorActionPreference = 'Continue'
  & $node -e $healthJs $healthUrl 2>&1 | Out-Null
  return ($LASTEXITCODE -eq 0)
}

# The commit the pilot runs, for the log (and so for the evidence).
function Get-CodeVersion {
  $ErrorActionPreference = 'Continue'
  $commit = & git -C $PilotPaths.App rev-parse --short HEAD 2>$null
  if ($LASTEXITCODE -eq 0 -and $commit) { return [string]$commit }
  return 'unknown'
}

Get-ChildItem -LiteralPath $PilotPaths.Logs -Filter "$Service-*.log" | Where-Object { $_.LastWriteTime -lt (Get-Date).AddDays(-14) } | Remove-Item -Force

$starts = 0
$lockLogged = $false
$lockWarned = $false
while ($MaxStarts -eq 0 -or $starts -lt $MaxStarts) {
  # A service still running from before (for example after this supervisor was stopped) is watched, not started twice.
  # For the cloud that includes one that holds the data folder (cloud.pid). Reused numbers do not count (Get-PilotProcess).
  $proc = Get-PilotProcess $pidFile
  if (-not $proc -and $Service -eq 'cloud') { $proc = Get-PilotProcess $cloudPidFile }
  if ($proc) {
    Write-Log "watching the already running pid $($proc.Id)"
  } else {
    if ($Service -eq 'cloud') {
      $lock = Get-Item -LiteralPath $lockFile -ErrorAction SilentlyContinue
      if ($lock) {
        if (-not $lockLogged) { Write-Log "waiting: $lockFile exists (a backup or restore is running)"; $lockLogged = $true }
        $minutes = ((Get-Date) - $lock.LastWriteTime).TotalMinutes
        if (-not $lockWarned -and $minutes -ge 30) {
          Write-Log "WARNING: maintenance.lock is $([int]$minutes) minutes old. If no backup or restore is running, delete $lockFile."
          $lockWarned = $true
        }
        Start-Sleep -Seconds 2
        continue
      }
      $lockLogged = $false
      $lockWarned = $false
      if (Test-Path -LiteralPath $cloudPidFile) {
        Remove-Item -LiteralPath $cloudPidFile -Force
        Write-Log 'removed a stale cloud.pid (its cloud is gone: a forced stop, a crash or a power cut)'
      }
    }
    $stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
    $out = Join-Path $PilotPaths.Logs "$Service-$stamp.out.log"
    $err = Join-Path $PilotPaths.Logs "$Service-$stamp.err.log"
    $proc = Start-Process -FilePath $node -ArgumentList @('--disable-warning=ExperimentalWarning', '--import', 'tsx', $entry) -WorkingDirectory $PilotPaths.App -RedirectStandardOutput $out -RedirectStandardError $err -NoNewWindow -PassThru
    $null = $proc.Handle # keeps ExitCode readable after the process ends (Windows PowerShell 5.1)
    Set-Content -LiteralPath $pidFile -Value $proc.Id -Encoding ascii
    Write-Log "started pid $($proc.Id) (code $(Get-CodeVersion)); output in $out and $err"
  }
  $starts++
  $failures = 0
  while (-not $proc.HasExited) {
    Start-Sleep -Seconds $HealthEverySeconds
    if ($proc.HasExited) { break }
    if (Test-Healthy) { $failures = 0 } else { $failures++; Write-Log "health check failed ($failures of 4): $healthUrl" }
    if ($failures -ge 4) { Write-Log 'not answering; restarting it'; Stop-Process -Id $proc.Id -Force; break }
  }
  $proc.WaitForExit()
  $code = 'unknown'
  try { $code = $proc.ExitCode } catch { $code = 'unknown' }
  $meaning = switch ("$code") {
    '2' { ': its settings are wrong; the reason is in its .err.log (named in the "started" line above)' }
    '3' { ': a backup or restore started' }
    '4' { ': another cloud is using the data folder' }
    default { '' }
  }
  Write-Log "exited with code $code$meaning"
  if ($Service -eq 'testmarket') { Write-Log 'testmarket keeps its data in memory: run scripts/pilot-seed.ts again, then sign the test accounts in again.' }
  # Wrong settings or a folder held by another cloud do not fix themselves within seconds: retry slowly.
  $delay = if ("$code" -eq '2' -or "$code" -eq '4') { 60 } else { 5 }
  if ($delay -gt 5) { Write-Log "next start in $delay s" }
  Start-Sleep -Seconds $delay
}
Write-Log "stopping after $starts starts (-MaxStarts $MaxStarts)"
