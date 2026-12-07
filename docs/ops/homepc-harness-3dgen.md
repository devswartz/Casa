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
- **Windows Application Control** (a security policy on homepc; not changed, not bypassed) blocks four unsigned
  PyMeshLab plugin DLLs (`io_gltf.dll`, `filter_create.dll`, `filter_cubization.dll`, `filter_quality.dll`) and
  **each load attempt pops a Windows Security warning on Devon's screen** ("Part of this app has been blocked:
  Python may not load filter_create.dll"). The early shape runs (upstream hy3dshape post-processing, which is
  PyMeshLab) triggered it. Now: **PyMeshLab is removed from the hunyuan3d21 and TripoSG venvs**, `genlib` puts a
  stub `pymeshlab` module in place (hy3dshape's package `__init__` imports its PyMeshLab post-processors; the stub
  lets that import succeed and raises if anything calls it), and post-processing is `genlib.clean_mesh`: trimesh
  (merge vertices, drop degenerate/duplicate faces, drop components < 0.5 % of faces) + `fast-simplification`
  (quadric reduction). The output meta names it: `meta.postprocess.postprocess_backend`. The install smoke test
  fails if a `pymeshlab` distribution is present, and a CT105 test keeps `import pymeshlab` out of these engines.
  **Do not re-run old jobs or scripts that import PyMeshLab on homepc** (anything before commit `725880e`), and
  do not add PyMeshLab to a generator venv. trimesh's own `simplify_quadric_decimation` needs open3d (not
  installed), so texture also uses `fast-simplification`.
- **2.0-family turbo VAE** checkpoints carry only the decoder; 2.1's `ShapeVAE` also builds an encoder, so
  2mini loads it non-strict and refuses anything missing other than encoder keys.

## 2. Benchmarks (homepc: RTX A2000 12 GB, driver 596.51, 64 GB RAM; 2026-12-06; seed 1234)

Every row is a **real harnessd job** (workflow through the daemon, GPU lock, Job Object caps), so the figures
include the daemon's overhead. Inputs (`samples/3dgen/inputs/`, generated earlier on homepc, no copyrighted
material): `teapot.png` (ceramic teapot with a cane handle: thin handle + spout), `fox.png` (painted figurine:
organic, ears, tail), `chair.png` (ladder-back chair: thin legs and slats). One run per configuration (no
cold/warm split: every step is a fresh process, so every run is "cold" for the model, warm for the OS file
cache). "load" and "run" are the adapter's own phase timers; "total" is the step's wall time including Python
start and imports. VRAM: `torch` = `max_memory_allocated` / `max_memory_reserved`; `device` = NVML peak used
(sampled by the adapter) including ~0.5–0.7 GB baseline (desktop + idle ComfyUI). **reserved > 12 GB means
the driver's sysmem fallback absorbed the overflow** (works, slower). Commit = Windows private bytes (what
harnessd's 20 GB cap measures; GPU allocations are charged to it under WDDM).

### Shape (image -> untextured mesh)

