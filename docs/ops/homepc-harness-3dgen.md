# homepc harness: 3D generators (WP5)

Done 2026-12-06 by workers `d769364d` (started; ran out of budget) and `3b69b595` (finished), through a casa
session on the `homepc` runner (user `devsw`, non-admin, nothing elevated, no GUI, no security/power changes).
Design: `docs/image-3d-harness.md` §2.4–2.5, §8, §12. Toolchain: `homepc-harness-toolchain.md`.

Code: `scripts/harness/engines/{hunyuan3d21,sf3d,spar3d}`, `scripts/harness/engines/candidates/{triposg,hunyuan3d2mini,_lib}`,
`scripts/harness/workflows/3d.*`. Tests (CT105, no GPU):
`cd scripts/harness && timeout 1800 .venv/bin/python -m pytest -q tests engines/hunyuan3d21/tests engines/comfyui/tests`.

## 1. What is installed (all through the daemon install hook: `harnessctl install engine <id>`)

| Engine | State in capabilities | Runtime | Upstream | Weights (HF revision pinned in weights.json) |
|---|---|---|---|---|
| `hunyuan3d21` | installed, healthy | venv Py 3.12.16, torch 2.6.0+cu126, diffusers 0.30.0, transformers 4.46.0 | Tencent-Hunyuan/Hunyuan3D-2.1 @ `82920d643c0d` | `tencent/Hunyuan3D-2.1` @ `0b94677654c5`: DiT 7.4 GB (+ a 7.4 GB safetensors copy made at install), VAE 0.7, paint 6.9, DINOv2-giant 4.6, RealESRGAN 0.07; rembg BiRefNet 1.0 + U2Net 0.2 |
| `candidates/triposg` | installed, healthy | own venv Py 3.12, torch 2.6.0+cu126, diffusers 0.33.1, transformers 4.51.3 | VAST-AI-Research/TripoSG @ `fc5c40990181` | `VAST-AI/TripoSG` @ `2c1c516d22d5`, 8.0 GB |
| `candidates/hunyuan3d2mini` | installed, healthy | **no venv of its own**: runs on hunyuan3d21's venv and its hy3dshape code | (same clone) | `tencent/Hunyuan3D-2mini` @ `f90a0f7df7d5`: mini 3.8, mini-turbo 3.8, turbo VAE 0.4 GB |
| `comfyui` | installed (records the existing `C:\ComfyUI`, never restarts it) | WP4's engine | | |
| `sf3d`, `spar3d` | **not installed: gated** (Devon's step, §6); install fails visibly saying so | venv Py 3.12, torch 2.5.1+cu124 | Stability-AI stable-fast-3d @ `ff21fc491b4d` / stable-point-aware-3d | `stabilityai/stable-fast-3d` @ `f0c9a8ffd62c` (4.0 GB), SPAR3D 7.3 GB |

Prebuilt Windows wheels (no compiler on homepc), pinned by URL + sha256 in each `uv.lock`:

| Wheel | sha256 | Notes |
|---|---|---|
| `custom_rasterizer-0.1-cp312-cp312-win_amd64.whl` (visualbruno/ComfyUI-Hunyuan3d-2-1 @ `a0b26fbb`, `hy3dpaint/custom_rasterizer/dist`) | `010da631…01d225` | **sm_86 code**. The previously pinned kijai `…+torch260.cuda126` wheel (`a1d0c3e8…`) carries **only sm_89** code: on the A2000 its CUDA kernel silently drew nothing (CPU path fine). Found by the health check; the strings in the .pyd show the arch. |
| `mesh_inpaint_processor-0.0.0-cp312-cp312-win_amd64.whl` (visualbruno @ `a0b26fbb`) | `944ca6b7…5e11d91` | CPU extension |
| `texture_baker-0.0.1-cp312-cp312-win_amd64.whl` (YanWenKun/Comfy3D-WinPortable `r7-wheels`) | `e5fe916b…3afece8` | SF3D/SPAR3D. Tested on the A2000 in a throwaway venv (torch 2.5.1+cu124): imports, **CUDA rasterise = CPU rasterise (1301 px each)** |
| `uv_unwrapper-0.0.1-cp312-cp312-win_amd64.whl` (same release) | `36135e16…0519292` | imports |
| torch 2.6.0+cu126 / torchvision 0.21.0+cu126 | `b10c39c8…49924` / `600c1857…411f9` | download.pytorch.org cu126 |
| torch 2.5.1+cu124 / torchvision 0.20.1+cu124 (sf3d/spar3d) | `3c3f705f…f1a6` / `0f6c7b3b…f0e5` | cu124 |

### Windows findings that shaped the code

- **WDDM counts GPU allocations as process commit.** harnessd caps a GPU step's Job Object at 20 GB commit.
  Upstream Hunyuan3D `from_single_file` holds the 7.4 GB checkpoint in RAM, builds the 3.3B DiT on the CPU
  (fp32), then copies it to the GPU: 20.5 GB → killed by the cap. Measured on homepc (private bytes): plain load
  12.1 GB after `torch.load`, 19.8 GB after building, 18.9 GB after `.to(cuda)` (the GPU copy is charged too).
  Fix: `install.py` converts the `.ckpt` once to safetensors (`<part>.<param>` keys) and `ops/shape.py
  load_pipeline()` builds the modules in fp16 **directly on the GPU** and streams each tensor from the
  memory-mapped file.
- **BiRefNet background removal (rembg, ONNX, CPU)** grew onnxruntime's CPU arena past the 8 GB CPU-class cap
  (one 822 MB buffer request failed). The arena and memory-pattern planning are now off. The 3D workflows also
  let the shape op do the cut-out itself (GPU class) and pass `shape/image` downstream, so they have no separate
  CPU rembg step.
- **Windows Application Control** (a security policy on homepc; not changed, not bypassed) blocks four
  pymeshlab plugin DLLs in the venvs: `io_gltf.dll`, `filter_create.dll`, `filter_cubization.dll`,
  `filter_quality.dll` ("An Application Control policy has blocked this file"). pymeshlab still imports; the
  engines never use those plugins (GLB I/O is trimesh; decimation is `fast-simplification` or pymeshlab's
  quadric filter, which loads). trimesh's own `simplify_quadric_decimation` needs open3d (not installed), so
  texture uses `fast-simplification`.
- **2.0-family turbo VAE** checkpoints carry only the decoder; 2.1's `ShapeVAE` also builds an encoder, so
  2mini loads it non-strict and refuses anything missing other than encoder keys.

<!-- BENCH -->

## 4. Licences and commercial limits (read from the files at the pinned revisions, 2026-12-06)

Devon's use is personal, in the US: every model below is fine for that. The limits matter only if outputs are sold
or the use moves to an excluded territory. A Library save records the model, so this stays checkable.

| Model | Licence (file) | Commercial use | Territory | Other terms that bite |
|---|---|---|---|---|
| Hunyuan3D 2.1 (shape + paint) | Tencent Hunyuan 3D 2.1 Community Licence (`tencent/Hunyuan3D-2.1` LICENSE) | allowed within the licence | **does not apply in the EU, UK or South Korea**; any use or output there is unlicensed | above **1 M monthly active users** (on the release date) a Tencent licence is needed; outputs/results **must not be used to improve any other AI model**; acceptable-use policy |
| Hunyuan3D-2mini / mini-turbo | Tencent Hunyuan 3D **2.0** Community Licence (`tencent/Hunyuan3D-2mini` LICENSE, confirmed) | same | same exclusions | same terms |
| TripoSG | MIT (code repo LICENSE, HF card `license: mit`) | yes, no limit | none | keep the notice |
| Stable Fast 3D / SPAR3D | Stability AI Community Licence (2024-07-05; `LICENSE.md` at the pinned revision) | free while **you + affiliates have < USD 1 M annual revenue** (direct or indirect); above that the licence ends and an Enterprise licence is needed | none | gated on HF (accept the licence form) |
| TRELLIS (not installed) | MIT weights/code | yes | none | its renderers depend on nvdiffrast (NVIDIA Source Code Licence: non-commercial) and diff-gaussian-rasterization (Inria, non-commercial) |
| rembg BiRefNet-general / U2Net (background removal) | MIT / Apache-2.0 | yes | none | (BRIA RMBG-1.4, which TripoSG upstream uses, is non-commercial; replaced by BiRefNet) |
| RealESRGAN x4plus (texture views) | BSD-3-Clause | yes | none | |

## 5. TRELLIS on homepc (assessed, not installed)

TRELLIS-image-large (MIT, 3.3 GB) needs spconv, a sparse-attention backend (xformers or flash-attn), kaolin,
nvdiffrast, diffoctreerast and diff-gaussian-rasterization. On Windows + Python 3.12 + no MSVC: spconv publishes
Windows wheels only up to cp311; nvdiffrast/diffoctreerast/diff-gaussian-rasterization have no official Windows
wheels (community builds exist for specific torch/CUDA/GPU combos, e.g. Blackwell-only cp312 sets, or installers
that still require VS Build Tools). Published VRAM is ~16 GB; community low-VRAM forks claim 8–12 GB with fp16.
Verdict: **not plausible without a compiler** in this WP (it would mean a third torch stack in a py3.11 venv
plus four unofficial binary wheels of unknown arch, like the sm_89-only rasterizer that silently failed here),
and it would not beat what is installed on any axis we need: Hunyuan3D 2.1 / 2mini cover shape, Hunyuan paint
covers texture. Revisit only if VS Build Tools get installed (Devon's elevated step) and a texture-quality gap
shows up. TRELLIS.2 needs >= 24 GB: excluded.
