<#
.SYNOPSIS
  (Re)registers the Task Scheduler task that runs casa-runner.ps1 at logon and every 5 minutes.

.DESCRIPTION
  The task: at Devon's logon AND every 5 minutes after (so a supervisor killed
  from outside is started again within 5 minutes; while it lives the extra
  launches do nothing), hidden, his own rights (Interactive, Limited;
  never SYSTEM, so mapped drives such as R: and his git credentials work), no
  execution time limit, restarted by Task Scheduler if the supervisor itself
  dies, one instance at a time. Safe to run again: it replaces its own task.

  Older casa-runner tasks (any other task whose action mentions casa-runner
  or main.mjs, plus any named in -ReplaceTask) are removed, or only DISABLED
  while they are still running. Disabling leaves the running runner alone,
  so this script never cuts off the session that runs it. Run it again
  later to remove them.

  It does not start anything unless -Start is given. Starting the new task
  stops the old runner (casa-runner.ps1 does that at its start), so a session
  running on that runner ends: see BOOTSTRAP.md.

.EXAMPLE
  powershell -NoProfile -ExecutionPolicy Bypass -File C:\casa-runner\runner\windows\install-task.ps1 -Config C:\Users\Devon\.config\casa-runner\config.jsonc
#>
[CmdletBinding()]
param(
  [string]$Config = '',
  [string]$TaskName = 'casa-runner-supervisor',
  [string]$Node = '',
  [string[]]$ReplaceTask = @(),
  [switch]$Start
)
Set-StrictMode -Version 2

# A task action's command text. Not every action is an exec action (COM-handler
# actions have no Execute/Arguments/WorkingDirectory), and under strict mode
# reading a missing property throws, so read only the ones that exist.
# Found on the Work PC on 2026-12-01: the old scan died on another task's action.
function Get-ActionText($a) {
  (@('Execute', 'Arguments', 'WorkingDirectory') | ForEach-Object { $p = $a.PSObject.Properties[$_]; if ($p -and $p.Value) { [string]$p.Value } }) -join ' '
}
$ErrorActionPreference = 'Stop'

$Supervisor = Join-Path $PSScriptRoot 'casa-runner.ps1'
$RunnerDir = Split-Path -Parent $PSScriptRoot
if (-not (Test-Path -LiteralPath $Supervisor)) { throw "missing $Supervisor; pull the repo first" }

# Never SYSTEM: the runner must see what Devon sees (R:, his ~/.claude, his git).
$me = [System.Security.Principal.WindowsIdentity]::GetCurrent()
if ($me.IsSystem -or $me.User.Value -eq 'S-1-5-18') { throw 'run this as Devon, not as SYSTEM' }
$user = $me.Name   # DOMAIN\user

# The config: given, or read from the runner that is running now.
if (-not $Config) {
  $p = Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" -ErrorAction SilentlyContinue |
    Where-Object { $_.CommandLine -match 'main\.mjs' -and $_.CommandLine -match '--config\s+(?:"([^"]+)"|(\S+))' } | Select-Object -First 1
  if ($p -and $p.CommandLine -match '--config\s+(?:"([^"]+)"|(\S+))') {
    $Config = if ($Matches[1]) { $Matches[1] } else { $Matches[2] }
    Write-Host "config, from the running runner (pid $($p.ProcessId)): $Config"
  }
}
if (-not $Config) { throw 'pass -Config <full path to the runner config.jsonc> (no running runner to read it from)' }
if (-not [System.IO.Path]::IsPathRooted($Config)) { throw "the config path '$Config' is relative; pass -Config with the full path" }
if (-not (Test-Path -LiteralPath $Config)) { throw "config not found: $Config" }
$Config = (Resolve-Path -LiteralPath $Config).Path

if (-not $Node) { $Node = (Get-Command node.exe -ErrorAction Stop).Source }
if (-not (Test-Path -LiteralPath $Node)) { throw "node not found: $Node" }