| Model / setting | Input | load s | run s | step total s | torch alloc / reserved GB | device GB | commit GB | tris (raw → after floaters) | watertight | Quality notes (12-view clay previews) |
|---|---|---|---|---|---|---|---|---|---|---|
| hunyuan3d21, 50 steps, octree 384, flashvdm (default) | teapot | 12.2 | 113.9 | 151 | 8.3 / 10.9 | 11.6 | 13.7 | 1.53 M → 807 k | yes | best overall: crisp handle, spout, lid knob |
| ″ | fox | 12.5 | 118.1 | 155 | 8.7 / **15.7** | 12.2 | – | 1.70 M → 889 k | yes | best organic detail (ears, chest fur, toes) |
| ″ | chair | 13.4 | 112.7 | 150 | 8.2 / 9.8 | 10.4 | – | 877 k → 493 k | yes | all 4 legs + 2 slats clean |
| hunyuan3d21, octree **512** | chair | 13.5 | 119.3 | 157 | 9.1 / 12.1 | 12.2 | – | 1.60 M → 869 k | yes | indistinguishable from 384 at preview scale; ~2× tris |
| candidates/hunyuan3d2mini **turbo** (5 steps, octree 380, turbo VAE) | teapot | 41.9 | **10.8** | 77 | 4.6 / 5.3 | 6.1 | – | 1.58 M → 831 k | yes | very close to 2.1; slightly softer |
| ″ | fox | 35.1 | 10.1 | 67 | 4.6 / 5.3 | 6.1 | – | 1.36 M → 714 k | yes | softer face/fur than 2.1, same silhouette |
| ″ | chair | 34.9 | 8.3 | 65 | 4.6 / 5.3 | 6.1 | – | 709 k → 426 k | yes | clean, as good as 2.1 here |
| candidates/hunyuan3d2mini base (30 steps) | chair | 40.6 | 14.3 | 79 | 4.9 / 7.4 | 8.1 | – | 675 k → 405 k | yes | same as turbo on this input |
| candidates/triposg (50 steps, octree depth 9, scikit-image MC) | teapot | 28.9 | 81.6 | 135 | 5.7 / 8.9 | 9.7 | 7.0 RAM | 2.76 M | no (1 hole) | sharp, but visible marching-cubes terracing on smooth surfaces |
| ″ | fox | 12.2 | 79.6 | 115 | 5.7 / 9.2 | 10.0 | – | 2.63 M | no (6 holes) | good detail; terracing; wood-grain-like carving copied from texture |
| ″ | chair | 12.0 | 72.3 | 107 | 5.6 / 8.1 | 8.9 | – | 1.53 M | yes | crisp, but carved the wood grain into the seat |
| hunyuan3d21 `low_vram` (num_chunks 4000, octree 256) | fox | 14.7 | 106.9 | 147 | 7.8 / 9.5 | 10.2 | – | 727 k → 391 k | yes | stays inside physical VRAM; coarser (half the tris) |

### Texture (mesh + reference -> PBR GLB), hunyuan3d21 `texture` on the hunyuan3d21 default meshes

Staged: simplify to 40 k faces + xatlas UVs → 6 views selected → DINOv2-giant (freed) → multiview PBR UNet,
15 steps, 512 px (freed) → RealESRGAN x4 (freed) → bake at 2048 render into 4096 (supersampled), downsampled to a
2048 atlas → inpaint → GLB (albedo + glTF metallic-roughness).

| Setting | Input | prep s | load s | run s | bake s | step total s | torch alloc / reserved GB | device GB | commit GB | UV coverage | Quality notes |
|---|---|---|---|---|---|---|---|---|---|---|---|
| defaults (6 views, 512, 15 steps, render 2048, SR on, 2048 atlas) | teapot | 7.7 | 37.6 | 96.6 | 30.2 | 176 | 11.6 / **15.5** | 12.2 | 15.6 | 62 % | excellent: glaze colour, cane handle, rim band all right |
| ″ | fox | 9.8 | 33.8 | 98.8 | 30.2 | 177 | 11.5 / 15.5 | 12.2 | – | 60 % | very good: orange/white/black placed correctly front and back; glossy |
| ″ | chair | 3.7 | 35.4 | 99.1 | 34.2 | 177 | 11.5 / 15.5 | 12.2 | – | 48 % | correct wood colour, grain mostly lost (flat orange) |
| offload = model / sequential (diffusers) | teapot | – | – | – | – | – | – | – | 18.7 at load | – | **fails**: the upstream custom pipeline breaks under diffusers CPU offload (device mismatch in `encode_images`; meta tensors). Removed from the schema |
| `low_vram`: render 1024, no supersample, no RealESRGAN | teapot | 8.1 | 34.5 | 84.9 | 8.3 | 139 | 11.1 / 15.1 | 12.2 | 14.9 | 61 % | close to default at preview scale; faster bake. **Does not lower the peak**: the peak is the multiview UNet stage (6 views × 512, albedo + MR), which no offload mode can shrink |

