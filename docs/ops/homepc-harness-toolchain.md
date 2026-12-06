# homepc harness toolchain (Phase 1: installed, tested, researched)

Done 2026-12-06 by worker `harness-toolchain`, entirely through casa sessions on
the `homepc` runner (user `devsw`, non-admin; see `homepc-harness-probe.md`). The
Work PC was not touched. Design: `docs/image-3d-harness.md`.

## 1. What is installed, and where

| Item | Value |
|---|---|
| Root | `C:\harness` (short, not OneDrive, LongPathsEnabled is 0) |
| Skeleton | `bin\ engines\ models\hf\ jobs\ assets\ state\ tmp\ secrets\` plus `python\ cache\uv\ wheels\` (empty except as below) |
| uv | `C:\harness\bin\uv.exe` **0.13.13** (the official `uv-x86_64-pc-windows-msvc.zip` from github.com/astral-sh/uv releases; SHA-256 `b656d0fe…8ed576a` matched the release's published digest). `uvx.exe` beside it. Per-user, no admin |
| Pythons | `uv python install 3.10 3.11 3.12` with `UV_PYTHON_INSTALL_DIR=C:\harness\python`, `UV_CACHE_DIR=C:\harness\cache\uv`. Each ran and printed its version: **3.10.22, 3.11.18, 3.12.16** (MSC v.1944, AMD64). ~0.2 GB |
| Side effect | uv also dropped `python3.10/3.11/3.12.exe` shims in `C:\Users\devsw\.local\bin` (outside the harness root, harmless; remove them if unwanted) |
| uv cache | `C:\harness\cache\uv` is **9.2 GB** now (two torch builds). Keep it: venvs hardlink from it |
| `C:\harness\tmp` | cuda test venvs deleted; a wheel-test venv `whltest` and one `.whl` may remain (see 3.1) |
| Not installed | ffmpeg, 7-Zip, cmake, ninja, MSVC, CUDA toolkit. Add portable ffmpeg (zip, per-user) and use `tar.exe`/`Expand-Archive` instead of 7-Zip only when a job needs them |

Every harness process must set `UV_PYTHON_INSTALL_DIR`, `UV_CACHE_DIR`, and
`HF_HOME=C:\harness\models\hf`, or things land in `%USERPROFILE%`/AppData.

### casa project registration (open item)

The manager decided: keep `C:\harness` as the data/engine root and register the
casa project `harness` at **`C:\Users\devsw\harness`** (folder created; not under
OneDrive; sessions there can reach `C:\harness`). `C:\harness` itself is refused by
the runner: "outside the folders this runner may use (C:\Users\devsw)".
Registering `C:\Users\devsw\harness` is **also refused**:
`the config file's "projects" list is not laid out one project per line; add it by
hand`. So the runner config needs a hand edit (or its `projects` array laid out one
project per line), which this worker must not do. Until then, sessions run in
project `home` (`C:\Users\devsw\Claude`) and `cd C:\harness`; that works (all the
installs above were done that way).

## 2. Torch / CUDA smoke test

Throwaway venvs in `C:\harness\tmp` (uv, Python 3.12.16), deleted afterwards.

| Index | Result |
|---|---|
| `cu126` (`torch` unpinned) | **torch 2.14.1+cu126**, CUDA 12.6, `cuda.is_available()` True, device `NVIDIA RTX A2000 12GB`, capability (8, 6), fp16 2048x2048 matmul OK |
| `cu128` | **torch 2.11.0+cu128**, CUDA 12.8, available True, matmul OK |

Both work on driver 596.51 (CUDA 13.2). The wheels carry their own CUDA runtime, so
no toolkit is needed to *run* torch. The wheel download for torch is ~1.5-2.5 GB
(first install ~75 s). Pin per engine in its `uv.lock`; the sm_86 kernels are in
both. Note the index serves new torch quickly: pin explicitly (e.g. `torch==2.6.0`
for the prebuilt extension wheels below).

## 3. Does anything need MSVC / the CUDA Toolkit?

Short answer: **not for the first phases.** Only Stable Fast 3D / SPAR3D need a C++
compiler, and they are optional.

- **Hunyuan3D 2.1 shape**: pure torch, no extensions. Needs nothing.
- **Hunyuan3D 2.1 paint** (needs the `custom_rasterizer` CUDA extension and the
  `mesh_inpaint_processor` C++ extension): prebuilt **Windows cp312-only** wheels
  exist (kijai/ComfyUI-Hunyuan3DWrapper `wheels/`:
  `custom_rasterizer-0.1.0+torch260.cuda126`, `…torch270.cuda128`,
  `…torch2100.cuda130`, all `cp312-cp312-win_amd64`; visualbruno/ComfyUI-Hunyuan3d-2-1
  ships `custom_rasterizer` and `mesh_inpaint_processor` cp312 wheels in its git tree
  under `hy3dpaint/custom_rasterizer/dist` and `hy3dpaint/DifferentiableRenderer/dist`).
  No cp310/cp311 Windows wheel was found anywhere. Upstream pins Python 3.10 +
  torch 2.5.1+cu124, so the engine must run on **Python 3.12 + torch 2.6/2.7/2.10**
  to use them (a moderate version risk to benchmark). Wheel import check: see §3.1.
  Paint at defaults needs ~21 GB VRAM (published), so on 12 GB it needs a
  low-VRAM mode or falls back to the ComfyUI-multiview projection route in the design.
- **Stable Fast 3D / SPAR3D** `texture_baker` and `uv_unwrapper`: no PyPI package
  and no prebuilt Windows wheels found. They build from source with a **C++
  compiler (MSVC)**; `texture_baker` is CPU-only unless `USE_CUDA=1`, so the CUDA
  Toolkit is *not* needed for it (not checked for `uv_unwrapper`). The setup uses
  GCC-style flags (`-O3 -fopenmp -march=native`), so an MSVC build may need patches.
  Treat SF3D/SPAR3D as **blocked until VS Build Tools are installed** (and not a
  priority: Hunyuan3D-2mini/TripoSG cover fast image-to-3D without compiling).
- **CUDA Toolkit**: avoidable in everything researched here.
- **TRELLIS (v1)** Linux-only officially (community Windows wheels exist for py3.12);
  **TRELLIS.2** needs >=24 GB VRAM (does not fit).

### 3.1 Wheel import test
Throwaway venv (py3.12, `torch==2.6.0+cu126`) + kijai's
`custom_rasterizer-0.1.0+torch260.cuda126-cp312-cp312-win_amd64.whl` (134,777 bytes,
sha256 `A1D0C3E8F463F97AA78104C382617498859064A297AEE161466E6E015418FD3B`):
**the wheel installs** with uv (no compiler needed). `import custom_rasterizer`
first failed only on `ModuleNotFoundError: PIL` (its `io_glb.py` imports Pillow and
needs `pygltflib`), i.e. the wheel needs `pillow pygltflib` added. A retry with those
installed was started but **the casa API stopped answering before its result came back**,
so "imports and loads its CUDA kernel" is **NOT confirmed**. Also unconfirmed: the
leftover `C:\harness\tmp\whltest` venv and the `.whl` in `C:\harness\tmp` may still
exist; delete them (`Remove-Item` those exact paths; the harness agent refuses
`Remove-Item C:\harness\tmp\*`).

## 4. Model table

Sizes are decimal GB from the HF API / files at 2026-12-06. "Gated" = HF requires
accepting terms before download. Personal use is fine under every licence below;
the "commercial limit" column matters only if Devon sells outputs.

### 3D

| Model | HF repo | Gated | Licence | Commercial limit | Size | Windows status |
|---|---|---|---|---|---|---|
| Hunyuan3D 2.1 | `tencent/Hunyuan3D-2.1` | no (card carries an EU-disallowed flag) | Tencent Hunyuan 3D 2.1 Community Licence | **Not licensed in the EU, UK, South Korea** (Territory excludes them; use there is unlicensed). Above 1 M monthly active users a separate Tencent licence is needed. Outputs must not be used to improve other AI models. Military use barred | shape DiT 7.4 + VAE 0.7 + paint 5.9 = **~13.9 GB**, plus RealESRGAN_x4plus 0.07 | shape: nothing to build. paint: cp312 prebuilt wheels (above); needs ~21 GB VRAM |
| Hunyuan3D-2mini | `tencent/Hunyuan3D-2mini` | no | `tencent-hunyuan-community` (2.0 licence; same territory family, confirm text on install) | as above | one variant (mini/fast/turbo, 3.8 GB) + VAE 0.4 = **~4.3 GB** (repo 25 GB has duplicate ckpt/safetensors) | shape only, no extensions in the shape pipeline (unverified by run) |
| Hunyuan3D-2mv / 2 | `tencent/Hunyuan3D-2mv` / `tencent/Hunyuan3D-2` | no | same | same | mv 4.9 GB per variant; Hunyuan3D-2 repo 62 GB (paint 9-14 GB) | shape OK; 2.0 paint wheels are cp312 (kijai) |
| Stable Fast 3D | `stabilityai/stable-fast-3d` | **yes** (auto-approve form) | Stability AI Community Licence | free under **USD 1 M annual revenue** (you + affiliates, direct or indirect); above it, enterprise licence | 4.0 GB | extensions need MSVC (no wheels) |
| SPAR3D | `stabilityai/stable-point-aware-3d` | **yes** | Stability AI Community Licence (same) | same | 7.3 GB | same as SF3D |
| TRELLIS (v1) | `microsoft/TRELLIS-image-large` | no | MIT | none | 3.3 GB | Linux-only upstream; community cp312 wheels for nvdiffrast/spconv etc. Candidate only |
| TRELLIS.2 | `microsoft/TRELLIS.2-4B` | no | MIT (nvdiffrast/nvdiffrec carry their own) | none | 16.2 GB | needs >=24 GB VRAM: **excluded** |
| TripoSG | `VAST-AI/TripoSG` | no | MIT | none | 8.0 GB | pure torch for inference (needs >=8 GB VRAM; full VAE encoder wants `torch-cluster`, not needed) . Best first shape candidate |

### Image

| Model | HF repo | Gated | Licence | Commercial limit | Size | Notes |
|---|---|---|---|---|---|---|
| FLUX.2 Klein 4B (distilled) | `black-forest-labs/FLUX.2-klein-4B` (also `-base-4B`, `-4b-fp8` 4.1 GB, `-4b-nvfp4` 2.5 GB) | no | Apache-2.0 | none | bf16 **7.75 GB** | Text encoder `qwen_3_4b.safetensors` 8.0 GB or fp4 3.9 GB from `Comfy-Org/flux2-klein-4B`; VAE `flux2-vae.safetensors` 0.34 GB from `Comfy-Org/flux2-dev` (`split_files/vae`). Native ComfyUI support + templates (`image_flux2_klein_*`); 4 steps, guidance 1.0. Reported ~8.4 GB VRAM. GGUF: `unsloth/FLUX.2-klein-4B-GGUF` (Q8 4.3 GB) |
| FLUX.2 Klein 9B | `black-forest-labs/FLUX.2-klein-9B` (`-base-9B`, `-9b-fp8` 9.4 GB; also `-9b-kv`) | **yes** (auto) | FLUX Non-Commercial Licence | personal/hobby use allowed; **commercial use of the weights needs a BFL licence**; outputs are yours, but not for training competing models | bf16 18.2 GB | Encoder `qwen_3_8b_fp8mixed` 8.7 GB (`Comfy-Org/flux2-klein-9B`). Needs offload on 12 GB. GGUF `unsloth/FLUX.2-klein-9B-GGUF` (Q6 7.9, Q5 7.0, Q4 5.7 GB); a text-encoder shape error was reported with 9B GGUF (ComfyUI issue 11913). nvfp4 will not run well on Ampere |
| (newer) FLUX.3 image klein | `black-forest-labs/flux-3-image-klein` | yes | "FLUX Kommunity License v1.0" | commercial only below US$5M revenue | not read | Not evaluated; mentioned in case it matters later |
| SDXL base 1.0 | `stabilityai/stable-diffusion-xl-base-1.0` | no | CreativeML Open RAIL++-M | commercial OK, with use restrictions | `sd_xl_base_1.0.safetensors` 6.9 GB | refiner not needed |
| ControlNet Union SDXL | `xinsir/controlnet-union-sdxl-1.0` | no | Apache-2.0 | none | `…_promax.safetensors` 2.5 GB (also non-promax 2.5 GB) | use the promax file; rename into `models\controlnet\` (usage with ComfyUI's stock node not verified) |
| Depth Anything V2 | `depth-anything/Depth-Anything-V2-Small` / `-Base` / `-Large` | no | Small Apache-2.0; Base and Large CC-BY-NC-4.0 | Base/Large non-commercial | 0.10 / 0.39 / 1.34 GB | via `comfyui_controlnet_aux` (Apache-2.0). DA3 (Depth Anything 3) now exists with native ComfyUI nodes (`Comfy-Org/Depth-Anything-3`, small/base Apache-2.0, large/giant CC-BY-NC) |
| SAM 2.1 | `facebook/sam2.1-hiera-{tiny,small,base-plus,large}`; ComfyUI files `Kijai/sam2-safetensors` | no | Apache-2.0 (Kijai conversion licence unverified) | none | large 0.9 GB (fp16 0.45) | node pack `kijai/ComfyUI-segment-anything-2` (Apache-2.0; no CUDA compile needed with postprocessing off) |
| RealESRGAN x4plus | github.com/xinntao/Real-ESRGAN `v0.1.0` release | n/a | BSD-3-Clause | none | ~0.07 GB | native `Load Upscale Model` (spandrel) |
| 4x-UltraSharp | `Kim2091/UltraSharp` | no | CC BY-NC-SA 4.0 | non-commercial | 0.07 GB | |
| 4xNomos8kSC | `Phips/4xNomos8kSC` | no | CC BY 4.0 | none | 0.03 GB | |

Unverified: Kijai SAM2 conversion licence; 9B-kv variants; whether Union promax
needs special ComfyUI handling; Tencent 2.0 licence text for the 2mini/2mv repos.

## 5. Disk estimate

Downloads for the plan (Klein 4B bf16 + encoder 8 + VAE; SDXL 7 + union 2.5; Klein 9B
fp8 + encoder ~18 if wanted; Hunyuan3D 2.1 14; 2mini 4.3; TripoSG 8; SF3D/SPAR3D 11;
DA/SAM/upscalers ~3): **~85-100 GB of weights** if everything is fetched, ~45 GB for a
useful core (Klein 4B, SDXL+union, Hunyuan 2.1, utilities). Add uv cache (~9 GB now, up
to ~25 GB with more torch builds), venvs (~1-6 GB each, hardlinked), outputs. Total
**~120-150 GB** at the top end; C: has ~749 GB free (probe), so fine. Currently used by
the harness: ~9.5 GB (cache + Pythons).

## 6. "Devon must do" (exact, minimal)

1. **Runner config** (this is the only thing blocking the casa project): add the project
   `harness` -> `C:\Users\devsw\harness` to the homepc runner's `config.jsonc`
   `"projects"` array by hand, one project per line like the existing entry (the API
   refuses because the array is not laid out one per line), or tell the manager the
   layout to normalise. Nothing else is needed to keep working: sessions in project
   `home` can already use `C:\harness`.
2. **Hugging Face account steps (only if wanted; nothing is needed for the first
   phases, which use only ungated models):**
   - Accept the licence on each page you want: SF3D
     `https://huggingface.co/stabilityai/stable-fast-3d`, SPAR3D
     `https://huggingface.co/stabilityai/stable-point-aware-3d`, FLUX.2 Klein 9B
     `https://huggingface.co/black-forest-labs/FLUX.2-klein-9B`.
   - Create a **read** token (Settings -> Access Tokens -> Read) and save it on homepc
     only, as `C:\harness\secrets\hf_token` (one line, the token, nothing else).
