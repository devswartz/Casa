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
  * Before each start it runs `node src\deps.mjs ensure`: runner\node_modules
    must be a junction to a complete install (runner\.deps\<lockhash>-<id>)
    of the current package-lock.json. If it is not, a new install is built by
    `npm ci --omit=dev` in a fresh directory and the junction repointed; an
    old-layout plain node_modules directory is moved aside (nothing runs from
    it now: the old runner is stopped). npm never runs inside the live
    node_modules: on 2026-12-09 an in-place `npm ci` died on EPERM at a
    running claude.exe after emptying most of it. If ensure fails, the runner
    starts on what is there and the [deps] lines in the log say why;
    repair-node-modules.ps1 rebuilds by hand.
  * At its own start it stops any runner left from before (a node.exe running
    main.mjs with --config or casa-runner in its command line), so a restart
    of the task, or the switch from an older task, never leaves two runners
    fighting over one casa connection.
  * One supervisor per logon session (a named mutex): a second copy exits.
    The task also launches it every 5 minutes; those launches are the restart
    path after an outside kill, and exit here (or are ignored by Task
    Scheduler) while a supervisor lives.
  * Heartbeat: a `supervisor: heartbeat` line every minute (HeartbeatSec), also
    stamped into heartbeat.txt, written from a separate runspace so it keeps
    beating while node runs. At start the supervisor logs the last stamp of the
    supervisor before it and the task's last result (0xC000013A = killed from
    outside), which pins the time of death to within a minute.
  * Stopping the task stops the runner. The task runs this script inside
    `conhost.exe --headless` (install-task.ps1), and Stop-ScheduledTask ends
    only that conhost: this powershell and node lived on, on the old code
    (Work PC, 2026-12-04). So the heartbeat runspace also watches the conhost
    it was started under, every 5 s; when it is gone, the supervisor stops
    node and exits. The task's 5-minute trigger starts it again unless the
    task is disabled, as before.

  Logs: runner.log, rotated at -MaxLogMB into runner.log.1 ... runner.log.N.
#>
[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)][string]$Config,
  [string]$Node = '',
  [string]$LogDir = (Join-Path $env:LOCALAPPDATA 'casa-runner'),
  [int]$MaxLogMB = 5,
  [int]$KeepLogs = 5,
  [int]$HeartbeatSec = 60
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
# The runner appends fatal errors (uncaught exception, unhandled rejection) straight to this file (src/crash.mjs).
$env:CASA_RUNNER_LOG = $Log

# The runner's last stderr lines, kept for the "exited N" record (see the main loop).
$script:errTail = New-Object System.Collections.Generic.Queue[string]
$ErrTailLines = 40

# A native command's stderr arrives as ErrorRecords under 2>&1: log their text, skip blank lines.
function Write-Out($item, [string]$prefix = '', [switch]$Tail) {
  $isErr = $item -is [System.Management.Automation.ErrorRecord]
  $t = if ($isErr) { $item.Exception.Message } else { "$item" }
  if ($t -and $t.Trim()) {
    Write-Log ($prefix + $t)
    if ($Tail -and $isErr) { $script:errTail.Enqueue($t); while ($script:errTail.Count -gt $ErrTailLines) { [void]$script:errTail.Dequeue() } }
  }
}