**End-to-end** `3d.image_to_asset` (fox, defaults): shape 156 s + repair 14 s + texture 180 s + validate 3 s +
previews 27 s ≈ **6.5 min**, finals: textured GLB (40 k tris, 2048 atlas), albedo, validation report, contact
sheet. `3d.image_to_mesh.hunyuan21` (teapot): shape 151 + repair 12 + validate 5 + previews 26 ≈ **3.3 min**.

**No-PyMeshLab verification** (commit `81e92b5`, engines reinstalled through the daemon, venvs checked free of
`pymeshlab`): `3d.image_to_mesh.hunyuan21` teapot (shape 157 s, 807 k tris, watertight), `…hunyuan2mini` fox
(shape 46 s, 714 k), `…triposg` chair (shape 126 s, 1.53 M) all `done`, `meta.postprocess.postprocess_backend =
"trimesh"`, identical triangle counts to the earlier PyMeshLab post-processing, no App Control lines in any step log.

## 3. Recommended defaults (and why)

- **Detail shape default: `3d.image_to_mesh.hunyuan21`** (Hunyuan3D 2.1, 50 steps, octree 384). Best surface
  detail on all three inputs, always watertight after floater removal, ~2.5 min per shape step, fits 12 GB.
  Octree 512 costs ~5 % more time and VRAM right at the limit for no visible gain at preview scale: keep 384.
- **Fast shape / iteration: `3d.image_to_mesh.hunyuan2mini` (turbo)**: **~10 s** of generation (≈ 1 min step
  with model load), 6 GB VRAM, quality close to 2.1 (a little softer on organic detail). Use it for previews and
  for choosing among image variants, then rerun the winner on 2.1. The base (30-step) variant was not better.
  Candidate status: it wins on speed (§2.5 rule 6), so promotion to a top-level engine is justified.
