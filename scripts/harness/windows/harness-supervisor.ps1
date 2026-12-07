<#
.SYNOPSIS
  Keeps harnessd running on 127.0.0.1:8189 for casa's image & 3D harness
  (docs/image-3d-harness.md §11). Started by the 'casa-harness' task
  (install-harness-task.ps1).

.DESCRIPTION
  * One supervisor per logon session (a named mutex); the task's 5-minute
    launches exit at once while one lives.
  * Runs harnessd from the runner checkout (<Repo>\scripts\harness) with the
    daemon venv under <Root>\daemon\venv. harnessd writes nothing into the
    checkout: jobs, state, venvs and models all live under <Root>.
  * Before each start, if uv.lock changed since the last sync, runs
    `uv sync --frozen --no-dev` for the daemon venv.
  * harnessd exits 42 when it is idle and the checkout's HEAD moved (a runner
    update): the supervisor re-syncs and restarts it at once.
  * Any other exit restarts it: 10 s, doubling while it keeps dying within a
    minute, capped at 5 min.
  * A harnessd left from before (python -m harnessd with this root) is
    adopted, not duplicated: the supervisor waits for it to exit.
  * When the task is stopped (its conhost ends) it stops harnessd and exits.
    harnessd's engine subprocesses sit in Job Objects (kill-on-close), so
    they die with it.
  * Log: <Root>\state\logs\supervisor.log, rotated at 5 MB into .1 ... .3.
    harnessd keeps its own harnessd.log (10 MB x 5) beside it.
  It never changes power settings and never holds the PC awake.
#>
[CmdletBinding()]
param([string]$Root = 'C:\harness', [string]$Repo = 'C:\casa-runner', [int]$Port = 8189)
$ErrorActionPreference = 'Continue'
$Src = Join-Path $Repo 'scripts\harness'
$Venv = Join-Path $Root 'daemon\venv'
$Py = Join-Path $Venv 'Scripts\python.exe'
$Uv = Join-Path $Root 'bin\uv.exe'
$Logs = Join-Path $Root 'state\logs'
$Log = Join-Path $Logs 'supervisor.log'
$SyncStamp = Join-Path $Root 'daemon\synced-uv.lock.sha256'
New-Item -ItemType Directory -Force -Path $Logs | Out-Null
# uv keeps its Pythons and cache under the harness root: nothing in the profile, nothing on PATH.
$env:UV_PYTHON_INSTALL_DIR = Join-Path $Root 'python'
$env:UV_CACHE_DIR = Join-Path $Root 'cache\uv'
$env:UV_PROJECT_ENVIRONMENT = $Venv
$env:HARNESS_ROOT = $Root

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
$mutex = New-Object System.Threading.Mutex($true, 'Local\casa-harness-supervisor', [ref]$created)
if (-not $created) { exit 0 }

$parent = $null
try { $ppid = (Get-CimInstance Win32_Process -Filter "ProcessId = $PID").ParentProcessId; $parent = Get-Process -Id $ppid -ErrorAction SilentlyContinue } catch { }
function Parent-Gone { if (-not $parent) { return $false }; try { $parent.Refresh(); return $parent.HasExited } catch { return $true } }

# Only OUR daemon: exactly this --root (quoted or not, then a space or the end) and this --port.
# A substring match on the root once adopted a pytest daemon whose root was <Root>\tmp\pt-d\...,
# and the supervisor then waited on it while nothing served the real port.
$OwnRe = '-m harnessd --root "?' + [regex]::Escape($Root.TrimEnd('\')) + '\\?"?\s+--port ' + $Port + '(\s|$)'
function Find-Harnessd {
  @(Get-CimInstance Win32_Process -Filter "Name = 'python.exe'" -ErrorAction SilentlyContinue |
    Where-Object { $_.CommandLine -and $_.CommandLine -match $OwnRe })
}

function Sync-Venv {
  $lock = Join-Path $Src 'uv.lock'
  if (-not (Test-Path -LiteralPath $lock)) { Write-Log "missing $lock"; return $false }
  $want = (Get-FileHash -LiteralPath $lock -Algorithm SHA256).Hash
  $have = if (Test-Path -LiteralPath $SyncStamp) { (Get-Content -LiteralPath $SyncStamp -Raw).Trim() } else { '' }
  if ($want -eq $have -and (Test-Path -LiteralPath $Py)) { return $true }
  Write-Log "uv.lock changed ($have -> $want): uv sync --frozen --no-dev"
  Push-Location $Src
  try {
    $out = & $Uv sync --frozen --no-dev --python 3.12 2>&1
    $code = $LASTEXITCODE
  } finally { Pop-Location }
  foreach ($l in $out) { Write-Log "uv: $l" }
  if ($code -ne 0) { Write-Log "uv sync failed (exit $code); keeping the old venv"; return (Test-Path -LiteralPath $Py) }
  Set-Content -LiteralPath $SyncStamp -Value $want -Encoding ASCII
  return $true
}

# Any error is logged with its line, never silent.
trap { Write-Log ("error at line {0}: {1}" -f $_.InvocationInfo.ScriptLineNumber, $_); continue }
Write-Log "start (pid $PID, root $Root, repo $Repo, port $Port)"
if (-not (Test-Path -LiteralPath $Uv)) { Write-Log "missing $Uv; run install-harness.ps1"; exit 1 }
$delay = 10
while ($true) {
  $old = @(Find-Harnessd)
  $code = '?'
  if ($old.Count) {
    Write-Log "adopting running harnessd pid $($old[0].ProcessId)"
    $p = Get-Process -Id $old[0].ProcessId -ErrorAction SilentlyContinue
  } else {
    if (-not (Sync-Venv)) { Write-Log 'no usable daemon venv; retrying in 5 min'; Start-Sleep -Seconds 300; continue }
    $out = Join-Path $Logs 'harnessd.out.log'
    $err = Join-Path $Logs 'harnessd.err.log'
    foreach ($f in $out, $err) { if ((Test-Path $f) -and (Get-Item $f).Length -gt 5MB) { Move-Item $f "$f.1" -Force } }
    $argv = @('-m', 'harnessd', '--root', "`"$Root`"", '--port', "$Port")
    Write-Log "starting harnessd: $Py $($argv -join ' ') (cwd $Src)"
    $p = Start-Process -FilePath $Py -ArgumentList $argv -WorkingDirectory $Src -WindowStyle Hidden -PassThru `
      -RedirectStandardOutput $out -RedirectStandardError $err
    $null = $p.Handle   # keep a handle so ExitCode is readable after exit
    Write-Log "harnessd started, pid $($p.Id)"
  }
  $t0 = Get-Date
  while ($p -and -not $p.HasExited) {
    if (Parent-Gone) { Write-Log 'task stopped: stopping harnessd'; try { Stop-Process -Id $p.Id -Force } catch { }; exit 0 }
    Start-Sleep -Seconds 5
  }
  if ($p) { try { $p.WaitForExit(); $code = $p.ExitCode } catch { $code = '?' } }
  if ("$code" -eq '42') {
    Write-Log 'harnessd exited 42 (checkout updated while idle): syncing and restarting now'
    $delay = 10
    continue
  }
  if (((Get-Date) - $t0).TotalSeconds -gt 60) { $delay = 10 } else { $delay = [math]::Min(300, $delay * 2) }
  Write-Log "harnessd exited (code $code); restarting in $delay s"
  Start-Sleep -Seconds $delay
}
