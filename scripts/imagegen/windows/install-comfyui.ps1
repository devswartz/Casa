<#
.SYNOPSIS
  Installs ComfyUI (Windows portable, NVIDIA) and FLUX.1-schnell fp8 for casa's
  image generator (docs/image-gen.md), and registers its auto-start task.

.DESCRIPTION
  Run as Devon, NOT elevated. Safe to run again: every step skips what is
  already done (downloads resume with curl -C -).

  * ComfyUI portable  -> <Root>\ComfyUI_windows_portable  (embedded Python, no system Python)
  * FLUX.1-schnell fp8 all-in-one checkpoint (Apache-2.0, no login; UNet +
    CLIP-L + T5-XXL fp8 + VAE in one file, ~17 GB)
                      -> <Root>\ComfyUI_windows_portable\ComfyUI\models\checkpoints
  * the split FLUX parts that FLUX.1-dev / Fill-dev workflows load separately
    (all ungated): t5xxl_fp8_e4m3fn + clip_l -> models\text_encoders,
    ae (the FLUX VAE) -> models\vae. -NoSplit skips them.
  * FLUX.1-dev and FLUX.1-Fill-dev themselves are GATED on Hugging Face
    (Devon's login + licence): not downloaded here; see docs/image-gen.md.
  * the supervisor    -> <Root>\casa\comfyui-supervisor.ps1 (a copy, so a runner
    update never changes a running supervisor under it)
  * Task Scheduler task 'casa-comfyui' (install-comfyui-task.ps1): at logon +
    every 5 min, hidden, Devon's own rights, one instance.

  ComfyUI listens on 127.0.0.1:8188 ONLY. Nothing is opened in the firewall;
  casa reaches it through this PC's casa runner (op `comfy`), never the LAN.
  Log: <Root>\casa\install.log
#>
[CmdletBinding()]
param(
  [string]$Root = 'C:\ComfyUI',
  [switch]$NoModel,
  [switch]$NoSplit,
  [switch]$NoTask,
  [switch]$Start
)
Set-StrictMode -Version 2
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

$Casa = Join-Path $Root 'casa'
$Dl = Join-Path $Root 'downloads'
$Portable = Join-Path $Root 'ComfyUI_windows_portable'
New-Item -ItemType Directory -Force -Path $Root, $Casa, $Dl | Out-Null
$Log = Join-Path $Casa 'install.log'
function Say([string]$t) { $l = '{0} {1}' -f (Get-Date -Format 'yyyy-MM-ddTHH:mm:sszzz'), $t; Write-Host $l; Add-Content -LiteralPath $Log -Value $l -Encoding UTF8 }

$me = [System.Security.Principal.WindowsIdentity]::GetCurrent()
if ($me.IsSystem) { throw 'run this as Devon, not as SYSTEM' }

$curl = Join-Path $env:SystemRoot 'System32\curl.exe'
function Get-File([string]$url, [string]$out, [long]$minBytes) {
  if ((Test-Path -LiteralPath $out) -and (Get-Item -LiteralPath $out).Length -ge $minBytes) { Say "have $out ($([math]::Round((Get-Item $out).Length/1GB,2)) GB)"; return }
  $part = "$out.part"
  Say "downloading $url"
  for ($i = 1; $i -le 5; $i++) {
    & $curl -L --fail --retry 5 --retry-delay 10 -C - -s -S -o $part $url
    if ($LASTEXITCODE -eq 0) { break }
    Say "curl exit $LASTEXITCODE (try $i of 5)"; Start-Sleep -Seconds 15
  }
  if ($LASTEXITCODE -ne 0) { throw "download failed: $url (curl $LASTEXITCODE)" }
  $n = (Get-Item -LiteralPath $part).Length
  if ($n -lt $minBytes) { throw "download too small: $url gave $n bytes (want >= $minBytes)" }
  Move-Item -LiteralPath $part -Destination $out -Force
  Say "done $out ($([math]::Round($n/1GB,2)) GB)"
}

# 1. ComfyUI portable
$py = Join-Path $Portable 'python_embeded\python.exe'
if (-not (Test-Path -LiteralPath $py)) {
  $sevenz = Join-Path $Dl 'ComfyUI_windows_portable_nvidia.7z'
  Get-File 'https://github.com/comfyanonymous/ComfyUI/releases/latest/download/ComfyUI_windows_portable_nvidia.7z' $sevenz 500MB
  Say 'extracting (tar.exe, else 7zr.exe from 7-zip.org)'
  Push-Location $Root
  try {
    & tar.exe -xf $sevenz 2>&1 | Out-Null
    if (-not (Test-Path -LiteralPath $py)) {
      $z = Join-Path $Dl '7zr.exe'
      Get-File 'https://www.7-zip.org/a/7zr.exe' $z 100KB
      & $z x -y "-o$Root" $sevenz | Out-Null
    }
  } finally { Pop-Location }
  if (-not (Test-Path -LiteralPath $py)) { throw "extraction did not produce $py" }
  Say "ComfyUI extracted: $Portable"
} else { Say "have ComfyUI: $Portable" }
Say ("ComfyUI python: " + (& $py --version 2>&1))

# 2. the model
if (-not $NoModel) {
  $ck = Join-Path $Portable 'ComfyUI\models\checkpoints'
  New-Item -ItemType Directory -Force -Path $ck | Out-Null
  Get-File 'https://huggingface.co/Comfy-Org/flux1-schnell/resolve/main/flux1-schnell-fp8.safetensors' (Join-Path $ck 'flux1-schnell-fp8.safetensors') 15GB
}

if (-not $NoSplit) {
  $m = Join-Path $Portable 'ComfyUI\models'
  New-Item -ItemType Directory -Force -Path (Join-Path $m 'text_encoders'), (Join-Path $m 'vae') | Out-Null
  Get-File 'https://huggingface.co/comfyanonymous/flux_text_encoders/resolve/main/t5xxl_fp8_e4m3fn.safetensors' (Join-Path $m 'text_encoders\t5xxl_fp8_e4m3fn.safetensors') 4GB
  Get-File 'https://huggingface.co/comfyanonymous/flux_text_encoders/resolve/main/clip_l.safetensors' (Join-Path $m 'text_encoders\clip_l.safetensors') 200MB
  # The FLUX VAE (Apache-2.0, from FLUX.1-schnell), from Comfy-Org's ungated copy.
  Get-File 'https://huggingface.co/Comfy-Org/Lumina_Image_2.0_Repackaged/resolve/main/split_files/vae/ae.safetensors' (Join-Path $m 'vae\ae.safetensors') 300MB
}

# 3. supervisor + task
Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'comfyui-supervisor.ps1') -Destination (Join-Path $Casa 'comfyui-supervisor.ps1') -Force
Say "supervisor: $(Join-Path $Casa 'comfyui-supervisor.ps1')"
if (-not $NoTask) {
  & (Join-Path $PSScriptRoot 'install-comfyui-task.ps1') -Root $Root -Start:$Start
}
$free = (Get-PSDrive -Name ($Root.Substring(0,1))).Free
Say ("done. Disk free on {0}: {1} GB" -f $Root.Substring(0,2), [math]::Round($free/1GB))
