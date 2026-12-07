<#
.SYNOPSIS
  Bootstraps harnessd on the harness PC (docs/image-3d-harness.md §11):
  uv, a managed Python 3.12, the daemon venv, the token, the supervisor and
  the 'casa-harness' task.

.DESCRIPTION
  Run as Devon, NOT elevated. Safe to run again: every step skips what is
  already done.

    git -C C:\casa-runner pull
    powershell -NoProfile -ExecutionPolicy Bypass -File C:\casa-runner\scripts\harness\windows\install-harness.ps1 -Root C:\harness -Start

  * uv (one static exe)    -> <Root>\bin\uv.exe
  * Python 3.12 (uv-managed, per user; no system Python, nothing on PATH)
                           -> <Root>\python
  * daemon venv            -> <Root>\daemon\venv  (uv sync --frozen --no-dev from <Repo>\scripts\harness;
                              harnessd itself is stdlib-only)
  * token                  -> <Root>\state\daemon.token (profile's default ACL; only this PC's runner reads it)
  * supervisor             -> <Root>\daemon\harness-supervisor.ps1 (a copy, so a runner update never
                              changes a running supervisor under it)
  * Task Scheduler task 'casa-harness' (install-harness-task.ps1): at logon +
    every 5 min, hidden, Devon's own rights, one instance.

  harnessd listens on 127.0.0.1:8189 ONLY. Nothing is opened in the firewall
  and no power setting is touched. Engines are installed afterwards, one
  install job each: <Root>\daemon\venv\Scripts\python.exe <Repo>\scripts\harness\harnessctl.py install engine <id> --wait
  Log: <Root>\state\logs\install.log
#>
[CmdletBinding()]
param(
  [string]$Root = 'C:\harness',
  [string]$Repo = 'C:\casa-runner',
  [switch]$NoTask,
  [switch]$Start
)
Set-StrictMode -Version 2
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

$Src = Join-Path $Repo 'scripts\harness'
$Bin = Join-Path $Root 'bin'
$Daemon = Join-Path $Root 'daemon'
$Logs = Join-Path $Root 'state\logs'
New-Item -ItemType Directory -Force -Path $Root, $Bin, $Daemon, $Logs, (Join-Path $Root 'tmp') | Out-Null
$Log = Join-Path $Logs 'install.log'
function Say([string]$t) { $l = '{0} {1}' -f (Get-Date -Format 'yyyy-MM-ddTHH:mm:sszzz'), $t; Write-Host $l; Add-Content -LiteralPath $Log -Value $l -Encoding UTF8 }
# Windows PowerShell 5.1 turns a native program's stderr (uv and git print progress there) into
# NativeCommandError records, which $ErrorActionPreference='Stop' makes fatal when the script's own
# output is redirected (a runner session, a task). Run natives with 'Continue', log their output,
# and judge them by exit code only.
function Invoke-Native([string]$Exe, [string[]]$ArgList) {
  $old = $ErrorActionPreference; $ErrorActionPreference = 'Continue'
  try { $out = @(& $Exe @ArgList 2>&1 | ForEach-Object { "$_" }); $code = $LASTEXITCODE } finally { $ErrorActionPreference = $old }
  foreach ($l in $out) { Say "  $l" }
  return $code
}

$me = [System.Security.Principal.WindowsIdentity]::GetCurrent()
if ($me.IsSystem) { throw 'run this as Devon, not as SYSTEM' }
$admin = (New-Object System.Security.Principal.WindowsPrincipal($me)).IsInRole([System.Security.Principal.WindowsBuiltInRole]::Administrator)
if ($admin) { throw 'run this from a normal (not elevated) PowerShell: the harness runs with Devon''s own rights' }
if (-not (Test-Path -LiteralPath (Join-Path $Src 'harnessd\server.py'))) { throw "no harness code at $Src; git -C $Repo pull first" }
if ($Root.Length -gt 20) { Say "warning: LongPathsEnabled is 0 on this PC; keep the root short (got $Root)" }

$env:UV_PYTHON_INSTALL_DIR = Join-Path $Root 'python'
$env:UV_CACHE_DIR = Join-Path $Root 'cache\uv'
$env:UV_PROJECT_ENVIRONMENT = Join-Path $Daemon 'venv'

# 1. uv
$uv = Join-Path $Bin 'uv.exe'
if (-not (Test-Path -LiteralPath $uv)) {
  $zip = Join-Path $Root 'tmp\uv.zip'
  $curl = Join-Path $env:SystemRoot 'System32\curl.exe'
  Say 'downloading uv'
  & $curl -L --fail --retry 5 -s -S -o $zip 'https://github.com/astral-sh/uv/releases/latest/download/uv-x86_64-pc-windows-msvc.zip'
  if ($LASTEXITCODE -ne 0) { throw "uv download failed (curl $LASTEXITCODE)" }
  $x = Join-Path $Root 'tmp\uv'
  Expand-Archive -LiteralPath $zip -DestinationPath $x -Force
  Copy-Item -LiteralPath (Join-Path $x 'uv.exe') -Destination $uv -Force
  if (Test-Path (Join-Path $x 'uvx.exe')) { Copy-Item -LiteralPath (Join-Path $x 'uvx.exe') -Destination (Join-Path $Bin 'uvx.exe') -Force }
  Remove-Item -LiteralPath $zip, $x -Recurse -Force
}
Say ('uv: ' + (& $uv --version))

# 2. Python 3.12 + daemon venv
$code = Invoke-Native $uv @('python', 'install', '3.12')
if ($code -ne 0) { throw "uv python install 3.12 failed ($code)" }
Push-Location $Src
try { $code = Invoke-Native $uv @('sync', '--frozen', '--no-dev', '--python', '3.12') } finally { Pop-Location }
if ($code -ne 0) { throw "uv sync failed ($code)" }
$py = Join-Path $Daemon 'venv\Scripts\python.exe'
Say ('daemon python: ' + (& $py --version 2>&1))
Set-Content -LiteralPath (Join-Path $Daemon 'synced-uv.lock.sha256') -Value (Get-FileHash -LiteralPath (Join-Path $Src 'uv.lock') -Algorithm SHA256).Hash -Encoding ASCII

# 3. token (harnessd would make it on first start; making it now lets the runner find it at once)
$ErrorActionPreference = 'Continue'
$tok = & $py (Join-Path $Src 'harnessctl.py') --root $Root token
$code = $LASTEXITCODE
$ErrorActionPreference = 'Stop'
if ($code -ne 0 -or -not $tok) { throw "harnessctl token failed ($code)" }
Say "token: $tok"

# 4. supervisor + task
Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'harness-supervisor.ps1') -Destination (Join-Path $Daemon 'harness-supervisor.ps1') -Force
Say "supervisor: $(Join-Path $Daemon 'harness-supervisor.ps1')"
if (-not $NoTask) {
  & (Join-Path $PSScriptRoot 'install-harness-task.ps1') -Root $Root -Repo $Repo -Start:$Start
}
$free = (Get-PSDrive -Name ($Root.Substring(0,1))).Free
Say ("done. Disk free on {0}: {1} GB. Check: {2} {3} --root {4} status" -f $Root.Substring(0,2), [math]::Round($free/1GB), $py, (Join-Path $Src 'harnessctl.py'), $Root)
