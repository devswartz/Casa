<#
.SYNOPSIS
  Mint a Claude token for casa account <name> on a Windows PC.
.DESCRIPTION
  Usage:  .\add-claude-account.ps1 stavro

  Runs `claude setup-token` with a temporary CLAUDE_CONFIG_DIR, so the PC's
  existing Claude login is never touched. You log in as the NEW account in the
  browser and paste the code it shows back into the terminal. The CLI prints a
  token (sk-ant-oat...); a transcript captures it before the CLI exits, and the
  token is written to  %USERPROFILE%\.claude-token-<name>.env  as
  CLAUDE_CODE_OAUTH_TOKEN=<token>  (no BOM), readable by the current user only.
  The token is never printed or logged by this script. The temporary transcript
  and config directory are deleted. If the token cannot be found in the
  transcript you are asked to paste it at a hidden prompt.

  Note: the CLI itself shows the token on screen while it runs; clear the
  terminal afterwards if others can see it.
#>
param([Parameter(Position = 0)][string]$Name)

$ErrorActionPreference = 'Stop'

if (-not $Name -or $Name -cnotmatch '^[a-z0-9-]+$') {
    Write-Host 'usage: .\add-claude-account.ps1 <name>   (name: lowercase letters, digits, hyphens)'
    exit 2
}
if (-not (Get-Command claude -ErrorAction SilentlyContinue)) {
    Write-Host 'claude CLI not found on PATH; install Claude Code first.'
    exit 1
}

$out = Join-Path $env:USERPROFILE (".claude-token-" + $Name + ".env")
if (Test-Path -LiteralPath $out) {
    $a = Read-Host "$out exists; overwrite? [y/N]"
    if ($a -ne 'y' -and $a -ne 'Y') { exit 1 }
}

$stamp = [guid]::NewGuid().ToString('N')
$cfg = Join-Path $env:TEMP ("claude-add-" + $stamp)
$log = Join-Path $env:TEMP ("claude-add-" + $stamp + ".log")
$tmpOut = $out + ".tmp"
$oldCfg = $env:CLAUDE_CONFIG_DIR
$token = $null
$transcribing = $false

function Find-Token([string]$path) {
    if (-not (Test-Path -LiteralPath $path)) { return $null }
    $text = [System.IO.File]::ReadAllText($path)
    # strip ANSI escape sequences
    $text = [regex]::Replace($text, "\x1b\[[0-9;?]*[ -/]*[@-~]", '')
    $text = [regex]::Replace($text, "\x1b\][^\x07]*\x07", '')
    $lines = $text -split "\r?\n"
    $best = $null
    for ($i = 0; $i -lt $lines.Count; $i++) {
        $m = [regex]::Match($lines[$i], 'sk-ant-oat[A-Za-z0-9_-]+')
        if (-not $m.Success) { continue }
        $t = $m.Value
        # a long token may be wrapped over several lines: join pure token lines
        $j = $i + 1
        while ($m.Index + $m.Length -ge $lines[$i].TrimEnd().Length -and $t.Length -lt 100 -and $j -lt $lines.Count) {
            $n = $lines[$j].Trim()
            if ($n -match '^[A-Za-z0-9_-]{20,}$') { $t += $n; $j++ } else { break }
        }
        $best = $t   # keep the last one printed
    }
    return $best
}

try {
    New-Item -ItemType Directory -Path $cfg -Force | Out-Null
    $env:CLAUDE_CONFIG_DIR = $cfg
    Write-Host "Log in as the '$Name' account in the browser, then paste the code back here."
    Write-Host 'The CLI will print a token; this script captures it, you need not copy it.'

    try {
        Start-Transcript -Path $log -Force | Out-Null
        $transcribing = $true
    } catch {
        Write-Host 'could not start transcript; will ask for the token instead.'
    }
    try {
        & claude setup-token
    } finally {
        if ($transcribing) {
            try { Stop-Transcript | Out-Null } catch { }
            $transcribing = $false
        }
    }

    $token = Find-Token $log

    if (-not $token) {
        Write-Host 'Could not read the token from the output.'
        $sec = Read-Host 'Paste the token (hidden)' -AsSecureString
        $bstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($sec)
        try { $token = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($bstr) }
        finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr) }
        if ($token) { $token = ($token -replace '\s', '') }
    }
    if (-not $token -or $token -notmatch '^sk-ant-[A-Za-z0-9_-]+$') {
        Write-Host 'that does not look like a Claude token; nothing saved'
        exit 1
    }

    # write: ASCII/UTF-8 without BOM, single trailing newline, no spaces
    $enc = New-Object System.Text.UTF8Encoding($false)
    [System.IO.File]::WriteAllText($tmpOut, ("CLAUDE_CODE_OAUTH_TOKEN=" + $token + "`r`n"), $enc)
    $token = $null
    $who = $env:USERNAME
    if ($env:USERDOMAIN) { $who = $env:USERDOMAIN + "\" + $env:USERNAME }
    & icacls $tmpOut /inheritance:r /grant:r ($who + ":(R,W)") | Out-Null
    if ($LASTEXITCODE -ne 0) { throw 'icacls failed; token file not saved' }
    Move-Item -LiteralPath $tmpOut -Destination $out -Force

    Write-Host "saved $out"
    $json = $out -replace '\\', '\\'
    Write-Host ('tokenFile for the runner config.jsonc accounts entry: "' + $json + '"')
    Write-Host ('  e.g. { "name": "' + $Name + '", "tokenFile": "' + $json + '" }')
}
finally {
    if ($transcribing) { try { Stop-Transcript | Out-Null } catch { } }
    $env:CLAUDE_CONFIG_DIR = $oldCfg
    if ($null -eq $oldCfg) { Remove-Item Env:\CLAUDE_CONFIG_DIR -ErrorAction SilentlyContinue }
    # overwrite the transcript before deleting it, it may hold the token
    if (Test-Path -LiteralPath $log) {
        try { [System.IO.File]::WriteAllText($log, '') } catch { }
        Remove-Item -LiteralPath $log -Force -ErrorAction SilentlyContinue
    }
    if (Test-Path -LiteralPath $cfg) { Remove-Item -LiteralPath $cfg -Recurse -Force -ErrorAction SilentlyContinue }
    if (Test-Path -LiteralPath $tmpOut) { Remove-Item -LiteralPath $tmpOut -Force -ErrorAction SilentlyContinue }
}