# powershell runs inside `conhost.exe --headless`: a console of its own with no
# window. Started plainly, Windows 11 hands a new console to the default
# terminal (Windows Terminal unless set otherwise), and the hidden supervisor
# became a tab in whatever Terminal window was open; closing that window killed
# it with 0xC000013A (Work PC, 2026-12-03 14:43 and 2026-12-04 07:01). A console
# that conhost hosts itself is never handed to Windows Terminal.
$conhost = Join-Path $env:SystemRoot 'System32\conhost.exe'
if (-not (Test-Path -LiteralPath $conhost)) { throw "conhost not found: $conhost" }
$argList = '--headless powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -File "{0}" -Config "{1}" -Node "{2}"' -f $Supervisor, $Config, $Node
$action = New-ScheduledTaskAction -Execute $conhost -Argument $argList -WorkingDirectory $RunnerDir
# Two triggers. AtLogOn starts the supervisor at logon. The repeating one launches
# it every 5 minutes: RestartCount/RestartInterval only cover a task that FAILS,
# not one whose powershell was killed from outside (LastTaskResult 0xC000013A,
# homepc 2026-12-02 16:22), so without it a kill left the runner down until the
# next logon. While the supervisor lives, each extra launch is a no-op
# (MultipleInstances IgnoreNew, and the supervisor's own mutex).
# The repetition runs 3650 days from now rather than "indefinitely": omitting
# -RepetitionDuration is an error on some PowerShell 5.1 builds, and
# [TimeSpan]::MaxValue is rejected by Task Scheduler on some Windows versions.
# Run this script again within 10 years.
$logonTrigger = New-ScheduledTaskTrigger -AtLogOn -User $user
$repeatTrigger = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) `
  -RepetitionInterval (New-TimeSpan -Minutes 5) -RepetitionDuration (New-TimeSpan -Days 3650)
$trigger = @($logonTrigger, $repeatTrigger)
$principal = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Limited
$settings = New-ScheduledTaskSettingsSet `
  -ExecutionTimeLimit ([TimeSpan]::Zero) `
  -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) `
  -MultipleInstances IgnoreNew `
  -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -DontStopOnIdleEnd `
  -StartWhenAvailable -Hidden
Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger -Principal $principal -Settings $settings `
  -Description 'casa-runner supervisor (runner/windows/casa-runner.ps1): runs the casa runner, restarts it, logs to %LOCALAPPDATA%\casa-runner' -Force | Out-Null

$t = Get-ScheduledTask -TaskName $TaskName
$rep = @($t.Triggers | Where-Object { $_.Repetition -and $_.Repetition.Interval })
Write-Host ("triggers: {0} ({1} repeating{2})" -f @($t.Triggers).Count, $rep.Count, $(if ($rep.Count) { ", every $($rep[0].Repetition.Interval) for $($rep[0].Repetition.Duration)" } else { '' }))
if (@($t.Triggers).Count -lt 2 -or -not $rep.Count) { Write-Warning 'the repeating (every 5 minutes) trigger is missing: a killed supervisor will stay down until the next logon' }
Write-Host ("registered '{0}': user {1}, logon {2}, run level {3}, time limit {4}, restart {5}x every {6}, hidden {7}" -f `
  $TaskName, $t.Principal.UserId, $t.Principal.LogonType, $t.Principal.RunLevel, $t.Settings.ExecutionTimeLimit, `
  $t.Settings.RestartCount, $t.Settings.RestartInterval, $t.Settings.Hidden)
if ($t.Settings.ExecutionTimeLimit -notin @('PT0S', '')) { Write-Warning "the time limit is $($t.Settings.ExecutionTimeLimit), not unlimited (PT0S)" }

# Older tasks that started the runner some other way.
$old = @(Get-ScheduledTask -ErrorAction SilentlyContinue | Where-Object {
  $_.TaskName -ne $TaskName -and (
    ($ReplaceTask -contains $_.TaskName) -or
    @($_.Actions | Where-Object { (Get-ActionText $_) -match 'casa-runner|main\.mjs' }).Count -gt 0)
})
foreach ($o in $old) {
  if ($o.State -eq 'Running') {
    Disable-ScheduledTask -TaskName $o.TaskName -TaskPath $o.TaskPath | Out-Null
    Write-Host "old task $($o.TaskPath)$($o.TaskName) is running: DISABLED (not stopped). Run this script again after the switch to remove it."
  } else {
    Unregister-ScheduledTask -TaskName $o.TaskName -TaskPath $o.TaskPath -Confirm:$false
    Write-Host "old task $($o.TaskPath)$($o.TaskName): removed"
  }
}
if (-not $old.Count) { Write-Host 'no older casa-runner task found' }

if ($Start) {
  Start-ScheduledTask -TaskName $TaskName
  Write-Host "started '$TaskName'. It stops any older runner first. Log: $env:LOCALAPPDATA\casa-runner\runner.log"
} else {
  Write-Host "not started (pass -Start, or: Start-ScheduledTask -TaskName '$TaskName')"
}
