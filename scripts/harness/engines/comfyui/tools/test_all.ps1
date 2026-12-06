# Run every image workflow once on homepc without the daemon (WP4 acceptance run). Usage:
#   powershell -NoProfile -File test_all.ps1 -Python <python.exe> -Out C:\harness\wp4\out [-Only name,name]
# Writes <Out>\<name>\summary.json per workflow and <Out>\log.txt. Needs ComfyUI up and the GPU to itself.
param([Parameter(Mandatory)][string]$Python, [string]$Out = "C:\harness\wp4\out", [string[]]$Only = @(), [string]$MaskPng = "C:\harness\wp4\mask_center.png")
$tool = Join-Path $PSScriptRoot "run_workflow.py"
New-Item -ItemType Directory -Force $Out | Out-Null
$log = Join-Path $Out "log.txt"
function Gen1 { Join-Path $Out "gen_klein\steps\001-gen\outputs\image.png" }
function Run($name, $wf, [string[]]$a) {
  if ($Only.Count -gt 0 -and $Only -notcontains $name) { return }
  $t0 = Get-Date
  Add-Content $log ("=== {0} ({1}) {2}" -f $name, $wf, $t0.ToString("HH:mm:ss"))
  & $Python -I $tool $wf --out (Join-Path $Out $name) @a 2>&1 | Tee-Object -FilePath $log -Append
  Add-Content $log ("--- {0} wall {1:N1}s" -f $name, ((Get-Date) - $t0).TotalSeconds)
}
$p = "a glossy red ceramic teapot on a wooden table, soft window light, product photo"
Run "gen_klein"      "image.generate.flux2klein" @("--param","prompt=$p","--seed","1")
Run "gen_klein_warm" "image.generate.flux2klein" @("--param","prompt=a stone lighthouse on a cliff at sunset, oil painting","--seed","2")
Run "gen_sdxl"       "image.generate.sdxl"       @("--param","prompt=$p","--seed","1")
Run "gen_realvis"    "image.generate.sdxl"       @("--param","prompt=$p","--param","ckpt=RealVisXL_V5.0_fp16.safetensors","--seed","1")
Run "edit_klein"     "image.edit.flux2klein"     @("--param","prompt=change the teapot colour to deep blue, keep everything else","--input","image=$(Gen1)","--seed","3")
Run "views"          "image.reference_views"     @("--input","image=$(Gen1)","--seed","4")
Run "img2img"        "image.img2img.sdxl"        @("--param","prompt=$p, watercolor painting","--param","denoise=0.55","--input","image=$(Gen1)","--seed","5")
Run "depth_da2"      "image.depth"               @("--param","method=da2","--input","image=$(Gen1)")
Run "depth_marigold" "image.depth"               @("--param","method=marigold","--input","image=$(Gen1)")
Run "normal_dsine"   "image.normal"              @("--param","method=dsine","--input","image=$(Gen1)")
Run "normal_marigold" "image.normal"             @("--param","method=marigold","--input","image=$(Gen1)")
Run "normal_height"  "image.normal"              @("--param","method=height","--input","image=$(Join-Path $Out 'depth_da2\steps\001-depth\outputs\depth.png')")
Run "heightmap"      "image.heightmap"           @("--input","image=$(Gen1)")
Run "cn_depth"       "image.controlnet.sdxl"     @("--param","prompt=a bronze teapot, museum photograph","--param","hint=depth","--param","cn_type=depth","--input","image=$(Gen1)","--seed","6")
Run "cn_canny"       "image.controlnet.sdxl"     @("--param","prompt=a ceramic teapot, blue and white porcelain","--param","hint=canny","--param","cn_type=canny/lineart/anime_lineart/mlsd","--input","image=$(Gen1)","--seed","7")
Run "inpaint_sdxl"   "image.inpaint"             @("--param","prompt=a bouquet of yellow flowers","--param","engine=sdxl","--input","image=$(Gen1)","--input","mask=$MaskPng","--seed","8")
Run "inpaint_klein"  "image.inpaint"             @("--param","prompt=a bouquet of yellow flowers","--param","engine=klein","--param","steps=4","--input","image=$(Gen1)","--input","mask=$MaskPng","--seed","9")
Run "segment"        "image.segment"             @("--param","prompt=teapot","--input","image=$(Gen1)")
Run "upscale_model"  "image.upscale"             @("--param","mode=model","--input","image=$(Gen1)")
Run "upscale_refine" "image.upscale"             @("--param","mode=refine","--param","scale=1.5","--input","image=$(Gen1)","--seed","10")
Run "tileable"       "image.texture.tileable"    @("--param","prompt=seamless mossy cobblestone texture, top-down, even lighting","--seed","11")
$d = Join-Path $Out 'depth_da2\steps\001-depth\outputs\depth.png'
Run "texture_project" "3d.texture.project"       @("--param","prompt=a glossy red ceramic teapot","--input","depth_front=$d","--input","depth_right=$d","--input","depth_back=$d","--input","depth_left=$d","--seed","12")
Add-Content $log "ALL TESTS DONE"
