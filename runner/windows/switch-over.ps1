<#
.SYNOPSIS
  Moves the Work PC from its old runner to the supervised one, from OUTSIDE
  the session that asks for it. Used once, by BOOTSTRAP.md step 4.

.DESCRIPTION
  With -Schedule it only registers itself as a one-shot Task Scheduler task,
  starting in -InSec seconds, and returns. That task runs in its own process
  tree, not in the casa session that asked for it, so it survives that session
  ending, which happens as soon as the old runner stops.

  The task itself then:
    1. starts the supervisor task (install-task.ps1 registered it). The
       supervisor stops the old runner, brings node_modules up to date (deps.mjs ensure),
       and starts the new runner;
    2. after -CheckAfterSec, looks for the supervisor. If it never came up
       (for example a policy that will not run the script), it disables the
       supervisor task and re-enables and starts the old task(s) that
       install-task.ps1 disabled, so the machine is not left without a
       runner. Either way it says so in switch-over.log;
    3. removes its own one-shot task.
  Log: %LOCALAPPDATA%\casa-runner\switch-over.log
#>
[CmdletBinding()]
param(
  [switch]$Schedule,
  [int]$InSec = 20,
  [string]$TaskName = 'casa-runner-supervisor',
  [int]$CheckAfterSec = 120
)
Set-StrictMode -Version 2

# A task action's command text. Not every action is an exec action (COM-handler
# actions have no Execute/Arguments/WorkingDirectory), and under strict mode
# reading a missing property throws, so read only the ones that exist.
# Found on the Work PC on 2026-12-01: the old scan died on another task's action.
function Get-ActionText($a) {
  (@('Execute', 'Arguments', 'WorkingDirectory') | ForEach-Object { $p = $a.PSObject.Properties[$_]; if ($p -and $p.Value) { [string]$p.Value } }) -join ' '
}
$Self = 'casa-runner-switch-over'
$LogDir = Join-Path $env:LOCALAPPDATA 'casa-runner'
New-Item -ItemType Directory -Force -Path $LogDir | Out-Null
$Log = Join-Path $LogDir 'switch-over.log'
function Say([string]$m) {
  $line = '{0} {1}' -f (Get-Date -Format 'yyyy-MM-ddTHH:mm:sszzz'), $m
  try { Add-Content -LiteralPath $Log -Value $line -Encoding UTF8 } catch { }
  Write-Host $line
}

if ($Schedule) {
  $ErrorActionPreference = 'Stop'
  if (-not (Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue)) { throw "task '$TaskName' is not registered; run install-task.ps1 first" }
  $me = [System.Security.Principal.WindowsIdentity]::GetCurrent()
  if ($me.IsSystem) { throw 'run this as Devon, not as SYSTEM' }
  $argList = '-NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -File "{0}" -TaskName "{1}" -CheckAfterSec {2}' -f $PSCommandPath, $TaskName, $CheckAfterSec
  $action = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument $argList -WorkingDirectory $PSScriptRoot
  $trigger = New-ScheduledTaskTrigger -Once -At ((Get-Date).AddSeconds($InSec))
  $principal = New-ScheduledTaskPrincipal -UserId $me.Name -LogonType Interactive -RunLevel Limited
  $settings = New-ScheduledTaskSettingsSet -Hidden -ExecutionTimeLimit (New-TimeSpan -Minutes 20) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable
  Register-ScheduledTask -TaskName $Self -Action $action -Trigger $trigger -Principal $principal -Settings $settings -Force | Out-Null
  Say "scheduled: '$Self' starts '$TaskName' in $InSec s. The runner this session runs on stops shortly after; check casa's Machines section, or $Log."
  exit 0
}

$ErrorActionPreference = 'Continue'
$oldMatch = 'casa-runner|main\.mjs'
Say "switch-over: starting '$TaskName'"
try { Start-ScheduledTask -TaskName $TaskName -ErrorAction Stop } catch { Say "could not start '$TaskName': $_" }
Start-Sleep -Seconds $CheckAfterSec

$sup = @(Get-CimInstance Win32_Process -Filter "Name = 'powershell.exe'" -ErrorAction SilentlyContinue | Where-Object { $_.CommandLine -match 'casa-runner\.ps1' })
$node = @(Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" -ErrorAction SilentlyContinue | Where-Object { $_.CommandLine -match 'main\.mjs' })
if ($sup.Count) {
  $pids = (@($node | ForEach-Object { $_.ProcessId }) -join ', ')
  if (-not $pids) { $pids = 'none yet (npm ci may still be running)' }
  Say ("ok: supervisor pid {0}; runner node pid(s): {1}" -f $sup[0].ProcessId, $pids)
} else {
  Say "FAILED: no supervisor after $CheckAfterSec s. Disabling '$TaskName' and putting the old task back."
  try { Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue; Disable-ScheduledTask -TaskName $TaskName -ErrorAction Stop | Out-Null } catch { Say "could not disable '$TaskName': $_" }
  $old = @(Get-ScheduledTask -ErrorAction SilentlyContinue | Where-Object {
    $_.TaskName -ne $TaskName -and $_.TaskName -ne $Self -and $_.State -eq 'Disabled' -and
    @($_.Actions | Where-Object { (Get-ActionText $_) -match $oldMatch }).Count -gt 0 })
  foreach ($o in $old) {
    try {
      Enable-ScheduledTask -TaskName $o.TaskName -TaskPath $o.TaskPath -ErrorAction Stop | Out-Null
      Start-ScheduledTask -TaskName $o.TaskName -TaskPath $o.TaskPath -ErrorAction Stop
      Say "re-enabled and started the old task $($o.TaskPath)$($o.TaskName)"
    } catch { Say "could not restore $($o.TaskPath)$($o.TaskName): $_" }
  }
  if (-not $old.Count) { Say 'no disabled old task to put back. If no runner is running, this machine is offline in casa until someone is at it.' }
}
Unregister-ScheduledTask -TaskName $Self -Confirm:$false -ErrorAction SilentlyContinue
