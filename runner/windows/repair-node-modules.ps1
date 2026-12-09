<#
.SYNOPSIS
  Rebuilds runner\node_modules on a Windows PC without stopping the runner or
  its sessions: a fresh install in a new directory, then node_modules pointed
  at it. Safe to run any time; run it again if in doubt.

.DESCRIPTION
  For a runner whose node_modules is broken or partial, e.g. the Work PC after
  2026-12-09: an in-place `npm ci` died on EPERM at
  node_modules\@anthropic-ai\claude-agent-sdk-win32-x64\claude.exe (a live
  session was running it) after deleting most of node_modules, so `ws` was
  gone and the next restart of the runner would crash (ERR_MODULE_NOT_FOUND).

  It runs `node src\deps.mjs repair` (runner/README.md, "Dependencies"):

    1. `npm ci --omit=dev` in a NEW directory, runner\.deps\<lockhash>-<id>,
       which nothing runs from, so nothing can lock it; then checks that every
       dependency imports from there. A failure here changes nothing.
    2. Points runner\node_modules at it:
       * node_modules is already a junction (the current layout): the junction
         is repointed. Removing a junction never touches its target, so
         sessions running claude.exe from the old install keep running; the
         runner deletes the old install at a later start, once it is free.
       * node_modules is a plain directory (the old layout) and nothing runs
         from it: it is renamed to node_modules.legacy-<id> and replaced by
         the junction.
       * node_modules is a plain directory and a session's claude.exe runs
         from it: Windows refuses to rename it (or the package holding the
         .exe). The directory is then filled in from the new install instead,
         one package at a time: each package that can be moved aside is
         replaced by a junction into the new install (this restores a missing
         ws); the package holding the running claude.exe stays as it is. It is
         from the same lockfile, so it is the right version. The runner's
         supervisor converts the directory to a junction at the next restart,
         when nothing holds it.
    3. Checks that every dependency imports from runner\ and says so, or names
       what is still missing (exit 1).

  The claude.exe processes running from runner\node_modules are listed first,
  so it is clear what holds the directory. Nothing is stopped.

.EXAMPLE
  powershell -NoProfile -ExecutionPolicy Bypass -File C:\casa-runner\runner\windows\repair-node-modules.ps1
#>
[CmdletBinding()]
param(
  [string]$Node = ''
)
Set-StrictMode -Version 2
$ErrorActionPreference = 'Continue'
$RunnerDir = Split-Path -Parent $PSScriptRoot          # ...\casa-runner\runner

if (-not $Node) {
  $cmd = Get-Command node.exe -ErrorAction SilentlyContinue
  if (-not $cmd) { Write-Output 'node.exe is not on PATH; pass -Node <path>.'; exit 1 }
  $Node = $cmd.Source
}
# deps.mjs runs npm (npm.cmd beside this node.exe).
$nodeDir = Split-Path -Parent $Node
if (-not (($env:Path -split ';') -contains $nodeDir)) { $env:Path = $nodeDir + ';' + $env:Path }

$nm = Join-Path $RunnerDir 'node_modules'
$item = Get-Item -LiteralPath $nm -Force -ErrorAction SilentlyContinue
if (-not $item) { Write-Output "node_modules: missing" }
elseif ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { Write-Output ("node_modules: junction -> {0}" -f (@($item.Target) -join ', ')) }
else { Write-Output 'node_modules: a plain directory (the old layout)' }

$holders = @(Get-CimInstance Win32_Process -Filter "Name = 'claude.exe'" -ErrorAction SilentlyContinue |
  Where-Object { $_.ExecutablePath -and $_.ExecutablePath.StartsWith($RunnerDir, [StringComparison]::OrdinalIgnoreCase) })
if ($holders.Count) {
  Write-Output ("{0} claude.exe running from this runner (live sessions; not stopped):" -f $holders.Count)
  foreach ($p in $holders) { Write-Output ("  pid {0}: {1}" -f $p.ProcessId, $p.ExecutablePath) }
} else { Write-Output 'no claude.exe running from this runner' }

Push-Location -LiteralPath $RunnerDir
try {
  & $Node (Join-Path $RunnerDir 'src\deps.mjs') repair 2>&1 | ForEach-Object {
    if ($_ -is [System.Management.Automation.ErrorRecord]) { $_.Exception.Message } else { "$_" }
  }
  $code = $LASTEXITCODE
} finally { Pop-Location }
if ($code -eq 0) { Write-Output 'repair: done; node_modules is usable (the runner can restart safely).' }
else { Write-Output ("repair: FAILED (exit {0}); see the lines above. node_modules was left as it was unless a line above says otherwise." -f $code) }
exit $code
