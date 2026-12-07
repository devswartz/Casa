<#
.SYNOPSIS
  (Re)registers the 'casa-harness' task: runs <Root>\daemon\harness-supervisor.ps1
  at logon and every 5 minutes (a no-op while it lives), hidden, Devon's own
  rights (Interactive, Limited; never SYSTEM, never elevated), one instance.
  Same shape as install-comfyui-task.ps1. Safe to run again.
#>
[CmdletBinding()]
param([string]$Root = 'C:\harness', [string]$Repo = 'C:\casa-runner', [string]$TaskName = 'casa-harness', [switch]$Start)
Set-StrictMode -Version 2
$ErrorActionPreference = 'Stop'
$sup = Join-Path $Root 'daemon\harness-supervisor.ps1'
if (-not (Test-Path -LiteralPath $sup)) { throw "missing $sup; run install-harness.ps1" }
$me = [System.Security.Principal.WindowsIdentity]::GetCurrent()
if ($me.IsSystem) { throw 'run this as Devon, not as SYSTEM' }
$conhost = Join-Path $env:SystemRoot 'System32\conhost.exe'
# conhost --headless: a console with no window that Windows Terminal never adopts.
$args2 = '--headless powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -File "{0}" -Root "{1}" -Repo "{2}"' -f $sup, $Root, $Repo
$action = New-ScheduledTaskAction -Execute $conhost -Argument $args2 -WorkingDirectory $Root
$t1 = New-ScheduledTaskTrigger -AtLogOn -User $me.Name
$t2 = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) -RepetitionInterval (New-TimeSpan -Minutes 5) -RepetitionDuration (New-TimeSpan -Days 3650)
$principal = New-ScheduledTaskPrincipal -UserId $me.Name -LogonType Interactive -RunLevel Limited
# No -WakeToRun: the task never wakes the PC; sleep behaviour is untouched.
$settings = New-ScheduledTaskSettingsSet -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) `
  -MultipleInstances IgnoreNew -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -DontStopOnIdleEnd -StartWhenAvailable -Hidden
Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger @($t1, $t2) -Principal $principal -Settings $settings `
  -Description 'casa image & 3D harness: harnessd on 127.0.0.1:8189 (casa docs/image-3d-harness.md), restarted on exit' -Force | Out-Null
$t = Get-ScheduledTask -TaskName $TaskName
Write-Host ("registered '{0}': user {1}, {2}, run level {3}, triggers {4}" -f $TaskName, $t.Principal.UserId, $t.Principal.LogonType, $t.Principal.RunLevel, @($t.Triggers).Count)
if ($Start) { Start-ScheduledTask -TaskName $TaskName; Write-Host 'started' }