# The heartbeat runspace and node (src/crash.mjs) append to the same file: a
# write that meets one of them is retried, not silently dropped.
function Write-Log([string]$text) {
  $line = '{0} {1}' -f (Get-Date -Format 'yyyy-MM-ddTHH:mm:ss.fffzzz'), $text
  for ($try = 1; $try -le 5; $try++) {
    try { Add-Content -LiteralPath $Log -Value $line -Encoding UTF8 -ErrorAction Stop; break } catch { Start-Sleep -Milliseconds (20 * $try) }
  }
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

# Read the previous supervisor's last heartbeat BEFORE the mutex check, but log
# only once we know we are the supervisor (a 5-minute launch that loses the
# mutex must neither log nor overwrite the stamp).
$HeartbeatFile = Join-Path $LogDir 'heartbeat.txt'
$prevBeat = $null
try { if (Test-Path -LiteralPath $HeartbeatFile) { $prevBeat = (Get-Content -LiteralPath $HeartbeatFile -Raw).Trim() } } catch { }

# One supervisor per logon session.
$created = $false
$script:mutex = [System.Threading.Mutex]::new($true, 'Local\casa-runner-supervisor', [ref]$created)
if (-not $created) { exit 0 }   # the 5-minute launch while one lives: silent, or the log fills with noise

if (-not $Node) {
  $cmd = Get-Command node.exe -ErrorAction SilentlyContinue
  if (-not $cmd) { Write-Log 'supervisor: node.exe is not on PATH; pass -Node <path>. Exiting.'; exit 1 }
  $Node = $cmd.Source
}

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
  # src/deps.mjs runs npm itself (npm.cmd beside this node), only ever in a new install directory.
  $nodeDir = Split-Path -Parent $Node
  if ($nodeDir -and -not (($env:Path -split ';') -contains $nodeDir)) { $env:Path = $nodeDir + ';' + $env:Path }
  try {
    & $Node (Join-Path $RunnerDir 'src\deps.mjs') ensure 2>&1 | ForEach-Object { Write-Out $_ }
    if ($LASTEXITCODE -ne 0) { Write-Log ("supervisor: dependency check exited {0}; starting the runner on what is there (see the [deps] lines; runner\windows\repair-node-modules.ps1 rebuilds them)" -f $LASTEXITCODE) }
  } catch {
    Write-Log ("supervisor: dependency check could not run: {0}" -f $_)
  }
}

# After a non-zero exit: the runner's last stderr lines, and whether node
# itself logged the exit. src/crash.mjs writes "[runner] process exit: code N"
# for EVERY in-process exit (process.exit, a fatal JS error); without it the
# process was ended from outside: TerminateProcess (taskkill /F, or a Node/
# libuv process.kill(), both of which leave exit code 1; Stop-Process leaves
# -1), endpoint security, or a crash in native code.
function Write-ExitRecord([int]$code) {
  if ($script:errTail.Count) {
    Write-Log ("supervisor: the runner's last {0} stderr line(s) before it exited {1}:" -f $script:errTail.Count, $code)
    foreach ($l in $script:errTail) { Write-Log ("supervisor:   | {0}" -f $l) }
  } else { Write-Log ("supervisor: the runner wrote nothing to stderr before it exited {0}" -f $code) }
  $own = $false
  try {
    $tail = @(Get-Content -LiteralPath $Log -Tail 500 -ErrorAction Stop)
    for ($i = $tail.Count - 1; $i -ge 0; $i--) {
      if ($tail[$i] -match 'supervisor: starting the runner') { break }
      if ($tail[$i] -match '\[runner\] process exit: code') { $own = $true; break }
    }
  } catch { }
  if (-not $own) {
    Write-Log ("supervisor: the runner did NOT log its own exit: it was ended from outside the process (TerminateProcess: taskkill /F or a Node process.kill() exit 1; endpoint security; or a native crash), not by a JavaScript error")
  }
}

