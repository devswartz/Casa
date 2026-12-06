<#
.SYNOPSIS
  Keeps ComfyUI running on 127.0.0.1:8188 for casa's image generator
  (docs/image-gen.md). Started by the 'casa-comfyui' task (install-comfyui-task.ps1).

.DESCRIPTION
  * One supervisor per logon session (a named mutex); the task's 5-minute
    launches exit at once while one lives.
  * Starts ComfyUI with --listen 127.0.0.1 (never the LAN) and restarts it
    whenever it exits: 10 s, doubling while it keeps dying within a minute,
    capped at 5 min.
  * A ComfyUI left from before (python running ComfyUI\main.py from this
    folder) is adopted, not duplicated: the supervisor waits for it to exit.
  * When the task is stopped (its conhost ends) it stops ComfyUI and exits.
  * Log: <Root>\casa\comfyui.log, rotated at 5 MB into .1 ... .3.
  * Gentle on Devon's GPU: --disable-dynamic-vram --disable-smart-memory, so
    models go back to RAM after every job and the VRAM is free for his own
    apps (measured 2026-12-06: 8.1 GB held idle without them, 0.3 GB with;
    a 1024x1024 FLUX schnell job takes ~40 s instead of ~20 s). -KeepInVram
    drops the two flags.
  It never changes power settings and never holds the PC awake.
#>
[CmdletBinding()]
param([string]$Root = 'C:\ComfyUI', [int]$Port = 8188, [switch]$KeepInVram)
$ErrorActionPreference = 'Continue'
$Portable = Join-Path $Root 'ComfyUI_windows_portable'
$Py = Join-Path $Portable 'python_embeded\python.exe'
$Main = Join-Path $Portable 'ComfyUI\main.py'
$Log = Join-Path $Root 'casa\comfyui.log'
New-Item -ItemType Directory -Force -Path (Split-Path $Log) | Out-Null

function Write-Log([string]$t) {
  try {
    if ((Test-Path -LiteralPath $Log) -and (Get-Item -LiteralPath $Log).Length -gt 5MB) {
      foreach ($i in 2, 1) { if (Test-Path "$Log.$i") { Move-Item "$Log.$i" "$Log.$($i+1)" -Force } }
      Move-Item $Log "$Log.1" -Force
    }
    Add-Content -LiteralPath $Log -Value ('{0} supervisor: {1}' -f (Get-Date -Format 'yyyy-MM-ddTHH:mm:sszzz'), $t) -Encoding UTF8
  } catch { }
}

$created = $false
$mutex = New-Object System.Threading.Mutex($true, 'Local\casa-comfyui-supervisor', [ref]$created)
if (-not $created) { exit 0 }

$parent = $null
try { $ppid = (Get-CimInstance Win32_Process -Filter "ProcessId = $PID").ParentProcessId; $parent = Get-Process -Id $ppid -ErrorAction SilentlyContinue } catch { }
function Parent-Gone { if (-not $parent) { return $false }; try { $parent.Refresh(); return $parent.HasExited } catch { return $true } }

function Find-Comfy {
  @(Get-CimInstance Win32_Process -Filter "Name = 'python.exe'" -ErrorAction SilentlyContinue |
    Where-Object { $_.CommandLine -and $_.CommandLine -like "*$Main*" })
}

# Any error is logged with its line, never silent.
trap { Write-Log ("error at line {0}: {1}" -f $_.InvocationInfo.ScriptLineNumber, $_); continue }
Write-Log "start (pid $PID, root $Root, port $Port)"
if (-not (Test-Path -LiteralPath $Py)) { Write-Log "missing $Py; run install-comfyui.ps1"; exit 1 }
$delay = 10
while ($true) {
  $old = @(Find-Comfy)
  if ($old.Count) {
    Write-Log "adopting running ComfyUI pid $($old[0].ProcessId)"
    $p = Get-Process -Id $old[0].ProcessId -ErrorAction SilentlyContinue
  } else {
    $out = Join-Path $Root 'casa\comfyui.out.log'
    $err = Join-Path $Root 'casa\comfyui.err.log'
    foreach ($f in $out, $err) { if ((Test-Path $f) -and (Get-Item $f).Length -gt 5MB) { Move-Item $f "$f.1" -Force } }
    $argv = @('-s', "`"$Main`"", '--windows-standalone-build', '--listen', '127.0.0.1', '--port', "$Port", '--disable-auto-launch')
    if (-not $KeepInVram) { $argv += @('--disable-dynamic-vram', '--disable-smart-memory') }
    Write-Log "starting ComfyUI: $Py $($argv -join ' ')"
    $p = Start-Process -FilePath $Py -ArgumentList $argv -WorkingDirectory $Portable -WindowStyle Hidden -PassThru `
      -RedirectStandardOutput $out -RedirectStandardError $err
    Write-Log "ComfyUI started, pid $($p.Id)"
  }
  $t0 = Get-Date
  while ($p -and -not $p.HasExited) {
    if (Parent-Gone) { Write-Log 'task stopped: stopping ComfyUI'; try { Stop-Process -Id $p.Id -Force } catch { }; exit 0 }
    Start-Sleep -Seconds 5
  }
  $code = if ($p) { try { $p.ExitCode } catch { '?' } } else { '?' }
  if (((Get-Date) - $t0).TotalSeconds -gt 60) { $delay = 10 } else { $delay = [math]::Min(300, $delay * 2) }
  Write-Log "ComfyUI exited (code $code); restarting in $delay s"
  Start-Sleep -Seconds $delay
}