3. **VS Build Tools and CUDA Toolkit: not needed now.** Only if SF3D/SPAR3D become
   wanted, run elevated (PowerShell as Administrator):
   ```
   winget install --id Microsoft.VisualStudio.2022.BuildTools --override "--passive --wait --add Microsoft.VisualStudio.Workload.VCTools --includeRecommended"
   ```
   The CUDA Toolkit is not required for anything evaluated; if a future engine does
   (`winget install --id Nvidia.CUDA`, match the torch CUDA version, 12.6 or 12.8),
   it is a separate decision.
4. Optional: `LongPathsEnabled=1` (elevated) is not needed; paths are kept short.

Devon's own decisions to be aware of: using Hunyuan3D in the EU/UK/South Korea is not
licensed (he is in the US per the design doc, so fine); SF3D/SPAR3D and Klein 9B are
free for personal use, and the commercial thresholds above apply only if outputs are sold.

## 7. Sources

HF API / model cards for each repo above; Tencent LICENSE (github.com/Tencent-Hunyuan/Hunyuan3D-2.1);
Stability LICENSE.md (Stability-AI/stable-fast-3d); BFL FLUX Non-Commercial licence v2.1
(read via the unsloth GGUF repo copy); docs.comfy.org flux-2-klein and depth-anything-3;
kijai/ComfyUI-Hunyuan3DWrapper `wheels/`; visualbruno/ComfyUI-Hunyuan3d-2-1.
