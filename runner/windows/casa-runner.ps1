<#
.SYNOPSIS
  casa-runner's supervisor on Windows: starts node, starts it again whenever
  it exits, and logs to a rotating file under %LOCALAPPDATA%\casa-runner\.

.DESCRIPTION
  Registered by install-task.ps1 as a hidden Task Scheduler task that runs at
  logon with Devon's own rights. It does what systemd's Restart=always does
  for CT105:

  * Exit 42 (EXIT_UPDATED, runner/src/update.mjs: casa's Update button
    succeeded) restarts at once on the new code. Any other exit restarts
    after a backoff: 5 s, doubling while the runner keeps dying within a
    minute, capped at 5 min.
  * Before each start, if runner\node_modules is missing or older than
    runner\package-lock.json, it runs `npm ci --omit=dev` first. That is what
    makes the first (bootstrap) update safe: it installs only after the old
    runner, and the claude.exe its sessions run from node_modules, are gone.
    Windows will not delete a running .exe.
  * At its own start it stops any runner left from before (a node.exe running
    main.mjs with --config or casa-runner in its command line), so a restart
    of the task, or the switch from an older task, never leaves two runners
    fighting over one casa connection.
  * One supervisor per logon session (a named mutex): a second copy exits.

  Logs: runner.log, rotated at -MaxLogMB into runner.log.1 ... runner.log.N.
#>
[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)][string]$Config,
  [string]$Node = '',
  [string]$LogDir = (Join-Path $env:LOCALAPPDATA 'casa-runner'),
  [int]$MaxLogMB = 5,
  [int]$KeepLogs = 5
)
Set-StrictMode -Version 2
$ErrorActionPreference = 'Continue'
try { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8 } catch { }

$ExitUpdated = 42
$RunnerDir = Split-Path -Parent $PSScriptRoot          # ...\casa-runner\runner
$Entry = Join-Path $RunnerDir 'src\main.mjs'
New-Item -ItemType Directory -Force -Path $LogDir | Out-Null
$Log = Join-Path $LogDir 'runner.log'
$script:lines = 0

# A native command's stderr arrives as ErrorRecords under 2>&1: log their text, skip blank lines.
function Write-Out($item, [string]$prefix = '') {
  $t = if ($item -is [System.Management.Automation.ErrorRecord]) { $item.Exception.Message } else { "$item" }
  if ($t -and $t.Trim()) { Write-Log ($prefix + $t) }
}

function Write-Log([string]$text) {
  try { Add-Content -LiteralPath $Log -Value ('{0} {1}' -f (Get-Date -Format 'yyyy-MM-ddTHH:mm:ss.fffzzz'), $text) -Encoding UTF8 } catch { }
  $script:lines++
  if ($script:lines % 200 -eq 0) { Invoke-Rotate }
}

function Invoke-Rotate {
  try {
    if (-not (Test-Path -LiteralPath $Log)) { return }
    if ((Get-Item -LiteralPath $Log -Force).Length -lt ($MaxLogMB * 1MB)) { return }
    $last = "$Log.$KeepLogs"
    if (Test-Path -LiteralPath $last) { Remove-Item -LiteralPath $last -Force }
    for ($i = $KeepLogs - 1; $i -ge 1; $i--) {
      if (Test-Path -LiteralPath "$Log.$i") { Move-Item -LiteralPath "$Log.$i" -Destination "$Log.$($i + 1)" -Force }
    }
    Move-Item -LiteralPath $Log -Destination "$Log.1" -Force
  } catch { }
}

# One supervisor per logon session.
$created = $false
$script:mutex = [System.Threading.Mutex]::new($true, 'Local\casa-runner-supervisor', [ref]$created)
if (-not $created) { Write-Log 'supervisor: another supervisor already runs in this session; exiting'; exit 0 }

if (-not $Node) {
  $cmd = Get-Command node.exe -ErrorAction SilentlyContinue
  if (-not $cmd) { Write-Log 'supervisor: node.exe is not on PATH; pass -Node <path>. Exiting.'; exit 1 }
  $Node = $cmd.Source
}
$Npm = Join-Path (Split-Path -Parent $Node) 'npm.cmd'
if (-not (Test-Path -LiteralPath $Npm)) { $Npm = 'npm.cmd' }

function Stop-OldRunners {
  $procs = @(Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" -ErrorAction SilentlyContinue |
    Where-Object { $_.CommandLine -and $_.CommandLine -match 'main\.mjs' -and $_.CommandLine -match '--config|casa-runner' })
  foreach ($p in $procs) {
    Write-Log ("supervisor: stopping a runner left from before: pid {0}: {1}" -f $p.ProcessId, $p.CommandLine)
    Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue
  }
  if ($procs.Count) { Start-Sleep -Seconds 3 }   # let its claude.exe children exit and release node_modules
}

function Install-DepsIfStale {
  $lock = Join-Path $RunnerDir 'package-lock.json'
  $stamp = Join-Path $RunnerDir 'node_modules\.package-lock.json'   # npm writes it at every install
  if ((Test-Path -LiteralPath $stamp) -and ((Get-Item -LiteralPath $stamp -Force).LastWriteTimeUtc -ge (Get-Item -LiteralPath $lock -Force).LastWriteTimeUtc)) { return }
  Write-Log 'supervisor: node_modules is missing or older than package-lock.json: npm ci --omit=dev'
  Push-Location -LiteralPath $RunnerDir
  try {
    & $Npm ci --omit=dev --no-audit --no-fund 2>&1 | ForEach-Object { Write-Out $_ '[npm] ' }
    Write-Log ("supervisor: npm ci exited {0}" -f $LASTEXITCODE)
  } catch {
    Write-Log ("supervisor: npm ci could not run: {0}" -f $_)
  } finally { Pop-Location }
}

Write-Log ("supervisor: up (pid {0}); runner {1}; config {2}; node {3}" -f $PID, $RunnerDir, $Config, $Node)
Stop-OldRunners
$quick = 0
while ($true) {
  Invoke-Rotate
  Install-DepsIfStale
  $t0 = Get-Date
  Write-Log 'supervisor: starting the runner'
  Push-Location -LiteralPath $RunnerDir
  try {
    & $Node $Entry --config $Config 2>&1 | ForEach-Object { Write-Out $_ }
    $code = $LASTEXITCODE
  } catch {
    Write-Log ("supervisor: could not start node: {0}" -f $_)
    $code = -1
  } finally { Pop-Location }
  $ran = [int]((Get-Date) - $t0).TotalSeconds
  if ($code -eq $ExitUpdated) {
    $quick = 0; $delay = 1
    Write-Log 'supervisor: the runner updated itself (exit 42); starting the new code'
  } else {
    if ($ran -lt 60) { $quick++ } else { $quick = 0 }
    $delay = [int][Math]::Min(300, 5 * [Math]::Pow(2, [Math]::Max(0, $quick - 1)))
    Write-Log ("supervisor: the runner exited {0} after {1}s; starting it again in {2}s" -f $code, $ran, $delay)
  }
  Start-Sleep -Seconds $delay
}