Write-Log ("supervisor: up (pid {0}); runner {1}; config {2}; node {3}" -f $PID, $RunnerDir, $Config, $Node)
Write-Log ("supervisor: previous supervisor's last heartbeat: {0}" -f $(if ($prevBeat) { $prevBeat } else { 'none recorded' }))
try {
  $ti = Get-ScheduledTaskInfo -TaskName 'casa-runner-supervisor' -ErrorAction Stop
  Write-Log ("supervisor: task info: last run {0:yyyy-MM-ddTHH:mm:ss}, last result 0x{1:X8} (0xC000013A = killed from outside; 0x41301 = a run in progress), next run {2:yyyy-MM-ddTHH:mm:ss}" -f $ti.LastRunTime, [uint32]$ti.LastTaskResult, $ti.NextRunTime)
} catch { Write-Log ("supervisor: task info unavailable: {0}" -f $_.Exception.Message) }
# The console host the task started this under (see "Stopping the task" above):
# its pid and start time (a reused pid is not mistaken for it). Only a conhost
# parent is watched; run by hand from a shell, nothing is.
$hostPid = 0; $hostStart = $null
try {
  $parent = (Get-CimInstance Win32_Process -Filter "ProcessId = $PID" -ErrorAction Stop).ParentProcessId
  $hp = Get-Process -Id $parent -ErrorAction Stop
  if ($hp.ProcessName -eq 'conhost') { $hostPid = $hp.Id; $hostStart = $hp.StartTime }
} catch { }
Write-Log ("supervisor: console host {0}" -f $(if ($hostPid) { "conhost pid $hostPid (stopping the task ends it, and then this supervisor)" } else { 'not conhost: not watched' }))
# Heartbeat from its own runspace: the main thread is blocked on node's output.
# Plain file appends, no shared state; dies with this process.
$script:hbPs = $null
try {
  $rs = [runspacefactory]::CreateRunspace(); $rs.Open()
  $script:hbPs = [powershell]::Create(); $script:hbPs.Runspace = $rs
  [void]$script:hbPs.AddScript({
    param($Log, $Stamp, $Sec, $SupPid, $HostPid, $HostStart)
    $next = [datetime]::MinValue
    while ($true) {
      if ($HostPid) {
        $alive = $false
        try { $h = Get-Process -Id $HostPid -ErrorAction Stop; $alive = ($h.StartTime -eq $HostStart) } catch { }
        if (-not $alive) {
          $now = Get-Date -Format 'yyyy-MM-ddTHH:mm:ss.fffzzz'
          try { Add-Content -LiteralPath $Log -Value ('{0} supervisor: its console host (conhost pid {1}) ended: the task was stopped. Stopping the runner and exiting.' -f $now, $HostPid) -Encoding UTF8 } catch { }
          Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" -ErrorAction SilentlyContinue |
            Where-Object { $_.ParentProcessId -eq $SupPid -and $_.CommandLine -match 'main\.mjs' } |
            ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
          Stop-Process -Id $SupPid -Force
          return
        }
      }
      if ((Get-Date) -ge $next) {
        $now = Get-Date -Format 'yyyy-MM-ddTHH:mm:ss.fffzzz'
        for ($try = 1; $try -le 5; $try++) {
          try { Add-Content -LiteralPath $Log -Value ('{0} supervisor: heartbeat (pid {1})' -f $now, $SupPid) -Encoding UTF8 -ErrorAction Stop; break } catch { Start-Sleep -Milliseconds (20 * $try) }
        }
        try { Set-Content -LiteralPath $Stamp -Value $now -Encoding UTF8 } catch { }
        $next = (Get-Date).AddSeconds($Sec)
      }
      Start-Sleep -Seconds 5
    }
  }).AddArgument($Log).AddArgument($HeartbeatFile).AddArgument($HeartbeatSec).AddArgument($PID).AddArgument($hostPid).AddArgument($hostStart)
  [void]$script:hbPs.BeginInvoke()
} catch { Write-Log ("supervisor: heartbeat could not start: {0}" -f $_.Exception.Message) }
Stop-OldRunners
$quick = 0
while ($true) {
  Invoke-Rotate
  Install-DepsIfStale
  $t0 = Get-Date
  Write-Log 'supervisor: starting the runner'
  Push-Location -LiteralPath $RunnerDir
  try {
    $script:errTail.Clear()
    & $Node $Entry --config $Config 2>&1 | ForEach-Object { Write-Out $_ -Tail }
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
    if ($code -ne 0) { Write-ExitRecord $code }
  }
  Start-Sleep -Seconds $delay
}