- **TripoSG: keep as a candidate, not a default.** MIT licence (the only shape model here without territory or
  revenue limits) and sharp edges, but 2–3× the triangles, not always watertight, terracing from the
  compiler-free marching-cubes shim (upstream's `diso` needs MSVC + CUDA toolkit), and it carves texture
  patterns (wood grain) into the geometry. Use it when the licence matters (selling outputs, EU/UK/KR use).
- **Texture default: `3d.texture.hunyuan21` / `3d.image_to_asset`** (Hunyuan 2.1 PBR paint, staged). Fits the
  A2000 at defaults (11.5 GB torch peak; the driver's sysmem fallback absorbs the reserved overflow), ~3 min,
  quality is very good. The `3d.texture.project` (ComfyUI projection) fallback is not needed for VRAM reasons.
- **Fast textured asset**: `3d.image_to_asset.sf3d` once Devon has done the HF steps (§6); until then
  `3d.image_to_asset` (2.1 shape + paint, ~6.5 min end to end) is the textured path.
- Workflows are not changed silently: these defaults are what the 1.0.0 workflows already do.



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

## 6. What Devon must do (only for SF3D / SPAR3D; nothing else is needed)

**Checked 2026-12-06 (final integration):** `C:\harness\secrets\hf_token` exists and is valid (`whoami-v2` 200), but
`HEAD …/resolve/main/model.safetensors` returns **403 on both** `stabilityai/stable-fast-3d` and
`stabilityai/stable-point-aware-3d` (both `gated: auto`): the token's account has not accepted either licence form yet.
So step 1 below is the only thing missing; no install, benchmark or quality note for SF3D/SPAR3D exists yet. After
Devon accepts, run `harnessctl install engine sf3d` and `… spar3d`, then one `3d.image_to_asset.sf3d` job on
`samples/3dgen/inputs/fox.png` and record time / VRAM / quality in §2.

Both are gated on Hugging Face and the harness never works around gating. Their install jobs currently fail with
`model_missing: sf3d is gated on Hugging Face and cannot be installed yet. Devon's steps: a Hugging Face read
token at C:\harness\secrets\hf_token (one line, nothing else). Nothing was installed.`

1. Sign in to huggingface.co and accept the licence form on **both** pages (Stability AI Community Licence; free
   under USD 1 M annual revenue):
   - https://huggingface.co/stabilityai/stable-fast-3d
   - https://huggingface.co/stabilityai/stable-point-aware-3d
2. Create a **read** token (Settings → Access Tokens → New token → type *Read*).
3. On homepc save it as `C:\harness\secrets\hf_token`: one line, the token only. It is read only by the install
   hook, never sent anywhere but huggingface.co.
4. Tell the manager; a worker then runs `harnessctl install engine sf3d` and `… spar3d` (the hook checks the
   token *and* the licence acceptance live and says which is missing).

No compiler is needed: the prebuilt `texture_baker`/`uv_unwrapper` wheels import and their CUDA kernel draws the
same pixels as the CPU path on the A2000 (tested in a throwaway venv; the engines' health op repeats that check).
VS Build Tools / CUDA Toolkit remain **not needed** (TRELLIS would need them, §5).

## 7. Operating notes

- Deploy to homepc: `C:\harness\src` fast-forwards from git bundles of the integration branch (worker
  `3b69b595` used `refs/wp5deploy/src`); harnessd restarts itself when idle. Changing an engine's `uv.lock`
  marks it `needs_install` (and `candidates/hunyuan3d2mini`, which shares hunyuan3d21's lock): re-run
  `harnessctl install engine hunyuan3d21` then `… candidates/hunyuan3d2mini`.
- The hunyuan3d21 install converts the DiT `.ckpt` into `model.fp16.safetensors` (+7.4 GB) once; shape refuses
  to run without it (`model_missing`, says to reinstall).
- Step stderr carries `@@mem <stage> commit=… cuda_reserved=…` lines (and `metrics.commit_mb`), so a step killed by
  the 20 GB cap shows how far it got.
- Outputs are large: 2.1 shape GLBs are 15–30 MB (0.5–0.9 M tris), TripoSG 30–50 MB. Set `max_faces` on the
  shape workflows when that matters; the texture stage simplifies to 40 k faces anyway.

## 8. Samples on CT105

`/home/agent/harness-dev/samples/3dgen/` (~19 MB; also `tex_lowvram_teapot/`): `inputs/` (the three bench images), and per model/setting
folders with the 12-view `contact.png` (and `validation.json` where fetched): `h21_*`, `h21_o512_chair`,
`2mini_turbo_*`, `2mini_base_chair`, `triposg_*`, `tex_*` (textured contact sheets; `tex_fox/mesh.glb` is the
textured 40 k-tri GLB with a 2048 atlas; `tex_teapot/albedo.png` an atlas). Full outputs stay on homepc under
`C:\harness\jobs\<id>` (job ids in the WP5 report).

## 9. Open issues

- Texture and the fox shape exceed 12 GB *reserved* (driver sysmem fallback). It works and is only slightly
  slower, but if Devon is using the GPU at the same time it can OOM: the step then fails visibly (`cuda_oom`)
  and `low_vram` (smaller render/bake, no super-resolution; shape: smaller decode chunks, octree 256) is the
  retry. diffusers CPU offload is not an option for the paint pipeline (breaks upstream's custom pipeline).
- Shape `offload: model` (hy3dshape's own `enable_model_cpu_offload`) is untested on homepc.
- TripoSG uses a scikit-image marching-cubes shim instead of `diso` (no compiler): visible terracing.
- `3d.image_to_asset` cannot switch to SF3D by itself (workflows have no conditionals); callers pick
  `3d.image_to_asset.sf3d` when capabilities list it.
- Windows Application Control blocks PyMeshLab plugin DLLs and shows Devon a popup on every load (§1). The
  generator engines no longer ship or load PyMeshLab; the geometry engine's fallback is worker 25ef7481's.
- Texture: the `low_vram` variant shortens the bake but cannot lower the multiview peak (§2).
