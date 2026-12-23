# Image & 3D harness (architecture)

Status: **built** (see "Status as built" below; the sections after it are the original design plus per-WP "as built" notes). Owner of the design: the Casa manager. This is
the contract that separate workers implement in parallel (work packages in
§14). Builds on the image generator, which already exists (worker 61e75a7d,
`docs/image-gen.md`): ComfyUI portable at `C:\ComfyUI`, runner op `comfy`,
MCP tools `generate_image` / `comfy_run` / `comfy_status`. This design does not
replace any of it.

**What it is.** A headless image and 3D generation harness on **homepc**
(Windows 11, RTX A2000 12 GB, Ampere sm_86). Claude does the reasoning,
planning and refinement through MCP tools. The harness runs engines, keeps
every artefact, measures results and reports numbers. It has no local
reasoning agent and needs no GUI.

**Fixed constraints** (Devon's): homepc stays usable. Auto-start is gentle.
No power-setting changes, nothing holds the PC awake, no firewall or security
changes, nothing listens on the LAN. Fail visibly and never act on bad data.
Credential steps (Hugging Face licences and tokens) are Devon's.

**homepc facts** (probed 2026-12-06, `docs/ops/homepc-harness-probe.md`):
Windows 11 Pro build 26300; Intel i9-14900, 24 cores / 32 threads; 64 GB RAM;
RTX A2000 12 GB with ~10.8 GB free at idle (Devon's desktop apps hold the
rest), driver 596.51 / CUDA 13.2; one drive `C:` with ~749 GB free; Blender
5.2.1 LTS installed system-wide (the harness does not use it); **no** Python,
MSVC, CUDA toolkit, uv, ffmpeg or 7-Zip; the agent runs as non-admin `devsw`;
`LongPathsEnabled=0`, so every root stays short (`C:\harness`).

---

## Status as built (2026-12-06)

Everything below runs on homepc (RTX A2000 12 GB) as `harnessd` (task `casa-harness`, code `C:\harness\src`, fed by
git bundles until the branch reaches main). Final integration pass on CT105: casa 1540 pass / 1 skip, runner 309 pass, harness +
hunyuan3d21 + comfyui 281 pass / 1 skip, geometry engine 70 pass / 1 skip, blender engine 28 pass. Deployed to homepc at `5725c41`; capabilities saved at `/home/agent/harness-dev/samples/capabilities.json`.

**Not live yet**: casa-side WP7 (`src/harness*.ts`, `runner/src/harness.mjs`, the MCP tools) is merged on the branch but
**not deployed** to CT117 (`/opt/casa` has no `src/harness-routes.ts`), and the runners are not updated. Until Devon's
manager deploys casa and updates the runners, the tools below do not exist for agents; the daemon itself is
reachable only on homepc (`127.0.0.1:8189`, `harnessctl`). No end-to-end job through the casa path has run.

### What works (measured on homepc)

- Daemon, job queue, GPU lock shared with ComfyUI, Job Object memory caps, self-restart when idle, manifest, validation,
  previews, assets, Library saves (casa side). Capabilities: **blender, comfyui, geometry, hunyuan3d21, triposg,
  hunyuan3d2mini healthy; sf3d, spar3d not installed (gated); `flux2.klein.9b` not installed (gated)**. 28 workflows.
- Geometry: PyMeshLab probe `ok` (58/58 plugins load, 0 missing filters, `degraded: false`). If App Control ever blocks
  plugins, capabilities flips `degraded: true`, lists `degraded_ops`, and ops use `fast_simplification` / trimesh.
- Image: generate / edit / img2img / inpaint / controlnet / depth / normal / heightmap / segment / upscale / tileable /
  reference_views. 3D: image to mesh (3 generators), texture (Hunyuan PBR paint or ComfyUI projection), repair + validate,
  relief from image, CAD (`cad.part`, `print.from_cad`), `print.prepare` (STL/3MF in mm with a profile check),
  `game.asset` (LODs, collision, baked textures), `game.character` (rigged GLB).

### How an agent calls it (MCP tools, once casa is deployed; §10.3/§10.4)

| Tool | Main args |
|---|---|
| `harness_capabilities` | `{refresh?, engine?}` |
| `harness_run` | `{workflow \| steps \| reproduce, params?, inputs?: [{name, path \| library_id \| job+file \| asset \| upload}], save?, project?, title?, wait? (default true, <= 20 min), wake?, download_dir?}` |
| `harness_script` | `{engine, code \| script_path, args?, inputs?, outputs?, gpu?, timeout_s?}` (blender / cadquery / geometry scripts) |
| `harness_job` | `{id, wait?, action?}` job + manifest + validation summary |
| `harness_file` | `{action: get\|put\|list, job?, path?, local_path?}` |
| `harness_cancel` / `harness_save` / `harness_assets` | `{id}` / `{job, outputs[], project?, title?, note?}` / `{action: list\|get\|add\|remove, ...}` |

Typical: `harness_capabilities` first, then `harness_run {workflow:"3d.image_to_asset", inputs:[{name:"image", path:"fox.png"}], save:true}`;
read the validation verdict and the contact sheet from `download_dir`. `generate_image` / `comfy_run` / `comfy_status` are unchanged and
share the GPU lock.

### Benchmarks and chosen defaults (homepc, single runs, seed 1234; detail in §12.1 and `docs/ops/homepc-harness-3dgen.md`)

| Model | Task | Time | Peak VRAM (device GB) | Notes / verdict |
|---|---|---|---|---|
| FLUX.2 Klein 4B bf16 | text to image 1024², 4 steps | 78-93 s (~30-60 s is model load) | 8.1 | **default image model** (Apache-2.0); edit 75 s (8.5 GB) |
| SDXL base 1.0 | 1024², 30 steps | 85 s | 10.2 | RealVisXL V5 is faster (54 s, 5.5 GB): the photoreal / controlnet / inpaint base |
| SDXL + ControlNet-Union | depth or canny hint | 51-56 s | 7.9 | |
| Klein 4B inpaint / SDXL inpaint | 1024 crop | 78 s / 56 s | 8.5 / 5.5 | |
| FLUX.1-dev fp8 / Fill-dev fp8 | 512², 20 steps | 81 s / 107 s | 11.1 / 11.8 | non-commercial; only when named; stop other GPU users |
| Depth Anything V2 Small / Marigold | depth | 7 s / 12 s | 0.6 / 6.0 | DA2 Small default; Marigold when commercial-safe normals are needed |
| RealESRGAN x4 / Ultimate SD Upscale | 1024² to 4096² / 1536² | 14 s / 131 s | 4.5 / 5.5 | |
| `image.reference_views` | 4 views | 136 s | 8.2 | views drift (see limits) |
| Hunyuan3D 2.1 shape | 50 steps, octree 384 | 151 s step (114 s run) | 11.6 (fox 12.2) | **default shape**: best detail, watertight after floater removal |
| Hunyuan3D-2mini turbo | 5 steps | 65-77 s step (**~10 s run**) | 6.1 | **fast / iteration shape**; slightly softer |
| TripoSG | 50 steps | 107-135 s | 8.9-10 | candidate only: MIT, but terracing and 2-3x triangles |
| Hunyuan3D 2.1 paint (PBR texture) | 6 views, 512, 2048 atlas | **176 s** | **11.5 torch / 12.2 device** | **default texture**; fits with the driver's sysmem fallback |
| `3d.image_to_asset` (shape + repair + paint + validate + previews) | fox | ~6.5 min | 12.2 | default textured asset |
| `3d.image_to_mesh.hunyuan21` end to end | teapot | ~3.3 min | 11.6 | |
| SF3D / SPAR3D | image to textured GLB | not measured | | gated: not installed (Devon's step below) |

Defaults follow the workflows' 1.0.0 parameters: licence-permissive first (Klein 4B, DA2 Small), best measured quality
second, and the fast variant for choosing among candidates before spending 3 minutes on the winner.

### Licences (commercial limits; Devon's personal use in the US is fine for all)

| Model | Commercial use |
|---|---|
| Klein 4B, ControlNet-Union, SAM 2.1, Florence-2, RealESRGAN, TripoSG (MIT), Blender outputs | yes |
| SDXL / RealVis / Marigold | yes, with RAIL++-M use restrictions |
| Hunyuan3D 2.1 and 2mini | within the Tencent community licence: **not in the EU, UK or South Korea**; licence needed above 1 M MAU; outputs must not train another AI model |
| SF3D / SPAR3D | free below **USD 1 M annual revenue**, Enterprise licence above |
| FLUX.1-dev / Fill-dev, DSINE, 4x-UltraSharp, Depth Anything V2 Base | **no** (non-commercial) |

### Known limits

- **Windows App Control / PyMeshLab**: App Control blocks 4 unsigned PyMeshLab plugin DLLs and each load pops a warning on
  Devon's screen. Generators run without PyMeshLab (trimesh + fast-simplification). The geometry engine probes PyMeshLab once
  at install; on 2026-12-06 the probe passed (58/58 plugins), so the full path is used, and the probe can be re-run
  (`health {probe_backends:true}`); if it ever reports blocked, ops fall back visibly (`degraded`).
- **Paint VRAM headroom**: 12.2 GB device peak on a 12 GB card; the driver's sysmem fallback absorbs it. With Devon's apps
  on the GPU it can `cuda_oom` (visible); retry with `low_vram` (it shortens the bake, it cannot lower the multiview peak).
- **TripoSG terracing**: scikit-image marching cubes replaces `diso` (no compiler): visible stair-steps, some holes.
- **Linear workflows**: no conditionals, so `3d.image_to_asset` cannot choose SF3D by itself; callers pick the
  `.sf3d` variant when capabilities lists it. Scripts and `open` jobs cover everything non-linear.
- **`image.reference_views` drift**: the four views are independent samples; shape and details (a spout) change between them.
  Best effort; use `3d.texture.project` knowing the same applies.
- GPU is shared with Devon: the harness refuses to start while he is using it (`gpu_busy_devon`).

### Devon's remaining steps

1. Accept the Stability AI licence on **https://huggingface.co/stabilityai/stable-fast-3d** and
   **https://huggingface.co/stabilityai/stable-point-aware-3d** (the token at `C:\harness\secrets\hf_token` is valid but returns 403
   on both files until each page's form is accepted; both are auto-approved). Then a worker runs `harnessctl install engine sf3d` / `spar3d`.
2. Optional: accept the FLUX.2 [klein] 9B licence if the 9B model is wanted (`flux2.klein.9b`, not installed).
3. Deploy casa (WP7) and update the runners; only then do the MCP tools exist.
4. Optional later: switch harnessd to `C:\casa-runner` once the harness is on main (`homepc-harness-bootstrap.md` §2).

---

## 1. Overview and data flow

```
manager/worker (any runner: ct105, workpc, homepc)
   │ mcp__casa__harness_* (runner/src/harness.mjs)
   ▼
its runner ──HTTPS + runner bearer + team sid──► casa (CT117)  /api/v1/harness/agent/*
                                                   │ src/harness.ts (no job store: proxies + Library saves)
                                                   ▼
                     runner link (wss, op `harness`, feature `harness1`)
                                                   ▼
homepc casa runner (C:\casa-runner) ──HTTP 127.0.0.1:8189 + local token──► harnessd
                                                                           │ (Python, own venv, Task Scheduler `casa-harness`)
              ┌───────────────┬──────────────┬──────────────┬─────────────┼───────────────┐
              ▼               ▼              ▼              ▼             ▼               ▼
         comfyui adapter   geometry       blender       hunyuan3d21     sf3d / spar3d   candidates/*
         (HTTP → ComfyUI   (venv, CPU)   (portable,     (venv, GPU)     (venvs, GPU)    (venvs, GPU)
          127.0.0.1:8188)                 -b --python)
              ▲
casa imagegen (existing op `comfy`) ── takes a GPU *lease* from harnessd first (§3.3)
casa machine locks `gpu`, `quiet` ──── hold the same lease (docs/ops/machine-lock.md)
```

- **harnessd** is the only stateful part. It owns the job queue, the GPU lock,
  workspaces, manifests, the asset store and capability discovery. It listens
  on `127.0.0.1:8189` only and needs a bearer token read from
  `C:\harness\state\daemon.token`. The daemon makes the token on first start,
  in the user profile's default ACL. Only homepc's runner reads it, and the
  token never leaves homepc. It also refuses any request with an `Origin`
  header or a `Host` other than `127.0.0.1:8189`. Reason: the daemon runs
  arbitrary code (script jobs), so a web page in Devon's browser must not be
  able to reach it. That makes it no worse than ComfyUI. It is not extra
  hardening.
- **casa keeps no harness job state.** Job records, including `owner`,
  `project` and `saved_by`, live on homepc in harnessd. A casa restart loses
  nothing. casa checks ownership on each call by reading the record. This
  differs from imagegen's in-memory jobs on purpose: harness jobs run for
  minutes to hours.
- **Engines never share a dependency.** Every engine job is a **subprocess**
  in that engine's own interpreter. The daemon and the engines exchange JSON
  files in the job workspace (§2.3). When the subprocess exits, its VRAM is
  released.
- **Trust boundary.** Any casa team session (manager, worker, deploy) of any
  runner may use the harness, which is the same rule as imagegen. Script jobs
  give those sessions arbitrary code execution on homepc, as Devon. A homepc
  worker already has that, and ct105 and workpc workers gain it through this
  design. The per-job workspace is a working convention (cwd, TEMP, HOME
  redirected), **not a sandbox**.

## 2. Engine registry

### 2.1 Layout on homepc

```
C:\harness\
  daemon\venv\                      harnessd's venv (uv, Python 3.12)
  engines\<id>\                     one isolated install per engine
     venv\  | blender-5.2.x-windows-x64\  | src\ (pinned git clone) …
     installed.json                 what was actually installed: versions, lock sha, health result
  models\
     comfy\{checkpoints,diffusion_models,text_encoders,vae,controlnet,upscale_models,
            clip_vision,sam2,depthanything,florence2,…}   new ComfyUI models (via extra_model_paths)
     hunyuan3d21\  sf3d\  spar3d\  <candidate>\           per-engine weights
     hf\                            HF_HOME for every engine subprocess (one shared cache)
  jobs\<job id>\                    §4
  assets\                           §9
  state\  harness.sqlite  hashcache.sqlite  daemon.token  benchmarks\  logs\
  secrets\hf_token                  Devon's (only if he chooses); read by harnessctl, never sent anywhere
  tmp\                              uploads staging
```

- Engine and model **code** lives in git (`scripts/harness/`, §11). **Nothing binary
  enters git**: no venvs, weights, Blender or outputs.
- **No system Python.** `uv` fetches its own managed Pythons per user, so nothing needs admin and nothing touches the PC's PATH. ComfyUI's embedded 3.13 is left alone.
- **Python envs**: `uv` (one static exe at `C:\harness\bin\uv.exe`) creates
  every venv and pins each one's Python (`uv python install`). Each engine has
  a `uv.lock`, and installs run `uv sync --frozen`. uv's cache hardlinks
  shared wheels, so having several torch builds costs disk once per version,
  not once per venv. Torch builds use the cu124/cu126 indexes, sm_86. Use
  SDPA attention: flash-attn is not required anywhere. FP8 is only a **storage
  format** on Ampere (weights upcast at load), never for compute.
- **ComfyUI models**: the existing 61e75a7d files stay where they are in
  `C:\ComfyUI\…\models`. New models go under `C:\harness\models\comfy\…`, and
  `C:\ComfyUI\ComfyUI_windows_portable\ComfyUI\extra_model_paths.yaml` (read
  by ComfyUI at start, so no supervisor change) adds them as an extra search
  path. Both `comfy_run` and the harness then see every model. Adding the file
  needs one ComfyUI restart (`Stop/Start-ScheduledTask casa-comfyui`).
  Coordinate with the imagegen owner (WP4).

### 2.2 `engine.json` (in the repo, `scripts/harness/engines/<id>/engine.json`)

```json
{
  "schema": "harness.engine/1",
  "id": "hunyuan3d21",
  "title": "Hunyuan3D 2.1 (shape + PBR paint)",
  "version": "2.1.0",
  "source": {"repo": "https://github.com/Tencent-Hunyuan/Hunyuan3D-2.1", "commit": "<pinned sha>"},
  "runtime": {"kind": "venv", "python": "3.12", "lock": "uv.lock",
              "path": "C:\\harness\\engines\\hunyuan3d21\\venv"},
  "entry": {"argv": ["{python}", "-I", "{repo}\\scripts\\harness\\engines\\hunyuan3d21\\adapter.py", "{request}"]},
  "ops": {
    "shape":   {"gpu": true,  "vram_mb": {"typical": 10000, "peak": 11000}, "timeout_s": 1200,
                "inputs": {"image": "image"}, "outputs": {"mesh": "mesh/glb"},
                "params_schema": "ops/shape.schema.json"},
    "texture": {"gpu": true,  "vram_mb": {"typical": 11500, "peak": 12500}, "timeout_s": 2400,
                "low_vram": {"params": {"offload": "sequential"}},
                "inputs": {"mesh": "mesh", "image": "image"}, "outputs": {"mesh": "mesh/glb", "textures": "texture[]"}}
  },
  "models": ["hunyuan3d21.dit", "hunyuan3d21.paint", "hunyuan3d21.vae"],
  "licence": "tencent-hunyuan3d-2.1-community",
  "limits": ["single object, centred, clean background works best",
             "paint stage exceeds 12 GB at defaults: offload (to benchmark)"],
  "health": {"op": "health", "timeout_s": 120}
}
```

`entry.argv` placeholders: `{python}` (the engine venv's interpreter),
`{blender}` (the pinned `blender.exe`), `{repo}` (the runner checkout), and
`{request}` (the step's `request.json`).

Fields: `id`, `version`, `source` (repo + pinned commit, or download URL +
sha256), `runtime.kind` (`venv` | `blender` | `daemon-venv` | `exe`), `entry`
argv template, and `ops`. Each op lists `gpu`, `vram_mb`, `timeout_s`, typed
`inputs`/`outputs`, `params_schema` (JSON Schema) and an optional `low_vram`
variant. Also `models` (ids into `scripts/harness/models.json`), `licence` (id into
the licence table, §12) and `limits`. `health` is a cheap op the daemon runs
after install and at startup (import torch, CUDA visible, models present).
Results appear in capabilities.

- **Op inputs** are either a kind string (required; `kind[]` = a list of
  files) or an object `{"kind", "optional"?, "list"?, "description"?}`.
  Optional inputs may be left out of a step (blender `rig.template`,
  `export_gltf` textures/LODs/collision, geometry `export.report`); list
  inputs take several files and the step request then carries a list of
  paths (blender `bake.high`, `assemble.parts`).
- **Kinds** (`common.schema.json#/$defs/known_kinds`; `test_schemas.py` checks
  every engine.json against it): `mesh` (any mesh file), `mesh/glb|gltf|stl|3mf|obj|ply|fbx`,
  `cad/step`, `image` (any image), `image/png|jpeg|exr`, `texture` (a PNG
  texture map), `blend`, `video/mp4`, `validation/json` (a
  `harness.validation/1` report), `thickness/json`, `data/json`, `json`,
  `text`, `file`, `script/python`.
- **Install hook**: `engines/<id>/install.py <request.json>`, run by an
  install job with the daemon's Python. Params `{root, install_dir,
  engine_dir, models_dir, …caller params}`. It must write
  `<install_dir>/installed.json` (`python` and/or `blender` path,
  `lock_sha256`); the daemon then runs the `health` op. Blender's hook
  downloads the pinned zip (official mirrors tried after
  download.blender.org), verifies the sha256 before use, unpacks it with
  `tar.exe`, checks `blender --version`, and records the archive sha256 as
  its `lock_sha256`.

### 2.3 Adapter contract (every engine)

The daemon writes `steps\NNN-<name>\request.json` and starts the engine's
`entry.argv` with:

- cwd = `jobs\<id>\work`
- env: `TEMP`/`TMP`/`HOME`/`USERPROFILE`-style scratch redirected to
  `work\.tmp`, plus `HF_HOME=C:\harness\models\hf`, `HF_HUB_OFFLINE=1`
  (downloads happen only in install jobs), `CUDA_VISIBLE_DEVICES=0` for GPU
  ops, `""` for CPU ops, and `PYTHONNOUSERSITE=1`.
- process: inside a Windows **Job Object** (kill-on-close, so a dead daemon
  takes its children with it), priority **BELOW_NORMAL**, and an optional
  memory cap.

```json
{"schema": "harness.step-request/1",
 "job_id": "hj_20261206_143210_a3f9c1", "step": 3, "name": "shape",
 "engine": "hunyuan3d21", "op": "shape",
 "params": {"steps": 50, "octree_resolution": 384, "guidance": 5.0},
 "seed": 1234567,
 "inputs": {"image": "C:\\harness\\jobs\\…\\steps\\002-rembg\\outputs\\image.png"},
 "models": {"hunyuan3d21.dit": "C:\\harness\\models\\hunyuan3d21\\…"},
 "dirs": {"work": "…\\work", "out": "…\\steps\\003-shape\\outputs", "previews": "…\\steps\\003-shape\\previews"},
 "device": "cuda:0", "vram_budget_mb": 11000, "timeout_s": 1200}
```

The adapter writes `response.json` (written atomically: write to `.part`,
then rename):

```json
{"schema": "harness.step-response/1", "ok": true,
 "outputs": [{"name": "mesh", "path": "…\\outputs\\mesh.glb", "kind": "mesh/glb", "meta": {"tris": 412000}}],
 "metrics": {"torch_peak_alloc_mb": 9711, "seconds": {"load": 41.2, "run": 88.0}},
 "versions": {"torch": "2.5.1+cu124", "diffusers": "0.31.0", "engine_commit": "<sha>"},
 "model_files": ["…"], "warnings": [],
 "error": null}
```

Every output path lies under `dirs.out`, or under `dirs.previews` for preview
images (`render_previews` lists its views there); the daemon refuses any other
path (`outputs_missing`). `metrics.seconds` is an object (`{load?, run}`).

On failure: `ok:false` and `error: {code, message, detail?}`. Codes an
**adapter** may set: `cuda_oom`, `bad_input`, `model_missing`, `engine_error`,
`script_error`, `outputs_missing`, `comfyui_down` and `disk_full`. Codes the
**daemon** sets: `timeout`, and `engine_crashed` for a missing or unparsable
`response.json` after the process exits (the message includes the exit code and
the last 40 stderr lines). `gpu_busy_devon` exists only at job level (§3.3).
`hx.fail()` refuses the daemon-only codes. An `ok:true` response must carry
`outputs` and `error: null`.

- **Progress**: stdout lines beginning `@@hx ` are JSON (`{"progress":0.42,
  "msg":"denoising 21/50"}`). The daemon parses them into the job record.
  Everything else goes to `stdout.txt` / `stderr.txt` in the step folder.
- `scripts/harness/engines/_common/hx.py` (stdlib only, each adapter adds it to
  `sys.path`) gives adapters `read_request()`, `progress()`, `write_response()`,
  `versions(pkgs)` and `fail(code, msg)`. Adapters import nothing else from
  the daemon.
- **Blender**: `blender.exe -b --factory-startup --python-exit-code 1 --python
  …\engines\blender\adapter.py -- <request>`. Same JSON contract.
- **ComfyUI**: the adapter is a stdlib-only script run with the *daemon's*
  venv Python. It talks to ComfyUI over HTTP on 127.0.0.1:8188
  (`/upload/image`, `/prompt`, `/history`, `/view`, `/interrupt`, `/free`).
  ComfyUI keeps its own process. The GPU lock covers it (§3.3).

### 2.4 Engines

| id | Runtime | GPU | Ops (initial) | Notes |
|---|---|---|---|---|
| `comfyui` | adapter over 61e75a7d's `C:\ComfyUI` | yes | `graph` (any API-format graph), `template` (a named graph in `scripts/harness/workflows/*/graph.json` with parameter bindings) | Custom nodes to add (WP4): `comfyui_controlnet_aux` (Depth Anything V2, DSINE normals, lineart, canny), `ComfyUI-segment-anything-2` (SAM 2.1), `ComfyUI-Florence2` (grounded masks), ComfyUI-native upscaling + Ultimate SD Upscale, Marigold (depth/normals, quality path), an inpaint crop-and-stitch node. Each pinned by commit in `scripts/harness/engines/comfyui/custom_nodes.json`. **As built (WP4):** the engine is `daemon-venv` (stdlib adapter), ops `graph`, `template`, `health`; custom nodes as listed plus `ComfyUI-KJNodes`, `ComfyUI-seamless-tiling` and the harness's own `nodes/hx_nodes` (16-bit PNG, text outputs, depth/height/normal/PBR maths); graph variants are chosen with `graph_name` (`graph.{{method}}.json`); outputs are the nodes titled `out:<name>`. `sam2`, `LLM`, `diffusers` under `ComfyUI\models` are junctions to `C:\harness\models\comfy\…` because those node packs ignore `extra_model_paths.yaml`. Details: `scripts/harness/engines/comfyui/README.md`. |
| `geometry` | venv, Py 3.12 | no | `validate`, `repair`, `boolean`, `transform`/`scale_to`, `decimate`, `lods`, `collision`, `cadquery` (run a CadQuery script → STEP + mesh), `heightmap_to_solid`, `normal_from_height`, `export` (STL/3MF/GLB/OBJ/PLY/STEP), `preview_raster` (fallback renderer), `thickness_map` | `cadquery`, `trimesh`, `manifold3d`, `pymeshlab` (optional, §6.1.1), `fast_simplification`, `meshoptimizer` bindings (fallback: the `gltfpack` CLI, same project), `embreex` (trimesh ray acceleration), `coacd` (convex decomposition), `lib3mf` (3MF with units). |
| `blender` | pinned portable **Blender 5.2 LTS** zip (5.2.1, unpacked with `tar.exe`, isolated from Devon's system install under `C:\Program Files\Blender Foundation`) | per op | `render_previews`, `uv_unwrap` (smart project / Lightmap pack / seams-from-angle), `bake` (high→low: normal, AO, curvature, base color, ORM; Cycles, cage extrusion), `retopo` (QuadriFlow or Instant Meshes CLI, then shrinkwrap), `remesh_voxel`, `sculpt_ops` (multires/voxel remesh/smooth via scripted operators), `assemble` (import, place, join, parent), `rig` (Rigify metarig fit, automatic weights; template armatures), `export_gltf`, `script` | Instant Meshes (BSD) binary ships in `engines\blender\tools\`. GPU: Cycles via OptiX, and Eevee always uses the GPU. Pure modelling scripts may declare `gpu:false` (Cycles CPU, no Eevee), so they run in the CPU class. |
| `hunyuan3d21` | venv, Py 3.12 + torch 2.6.0 cu126 (as built), pinned commit | yes | `shape`, `texture` (PBR), `health` | Shape fits in 12 GB. Paint at defaults was published as ~21 GB but is **measured at ~11.5 GB torch peak (12.2 GB device) and 176 s** on the A2000 with the staged pipeline (no offload; diffusers CPU offload breaks the upstream pipeline). If it ever cannot fit (Devon is using the GPU), `texture` has a `low_vram` retry and the fallback to the workflow route §8 `3d.texture.project` (ComfyUI multi-view → Blender projection bake). Needs the custom rasterizer and differentiable-renderer CUDA extensions (see §12 "Windows builds"). |
| `sf3d` | venv, Py 3.12 + torch 2.5.1 cu124 (as built) | yes | `image_to_asset` (UV-unwrapped textured GLB, ~0.5 s run) | Gated on HF (Devon's step). Small VRAM, so it is the fast preview generator. |
| `spar3d` | venv, Py 3.12 + torch 2.5.1 cu124 (as built) | yes | `image_to_asset`, `edit_points` (point-cloud stage editable between steps) | Gated (Devon's step). The point cloud is kept as an intermediate output. |
| `candidates/<id>` | venv each | yes | `image_to_mesh` (+ `texture` if offered) | Evaluated slot, §2.5. Promoted to a top-level engine when it wins a benchmark. |

### 2.5 Candidates (evaluate, adopt only on measured wins)

**Fit criteria**, all of which must hold:

1. Open weights.
2. A licence that allows Devon's personal use.
3. Measured peak ≤ 11.0 GB on the A2000 at settings giving usable quality,
   allowing ~0.8 GB for the desktop. An offload mode that keeps it under that
   counts if the runtime stays ≤ 3× the no-offload figure.
4. Runs on sm_86 with no FP8 compute or flash-attn-3 requirement.
5. Windows wheels available, or buildable with the toolchain in §12.
6. Beats an installed engine on at least one benchmark axis (geometry detail,
   texture, speed, thin parts).

| Candidate | Why look | Expected fit (to verify) |
|---|---|---|
| Hunyuan3D-2mini / 2mv / turbo (2.0 line) | 0.6 B mini is fast; mv takes multi-view input; turbo is few-step | likely fits; same community licence family |
| TRELLIS (image-large) | strong textured assets, MIT | published ~16 GB; fp16 + attention tweaks may fit; benchmark |
| TRELLIS.2 | newer, high-res PBR | published needs 24 GB; probably excluded; check for low-VRAM forks |
| TripoSG / TripoSF | sharp geometry, MIT | TripoSG ~8 GB published; strong shape-only candidate |
| Step1X-3D | geometry + texture, Apache-2.0 | to verify |
| Direct3D-S2 | very high-res sparse SDF | to verify (may exceed 12 GB at high res) |
| Hi3DGen | normal-bridged detail | to verify |
| UniRig (auto-rigging) | learned skeleton + skinning for `game.asset` | to verify licence and Windows |

Hunyuan3D 2.5 / 3.0 are API-only (to verify) and out of scope: everything
runs locally.

## 3. Job model

### 3.1 Record and states

A job is a list of **steps** run in one workspace. Kinds: `workflow` (steps
expanded from a registered workflow), `steps` (an explicit step list),
`script` (one script step), `install` (engine/model install), `benchmark`.

```
queued ──► waiting_gpu ──► running ──► done
   │            │             │  ├──► failed        (reason, step, error code)
   │            │             │  ├──► interrupted   (daemon restart / PC sleep; resumable)
   └────────────┴─────────────┴──┴──► cancelled
open jobs: running ──► idle (accepts more steps) ──► running … ──► done (finalize or 24 h idle)
```

Job record (`jobs\<id>\job.json`, mirrored in `state\harness.sqlite` for
listing):

```json
{"schema": "harness.job/1", "id": "hj_20261206_143210_a3f9c1", "kind": "workflow",
 "workflow": {"id": "3d.image_to_mesh.hunyuan21", "version": "1.0.0"},
 "state": "running", "open": false, "attempt": 1,
 "owner": "runner:workpc/95711655", "saved_by": "worker 95711655 · Cribbage board@workpc",
 "project": "Cribbage board", "title": "oak leaf relief",
 "lock_class": "gpu", "position": null, "holder_ahead": null,
 "steps": [{"n": 1, "name": "gen", "engine": "comfyui", "op": "template", "state": "done",
            "started_at": "…", "finished_at": "…", "progress": 1.0, "error": null,
            "outputs": [{"name": "image", "path": "steps/001-gen/outputs/image.png", "kind": "image/png", "sha256": "…", "bytes": 912345}]}],
 "outputs": [{"name": "mesh", "path": "outputs/mesh.glb", "kind": "mesh/glb", "final": true, "library": null}],
 "validation": "validation/final.json", "previews": ["previews/contact.png"],
 "error": null, "created_at": "…", "started_at": "…", "finished_at": null,
 "parents": [], "pinned": false}
```

Job id: `hj_<yyyymmdd>_<hhmmss>_<6 hex>`. Sortable and readable.

### 3.2 Queue and scheduling

- One FIFO queue. Each **step** has a lock class taken from its op's `gpu`
  flag: `gpu` (exclusive; `gpu_slots: 1` by default, configurable in
  `C:\harness\state\config.json`) or `cpu` (concurrent, cap
  `cpu_slots: 2`, 8 threads and 8 GB each; a GPU step is capped at 20 GB, Q4). A job holds the GPU lock only while a GPU step runs, so a
  pipeline's CPU steps (repair, validate) do not block other jobs' GPU work.
- `install` and `benchmark` jobs take the GPU lock for their whole run
  (benchmarks need an idle GPU, and installs must not race engine use).
- Queueing behind the harness's own work is **visible**, not silent: state
  `waiting_gpu`, `position`, and `holder_ahead` (`"job hj_…/step shape"` or
  `"imagegen job 3f…"`). At most 32 queued jobs, after which new submissions
  get 429 `busy`. Queueing *because homepc is asleep* never happens (§13).
- Warm reuse: if the next queued GPU step uses the same engine and that engine
  is ComfyUI, the daemon skips `/free` (this avoids reloading a 16 GB
  checkpoint). In every other case VRAM is released before the lock moves on.

### 3.3 GPU lock, VRAM release, and the existing comfy path

- **The lock lives in harnessd**, and every GPU user takes it:
  - Harness GPU steps (subprocess engines and the comfyui adapter).
  - **casa imagegen jobs** (the existing `generate_image` / `comfy_run`
    path). Before `POST /prompt`, `src/imagegen.ts` calls op `harness`
    `POST /v1/lock/acquire {holder:"imagegen:<job id>", ttl_s:120}`. It renews
    the lease on each `/history` poll and releases it after its `/free`. If
    the harness holds the lock, the imagegen job shows `queued` with "waiting
    for harness job hj_…" and keeps its 15 min timeout. If harnessd is **down
    or not installed**, imagegen goes ahead exactly as today and notes it in
    the casa log. This is safe because a dead daemon has no running engines
    (they die with it through the Job Object), and ComfyUI's own queue
    serialises ComfyUI jobs. An expired lease (casa lost) is dropped by the
    daemon and logged.
  - Belt and braces: before granting the lock to a subprocess engine, the
    daemon reads ComfyUI `/queue`. A non-empty `queue_running` that no lease
    accounts for (Devon's own browser tab on 127.0.0.1:8188) counts as a
    holder `comfyui:external`.
- **VRAM release**: subprocess engines release it by exiting. ComfyUI is
  released with `POST /free {"unload_models":true,"free_memory":true}` before
  the lock passes to a non-ComfyUI GPU step. ComfyUI keeps a CUDA context of
  ~0.3–0.5 GB even when freed, so engine `vram_budget_mb` is computed from
  NVML free memory at grant time.
- **Yield to Devon.** Before granting the GPU lock, the daemon samples NVML
  for 5 s. If GPU utilisation is ≥ 30% or used VRAM is ≥ baseline + 1.5 GB
  while no harness or ComfyUI work is running, the GPU is *Devon's*. Baseline
  is the idle desktop figure measured at install and refreshed when idle.
  (On WDDM, per-process VRAM is not reported, hence device-level numbers. The
  thresholds are to tune on the hardware.) The job then fails at once with
  `gpu_busy_devon`, naming the top non-harness GPU processes from
  `nvidia-smi --query-compute-apps` / the graphics list. The exception is a
  job submitted with `wait_for_gpu_s` (≤ 4 h): it waits in state
  `waiting_gpu` with `holder_ahead:"Devon (GPU 74% busy: game.exe)"` and
  re-checks every 30 s. A running step is **never preempted**: Devon starting
  a game mid-step only affects the next grant. `harness_cancel` exists for
  anything longer.

### 3.4 Timeouts, cancel, crash recovery, sleep

- **Timeouts**: per op from `engine.json` (`timeout_s`). A caller may lower
  it, or raise it up to 2 h per step. Scripts default to 10 min (max 2 h). A
  whole job is capped at 6 h. On timeout the daemon terminates the Job Object
  (the whole process tree). For ComfyUI it calls `/interrupt` plus a queue
  delete. The job ends `failed`/`timeout`, and partial outputs are kept.
- **Cancel**: the same kill path, ending in state `cancelled`. Queued jobs are
  simply removed. Cancel is idempotent.
- **Persistence**: `job.json` is rewritten atomically on every state change,
  and SQLite is the index. Step folders are never deleted by the daemon
  except by retention (§4.3).
- **Daemon restart**: jobs found `running` become `interrupted`
  ("harnessd restarted at 14:33 during step 3 shape"), and their child
  processes are already dead (Job Object). `queued` jobs stay queued. Nothing
  re-runs by itself. `harness_job {id, action:"retry"}` resumes from the
  first step that is not `done` (completed steps are checkpoints), with
  `attempt+1` recorded.
- **PC sleep mid-job**: the daemon detects resume from a wall-clock jump
  greater than 60 s against its monotonic clock, or a `WM_POWERBROADCAST`
  resume. CUDA contexts are unreliable after S3, so the running step is
  killed and the job becomes `interrupted` ("PC slept 14:40–15:52 during step
  3"). Retry is the same as above. harnessd itself never holds the PC awake;
  the casa runner on the same PC does (2026-12-18, runner README
  "Keep-awake"): it polls `GET /v1/lock`, `GET /v1/jobs` and ComfyUI `/queue`
  every 30 s and keeps the PC out of idle sleep while any job is `queued`,
  `waiting_gpu` or `running`, or any lock holder/waiter or ComfyUI prompt
  exists, then 2 min more. (homepc does idle-sleep on AC: it slept under a
  worker on 2026-12-18.)
- casa side: if homepc is unreachable, `harness_job` returns 503
  `harness_offline` with the last state casa saw. The job's truth stays on
  homepc and reappears when homepc does.

## 4. Workspaces, scripts, pipelines

### 4.1 Layout

```
C:\harness\jobs\hj_20261206_143210_a3f9c1\
  job.json            live record (§3.1)
  manifest.json       reproducibility record (§5), rewritten after each step
  log.txt             daemon's timestamped log for this job (state changes, commands, exit codes)
  inputs\             caller-supplied files, read-only attribute, sha256 in manifest
  work\               shared scratch for all steps (cwd of every subprocess); work\.tmp is TEMP
  steps\001-gen\      request.json, response.json, stdout.txt, stderr.txt, script.py (script steps),
                      outputs\, previews\
  outputs\            the job's named final outputs (hardlinks to step outputs)
  previews\           final previews (views, contact sheet, turntable)
  validation\         *.json reports (§6)
```

Every intermediate is kept: each step writes only into its own `outputs\`.
`work\` is scratch that steps may share (e.g. a .blend carried between Blender
steps). Its contents are recorded in the manifest only when a step declares
them as outputs.

### 4.2 Script steps (unrestricted modelling)

```json
{"engine": "blender", "op": "script",
 "code": "import bpy, hx\n…",          // or "file": "inputs/model.py"
 "args": {"teeth": 24},                 // passed as hx.args / argv after --
 "inputs": {"base": "step:remesh/mesh"},
 "outputs": ["gear.glb", "gear.blend"], // paths relative to the step's outputs\ the script must create
 "gpu": false, "timeout_s": 900}
```

- `engine` is any installed engine. The code runs in that engine's
  interpreter (`geometry` venv for CadQuery/trimesh, `blender` for `bpy`,
  `hunyuan3d21` venv for direct pipeline calls, and so on). The daemon writes
  the code to `steps\NNN\script.py` and runs it through that engine's adapter
  `script` op. The adapter puts `hx` on the path, so the script receives
  `hx.inputs`, `hx.args`, `hx.out_dir` and `hx.seed`, and can call
  `hx.progress()`.
- cwd is `work\` and TEMP is `work\.tmp`. stdout/stderr are captured to
  files, and the last 200 lines of each come back in the step record. The
  step fails `script_error` on a non-zero exit, and `outputs_missing` if a
  declared output was not written.
- `gpu` defaults to the engine's default (blender: `true`, geometry:
  `false`, generators: `true`) and decides the lock class.
- Confinement is by convention (cwd/env). It is not a security boundary (§1).

### 4.3 Pipelines, open jobs, retention

- A step's `inputs` refer to: `input:<name>` (a job input), `step:<name>/<output>`,
  `job:<job id>/<path>` (another job visible to the caller; recorded as a
  parent), `asset:<asset id>[/<file>]`, or `library:<item id>[@rev]` (casa
  fetches it and uploads it as a job input at submit time).
- Steps run in order. A failed step stops the job (`failed`, naming that step)
  unless the step has `continue_on_error: true`, which is meant for optional
  previews only.
- **Open jobs** (`open:true`): after the last step the job goes `idle` and
  accepts more steps (`harness_run {job, steps}` / `harness_script {job}`).
  That is how Claude iterates in one workspace while every attempt stays in
  its own step folder. `harness_job {id, action:"finalize"}` or 24 h idle
  ends it `done`.
- **Retention**: jobs are kept for 30 days after finishing, then deleted by a
  nightly sweep at daemon idle. Pinned jobs and jobs referenced by an asset
  are kept. Admission control: a new job is refused with 507 `disk_low` if C:
  free < **60 GB**. `C:\harness` total > **400 GB** blocks new jobs until
  pruned. Both thresholds are configurable and reported in capabilities.

## 5. Manifest (`manifest.json`, schema `harness.manifest/1`)

```json
{
  "schema": "harness.manifest/1",
  "job_id": "hj_20261206_143210_a3f9c1", "kind": "workflow",
  "workflow": {"id": "3d.image_to_mesh.hunyuan21", "version": "1.0.0", "sha256": "…", "params": {…resolved…}},
  "harness": {"commit": "37b79fe…", "dirty": false, "daemon_version": "1.0.0"},
  "host": {"machine": "homepc", "os": "Windows 11 Pro 10.0.26300", "gpu": "NVIDIA RTX A2000 12GB",
           "driver": "596.51", "cuda_runtime": "12.4", "vram_total_mb": 12282, "ram_gb": 64, "cpu": "Intel Core i9-14900 (24C/32T)"},
  "parents": ["hj_20261206_120001_0b11aa"],
  "inputs": [{"name": "ref", "path": "inputs/ref.png", "sha256": "…", "bytes": 812345,
              "origin": {"library": "a1b2c3d4e5f60718", "rev": 2}}],
  "steps": [{
    "n": 3, "name": "shape", "engine": "hunyuan3d21", "engine_version": "2.1.0",
    "engine_commit": "<sha>", "env_lock_sha256": "…", "packages": {"torch": "2.5.1+cu124", "…": "…"},
    "op": "shape", "params": {"steps": 50, "octree_resolution": 384, "guidance": 5.0},
    "seed": 1234567, "lock_class": "gpu",
    "models": [{"id": "hunyuan3d21.dit", "file": "C:\\harness\\models\\hunyuan3d21\\…\\model.fp16.safetensors",
                "sha256": "…", "bytes": 4930000000}],
    "inputs": [{"name": "image", "ref": "step:rembg/image", "sha256": "…"}],
    "outputs": [{"name": "mesh", "path": "steps/003-shape/outputs/mesh.glb", "kind": "mesh/glb", "sha256": "…", "bytes": 18300000}],
    "timings_s": {"queued": 12.0, "waited_gpu": 40.1, "load": 41.2, "run": 88.0, "total": 133.9},
    "vram_mb": {"device_peak": 10544, "baseline": 780, "torch_peak_alloc": 9711},
    "ram_peak_mb": 14100, "exit_code": 0, "attempt": 1,
    "script_sha256": null
  }],
  "outputs": [{"name": "mesh", "path": "outputs/mesh.glb", "sha256": "…", "kind": "mesh/glb", "final": true,
               "library": {"item_id": "…", "rev": 1}}],
  "created_at": "…", "finished_at": "…"
}
```

- **Model hashes** are cached in `state\hashcache.sqlite`, keyed by
  `(path, size, mtime_ns)`, so a 16 GB checkpoint is hashed once. ComfyUI
  graphs record every `*Loader` node's file name, resolved to a path and
  hash.
- ComfyUI steps also store the exact API graph submitted
  (`steps\NNN\graph.json`) and ComfyUI's version and commit (from
  `/system_stats`), plus custom-node commits.
- **Reproduce** = `harness_run {reproduce: "<job id>"}`: the same workflow
  version, params, seeds and inputs (by hash, from the job folder), checked
  against current engine and model hashes. Any mismatch is listed, and the
  run is refused unless `allow_drift: true`. Bit-identical GPU output is not
  promised (cuDNN nondeterminism); the manifest says so (`"deterministic":
  false` per op from engine.json).

## 6. Validation and previews

### 6.1 Validation report (`harness.validation/1`, geometry op `validate`)

```json
{
  "schema": "harness.validation/1", "file": "outputs/part.stl", "sha256": "…",
  "units": {"declared": "mm", "assumed": false, "scale_to_mm": 1.0},
  "counts": {"vertices": 120044, "triangles": 240084, "components": 1, "degenerate_faces": 0, "duplicate_faces": 0},
  "topology": {"watertight": true, "manifold": true, "non_manifold_edges": 0, "non_manifold_vertices": 0,
               "boundary_edges": 0, "holes": 0, "euler": 2, "genus": 0,
               "normals_consistent": true, "outward_oriented": true, "flipped_faces": 0},
  "self_intersections": {"count": 0, "method": "pymeshlab per-face", "backend": "pymeshlab"},
  "geometry": {"bbox_mm": [84.2, 40.0, 12.5], "volume_mm3": 21890.4, "area_mm2": 9120.7,
               "centroid_mm": [0, 0, 6.1], "manifold3d_status": "NoError"},
  "wall_thickness": {"method": "ray-inward (embree, 20000 samples) + voxel SDF check @0.1 mm",
                     "min_mm": 1.12, "p01_mm": 1.31, "p05_mm": 1.6, "median_mm": 2.9,
                     "threshold_mm": 1.2, "below_threshold_pct": 0.4,
                     "thin_regions": [{"at_mm": [12.0, 3.1, 8.0], "thickness_mm": 1.12}],
                     "heatmap": "previews/thickness.png"},
  "overhangs": {"build_axis": "+Z", "max_angle_deg": 45, "area_mm2": 310.2, "pct": 3.4},
  "uv": {"present": true, "channels": 1, "islands": 38, "overlap_pct": 0.0, "out_of_bounds_pct": 0.0,
         "utilisation_pct": 71.2, "texel_density_px_per_m": {"median": 1024, "min": 610, "max": 1490, "texture_px": 2048},
         "method": "rasterise UV triangles at 2048²"},
  "materials": {"count": 1, "pbr": ["baseColor", "normal", "orm"], "texture_px": [2048, 2048]},
  "checks": [{"id": "watertight", "pass": true}, {"id": "min_wall", "pass": false, "detail": "1.12 < 1.2 mm"}],
  "profile": "print.fdm_0.4", "pass": false,
  "seconds": 6.8
}
```

- **Profiles** (`scripts/harness/engines/geometry/profiles/*.json`) set thresholds
  and which checks apply: `print.fdm_0.4` (min wall 1.2 mm, overhang 45°),
  `print.resin` (min wall 0.6 mm, plus open-cavity / drain-hole warning),
  `game.prop` (triangle budget, UV overlap 0%, texel density target),
  `game.character`, and `generic` (no pass/fail, numbers only). The caller
  can override any threshold.
- **Units**: STL has no units, so `units.declared` comes from the step
  params. glTF is metres by spec. 3MF carries units. `assumed: true` is
  set when a unit was guessed. A guessed unit never yields `pass: true` for
  a print profile.
- **Wall thickness**: the primary method casts a ray inward along the
  negative vertex normal from area-weighted surface samples (trimesh +
  embreex), ignoring hits within 1e-4 of the origin. A cross-check computes a
  voxel signed-distance field (2× local thickness = medial distance) at
  resolution `max(0.1 mm, bbox/512)`. The report gives the lower of the two at
  each flagged region and states both methods.
- Validation **does not fail the job by itself**. It is data. Workflows that
  export for printing (`print.prepare`) **refuse to emit STL/3MF** when the
  profile does not pass, unless the caller sets `allow_invalid: true`. The
  output is then marked `"validated": false` in its manifest entry and in the
  Library note. Mechanism: geometry `export` takes the report as its optional
  `report` input plus `require_pass` (`{{!allow_invalid}}`); refusing is a
  `bad_input` failure of the export step naming the failed checks, so the job
  ends `failed` with the report, heatmaps and previews kept as finals. Every
  export output carries `meta.validated` (the report's `pass`).

### 6.1.1 PyMeshLab is optional (Windows App Control)

PyMeshLab's plugins are unsigned DLLs, and on homepc Windows App Control / Smart App Control blocks
some of them (`io_gltf.dll`, `filter_create.dll`, ...). Stock `import pymeshlab` loads **every**
plugin, so each import retried every blocked DLL and could pop a "Part of this app has been
blocked" notice at Devon. The geometry engine therefore never needs PyMeshLab, and loads it at most
once per install. The policy itself is a security setting and is never changed or worked around.

- **Probe, once.** `install.py` (or the `health` op with `{"probe_backends": true}`) runs
  `ops/_pml_probe.py` in a child process: it loads PyMeshLab's core, then each plugin exactly once
  (`load_plugin`), smoke-tests every filter the engine uses on a tiny mesh, and tries
  `fast_simplification`. The result goes into `installed.json`:
  `backends.pymeshlab = {status: ok|partial|blocked, reason, blocked_plugins[{plugin, file, error,
  app_control}], loaded_plugins, missing_filters, runtime_plugins, probed_at}`. That is the only
  round of notifications Devon can see. `health` (which the daemon runs at every start) no longer
  imports PyMeshLab at all.
- **Run time.** Ops never run the stock import. `ops/_backends.py` builds the `pymeshlab` package by
  hand (core + only `runtime_plugins`, the plugins the probe proved loadable and the engine needs),
  and an op uses PyMeshLab only when every filter it needs is outside `missing_filters`. An install
  record without `backends` (older install.py) counts as not probed: fallbacks until re-probed.
- **Fallbacks.** Each sets `metrics.backend` and adds a warning naming the unavailable backend and
  why; results are never silently worse.

| Op | PyMeshLab path | Fallback (`metrics.backend`) |
|---|---|---|
| `repair` | clean filters + `meshing_close_holes` | `trimesh+manifold3d`: weld within `merge_tol`, drop duplicate/degenerate faces, keep the two largest faces per non-manifold edge, fan-fill boundary loops ≤ `max_hole_edges`, fix winding, then the manifold3d rebuild. Still open → warning points at blender `remesh_voxel` |
| `decimate`, `lods` (no UVs) | quadric edge collapse | meshoptimizer where installed (not Windows), else `fast_simplification` (quadric, has Windows wheels; in the lock). Open borders are not locked (said in the warning) |
| `decimate`, `lods` (UVs) | `pymeshlab_tex` (texture-aware quadric) | `fast_simplification_uv`: decimate the seam-welded geometry, then give each face corner the UV of the closest source point inside the source UV chart its face centroid lies in; output split per (vertex, uv). UVs and the material/texture survive; seams can shift by up to a triangle |
| `validate` `self_intersections` | per-face selection filter | `trimesh+scipy`: bounded uniform grid over triangle AABBs (big triangles kept out of the grid and joined per batch), pairs tested in chunks of ≤ 400k, pairs sharing a (welded) vertex skipped, exact edge/triangle tests. Same counts as PyMeshLab on the test meshes (1420/1420, 2836/2836 faces; 2.8 s, 0.6 GB peak at 655k tris). Above 60M candidate pairs or 120 s it stops: `count: null`, `limit` named, plus a warning. (A first version with an unbounded centroid broad phase reached 19 GB on a 25k-face relief and OOM-killed the CT105 runner three times on 2026-12-06; the relief now takes 0.2 s / 0.2 GB.) Coplanar overlaps are not counted. The report block carries `backend` and `fallback_reason` |
| `collision` (CoACD proxy) | quadric | `fast_simplification` (`metrics.coacd.proxy_backend`) |
| `script` | stock import | `import pymeshlab` in a script gets the probe's loaded plugins only (partial), or a clear `ImportError` (blocked) |

Capabilities (§7) show the result per engine and per op. Test hooks: `HX_GEOMETRY_INSTALLED`
(path of the installed.json to read) and `HX_PYMESHLAB_DENY=io_gltf,filter_clean` (the probe treats
those plugins as blocked by App Control without loading them; `*` = the core).
`engines/geometry/tests/fallback_smoke.py` runs the probe and every fallback op on a real PC without
the daemon.

### 6.2 Preview renderer (blender op `render_previews`)

- 6 orthographic-framed views (front, back, left, right, top, iso) at
  **768×768**, plus a **turntable contact sheet**: 12 frames at 30°, 256 px
  each, 4×3 → 1024×768. Optional `turntable_mp4` is 36 frames, 512² (H.264
  via Blender's FFmpeg).
- Eevee (GPU, ~1–3 s/view) is the default. Cycles with OptiX, 64 spp plus
  denoise, is used for `quality:"final"`. Studio lighting comes from a CC0
  HDRI in the asset store plus a key light. Neutral grey matcap mode
  (`shading:"clay"`) is available for judging geometry, alongside the
  textured mode. A wireframe overlay is optional (`wire:true`). Each view
  writes its camera JSON beside it.
- Variants: `thickness` (vertex colours from the wall-thickness map) and
  `uv_checker` (checker texture to judge stretching).
- **Fallback** when Blender is missing or unhealthy: geometry op
  `preview_raster`, a deterministic numpy z-buffer rasteriser (key + fill,
  crease lines, the same approach as `src/library-convert.ts`). It renders the
  same 6 views on CPU without materials, and the job record says it was the
  fallback.
- Every 3D-producing workflow ends with `render_previews`, unless
  `previews:false` is set.

## 7. Capabilities (`GET /v1/capabilities`, schema `harness.capabilities/1`)

```json
{
  "schema": "harness.capabilities/1", "generated_at": "…", "harness_commit": "…", "api": 1,
  "gpu": {"name": "NVIDIA RTX A2000 12GB", "vram_total_mb": 12282, "vram_free_mb": 11240, "baseline_mb": 780,
          "util_pct": 3, "lock": {"holder": null, "since": null, "queue": 0}, "devon_busy": false,
          "comfyui": {"up": true, "loaded_models": []}},
  "disk": {"free_gb": 612, "harness_gb": 188, "floor_gb": 60, "cap_gb": 400},
  "engines": [{
    "id": "hunyuan3d21", "version": "2.1.0", "installed": true, "healthy": true, "health_error": null,
    "gpu": true, "ops": {"shape": {"vram_mb": {"typical": 10000, "peak": 11000},
                                   "est_s": {"cold": 140, "warm": 95, "basis": "benchmark 2026-12-10, 5 runs"},
                                   "params_schema": {…}}},
    "limits": ["…"], "licence": "tencent-hunyuan3d-2.1-community"}],
  "models": [{"id": "flux2.klein.4b", "engine": "comfyui", "files": [{"path": "…", "bytes": 7800000000}],
              "installed": true, "gated": false, "licence": "apache-2.0", "commercial": "yes (to verify)",
              "vram_mb": 8500, "notes": "text-to-image + reference edit"}],
  "workflows": [{"id": "print.prepare", "version": "1.2.0", "summary": "…", "params_schema": {…},
                 "engines": ["geometry", "blender"], "est_s": {"typical": 40}, "available": true, "missing": []}],
  "assets": {"count": 42, "kinds": {"hdri": 4, "mesh": 30, "material": 8}},
  "limits": {"max_upload_bytes": 2147483648, "chunk_bytes": 8388608, "max_steps": 64,
             "max_queue": 32, "step_timeout_max_s": 7200, "job_timeout_max_s": 21600, "cpu_slots": 2, "gpu_slots": 1,
             "cpu_threads": 8, "mem_cap_mb": {"gpu": 20480, "cpu": 8192}}
}
```

- `available:false` with `missing:[…]` tells Claude *why* a workflow cannot
  run (engine not installed, model gated). Nothing is hidden.
- Estimates come from `state\benchmarks\` (the median of the last 5 runs of
  that op and model at comparable params). With none, `est_s` is `null` and
  `basis: "no benchmark"`, never a guess.
- The static part is computed at startup and after installs. GPU, lock and
  disk are live, and so is backend degradation (a `health` `probe_backends`
  step rewrites the record without an install).
- **Degraded engines** (§6.1.1): an engine whose `engine.json` declares optional
  `backends` reports `degraded`, `degraded_ops`, `degraded_reason` and
  `backends.<name>` (`status` ok|partial|blocked|unprobed, `reason`,
  `missing_filters`, `blocked_plugins`, `probed_at`); each affected op carries
  `degraded: true`, `fallback` and `degraded_reason`. Example (homepc-shaped
  partial record):

  ```json
  {"id": "geometry", "degraded": true, "degraded_ops": ["repair", "script"],
   "degraded_reason": "pymeshlab partial: PyMeshLab plugins blocked by Windows App Control on this PC (filter_clean, filter_create, io_gltf)",
   "backends": {"pymeshlab": {"status": "partial", "reason": "PyMeshLab plugins blocked by Windows App Control on this PC (filter_clean, filter_create, io_gltf)",
                              "missing_filters": ["meshing_merge_close_vertices", "…"], "blocked_plugins": ["filter_clean", "filter_create", "io_gltf"],
                              "probed_at": "…"}},
   "ops": {"repair": {"…": "…", "degraded": true,
                      "fallback": "trimesh clean-up (merge vertices, drop duplicate/degenerate faces, drop faces on non-manifold edges, fan-fill holes, fix winding) + manifold3d rebuild",
                      "degraded_reason": "PyMeshLab plugins blocked by Windows App Control on this PC (…); missing here: meshing_merge_close_vertices, …"},
           "decimate": {"…": "…"}}}
  ```

## 8. Workflow registry

Files: `scripts/harness/workflows/<id>/<version>.json`, plus any ComfyUI graphs
beside them (`graph.json`, API format). Workflows are immutable once merged:
a change means a new version, and old versions stay runnable for
reproduction.

```json
{"schema": "harness.workflow/1", "id": "print.prepare", "version": "1.2.0",
 "summary": "Repair, scale, validate wall thickness, export STL + 3MF, preview",
 "params_schema": {"type": "object", "properties": {
     "units": {"enum": ["mm", "cm", "m", "in"], "default": "mm"},
     "target_size_mm": {"type": "array", "items": {"type": "number"}},
     "profile": {"default": "print.fdm_0.4"}, "allow_invalid": {"type": "boolean", "default": false}}},
 "inputs": {"mesh": {"kind": "mesh", "required": true}},
 "steps": [
   {"name": "repair",   "engine": "geometry", "op": "repair",   "inputs": {"mesh": "input:mesh"}, "params": {"close_holes": true, "fix_normals": true, "remove_small_components_pct": 0.5}},
   {"name": "scale",    "engine": "geometry", "op": "scale_to", "inputs": {"mesh": "step:repair/mesh"}, "params": {"units": "{{units}}", "size_mm": "{{target_size_mm}}"}},
   {"name": "validate", "engine": "geometry", "op": "validate", "inputs": {"mesh": "step:scale/mesh"}, "params": {"profile": "{{profile}}"}},
   {"name": "export",   "engine": "geometry", "op": "export",   "inputs": {"mesh": "step:scale/mesh", "report": "step:validate/report"},
                        "params": {"formats": ["stl", "3mf"], "require_pass": "{{!allow_invalid}}"}},
   {"name": "preview",  "engine": "blender",  "op": "render_previews", "inputs": {"mesh": "step:scale/mesh", "thickness": "step:validate/report"}, "continue_on_error": true}],
 "finals": ["export/stl", "export/3mf", "preview/contact", "validate/report"]}
```

Templating is `{{param}}` (plus `{{!bool}}` and `{{seed}}`), resolved before
the job is queued. The resolved step list goes into the manifest.

Initial registry (WP4 owns `image.*` and `3d.texture.*`, WP5 owns `3d.*`
generators, WP6 owns `print.*` and `game.*`):

| Id | Steps (engines) | Notes |
|---|---|---|
| `image.generate.flux2klein` | comfyui template | 4B default (licence §12); 9B when installed. Width/height/steps/seed/guidance. |
| `image.generate.sdxl_controlnet` | comfyui | SDXL base + ControlNet-Union (depth/canny/lineart/pose) from a control image |
| `image.edit.flux2klein` | comfyui | reference/multi-image editing |
| `image.inpaint` | comfyui | mask from input or from `image.segment`; crop-and-stitch; FLUX.2 Klein or SDXL inpaint |
| `image.segment` | comfyui | Florence-2 grounding (text prompt) → SAM 2.1 masks; outputs mask PNGs + JSON boxes |
| `image.reference_views` | comfyui | consistent multi-view (front/side/back) sheet of one object for 3D input; candidate method Hunyuan3D-2mv-style views or Klein multi-reference (benchmark) |
| `image.depth` | comfyui | Depth Anything V2 (Small: licence-safe default) or Marigold; 16-bit PNG + EXR |
| `image.normal` | comfyui (+geometry) | from image: DSINE/Marigold normals; from height: `geometry normal_from_height` (Sobel, OpenGL/DirectX convention param) |
| `image.heightmap` | comfyui → geometry | depth → normalised 16-bit height, optional blur/terrace, for reliefs and displacement |
| `image.upscale` | comfyui | model upscale (RealESRGAN x4plus default) → optional tiled diffusion refine |
| `image.texture.tileable` | comfyui → geometry | seamless texture + derived height/normal/roughness set |
| `3d.image_to_mesh.hunyuan21` | (opt. comfyui bg-removal) → hunyuan3d21 shape → geometry repair → validate → previews | the detail default |
| `3d.image_to_asset.sf3d` / `.spar3d` | sf3d / spar3d → validate → previews | fast textured GLB |
| `3d.texture.hunyuan21` | hunyuan3d21 texture | PBR paint (if it fits; §2.4) |
| `3d.texture.project` | comfyui reference views → blender projection + bake | fallback texturing |
| `3d.relief_from_image` | geometry heightmap_to_solid → print.prepare steps | laser/CNC/3D-print reliefs; for a photo run `image.heightmap` first (§8.1) |
| `3d.repair_validate` | geometry repair → validate → thickness_map → blender previews | any mesh, report only (§8.1) |
| `cad.part` | geometry cadquery → validate → blender previews → export STEP/STL/3MF | precision parametric parts (§8.1) |
| `print.prepare` | repair → scale_to → validate → thickness_map → blender thickness previews → gated export | §8.1 |
| `print.from_cad` | geometry cadquery → print.prepare steps (+ STEP) | §8.1 |
| `print.hollow` | geometry/blender | shell + drain holes for resin, re-validate |
| `game.asset` | geometry transform + repair → blender retopo (target tris) → uv_unwrap → bake (high→low normal/AO/curvature + base color, ORM pack) → geometry lods (100/50/25/12.5%, UV-preserving) → collision (hull + CoACD) → validate (game.prop) → export_gltf (one GLB: LOD + UCX_ collision nodes) → previews | §8.1 |
| `game.character` | game.asset + blender rig (Rigify humanoid, automatic weights) | §8.1 |
| `game.rig` | blender rig | Rigify for humanoid, template armature + auto weights otherwise |

### 8.1 Production workflows (WP6, version 1.0.0)

Files: `scripts/harness/workflows/<id>/1.0.0.json`. `tests/test_schemas.py` checks each one statically
(schema, engines/ops exist, step refs point at earlier steps' declared outputs, every `{{param}}` is declared
and has a default or is required, finals exist); `tests/test_workflows_e2e.py` runs each through a real
harnessd with the real geometry and blender engines. Defaults aim at maximum quality on homepc (12 GB GPU,
64 GB RAM); everything heavy is a param. The workflow language is a straight step list (no conditionals), so
alternatives are op params (`reduce`, `profile`, `collision`) and a workflow cannot skip a step: a step marked
`continue_on_error` (thickness map, previews) may fail without failing the job.

**Runtime classes** (sum of step run times; CT105 = T1000 8 GB without RT cores, i9-13900T, software GL, so
Blender steps fall back to Cycles CUDA: homepc's A2000 runs Eevee and is expected faster):
*seconds* < 1 min · *minutes* 1–10 min · *long* > 10 min. On CT105 every Blender `render_previews` step
(Cycles CUDA here, kernels cached) is 40–50 s of each figure below; the fixtures are small, so the figures are
mostly fixed overhead. CPU steps run 2 at a time, GPU steps (Blender
`render_previews`, `bake`) one at a time, so concurrent jobs queue on the GPU.

| Workflow | Inputs → finals | Key params (default) | Runtime class (CT105 fixture) |
|---|---|---|---|
| `print.prepare` | `mesh` (any mesh) → `stl`, `3mf` (mm), `report`, `heatmap` + `stats` (thickness), `contact` + 6 views + `thickness_iso/front/top` previews | **`size_mm`** (required: longest side, or `axis`), `axis` (max), `units` (mm: the input file's unit), `profile` (`print.fdm_0.4` \| `print.resin`), `thresholds` ({}: any profile override, e.g. `{"max_size_mm":[256,256,256]}`), `allow_invalid` (false), `wall_heatmap_mm` (1.2), `formats` (stl, 3mf), `name` (part), `preview_quality` (preview), `remove_small_components_pct` (0.5) | minutes (51–61 s, of which Blender previews 47–51 s) |
| `print.from_cad` | none (script param) → `stl`, `3mf`, `step` (exact B-rep), report, thickness, previews | **`script`** (CadQuery, mm, assign `result`; `PARAMS` = `vars`), `vars` ({}), `tolerance` (0.005 mm), `angular_tolerance` (0.05 rad), then as print.prepare (no scaling: CAD is already mm) | minutes (65 s, previews 52 s) |
| `3d.relief_from_image` | `image` (PNG/JPEG; 16-bit PNG keeps precision) → as print.prepare | `width_mm` (100), `relief_mm` (3), `base_mm` (1.6), `invert` (false; true = lithophane), `blur` (0.6 px), `gamma` (1), `max_res` (768 samples ≈ 1.2 M tris), profile etc. as print.prepare | minutes (62 s, previews 50 s, 128-px fixture; 768 px is several × longer) |
| `3d.repair_validate` | `mesh` → repaired `mesh`, `report`, thickness `heatmap` (closed meshes only), clay+wire `contact` | `units` (mm), `profile` (generic: numbers only, pass = null), `thresholds`, `close_holes` (true), `remove_small_components_pct` (0) | seconds–minutes (44 s, previews 40 s) |
| `cad.part` | none → `step`, `stl`, `3mf`, `report`, clay+wire `contact` | **`script`**, `vars`, `tolerance`, `angular_tolerance`, `profile` (print.fdm_0.4, reported not enforced), `formats` (step, stl, 3mf) | minutes (56 s, previews 48 s) |
| `game.asset` | `mesh` (high-poly, e.g. a generator GLB; Y-up) → `mesh` (one GLB: LOD0–3 + collision), `bake_mesh` (LOD0 alone, textured), `lod1`–`lod3` (textured GLBs), `hull` + `parts` (collision GLBs), `base_color`, `normal` (OpenGL), `orm`, `ao`, `curvature` PNGs, `report` (game.prop), textured + UV-checker previews | `target_tris` (15000), `reduce` (quadriflow \| decimate \| instant_meshes \| auto), `scale` (1), `rotate_deg` ([0,0,0]; [-90,0,0] for Z-up STL/OBJ), `texture_px` (2048), `bake_samples` (64), `cage_extrusion` (0.02 of the diagonal), `uv_margin` (0.008), `lod_ratios` ([1, .5, .25, .125]), `collision` (both), `coacd_threshold` (0.05), `max_convex_hulls` (16), `profile` (game.prop), `name` (asset) | minutes (62 s: retopo 1 s, bake 4 s, CoACD 5 s, previews 44 s; 2k tris / 512² / 4 spp fixture), long at defaults on big inputs |
| `game.character` | `mesh` (humanoid, T-pose, Y-up) → `mesh` (rigged GLB: Rigify deform bones + skinned LOD0), `blend`, plus everything game.asset makes (`export_mesh` = the LOD/collision GLB) | game.asset's + `min_weight_coverage_pct` (95); defaults `target_tris` 30000, `profile` game.character, `name` character | minutes (63 s: rig 4 s, previews 42 s) |

**The game GLB** (`export_gltf` with LOD and collision inputs): a root node `<name>` whose children are
`<name>_LOD0` … `<name>_LOD3` (all sharing one PBR material: base colour, normal, ORM with occlusion) and
collision meshes `UCX_<name>_hull` (convex hull) and `UCX_<name>_00…` (CoACD convex parts), which have no
material. Node extras: `{"hx_role":"lod","hx_lod":i}` and `{"hx_role":"collision","hx_collision":"hull"|"convex_part"}`;
the root's extras list both sets. `_LOD<n>` is what Unity's and Godot's importers group as LODs; `UCX_` is
Unreal's convex-collision prefix; anything else reads the extras. The same LODs and collision also come as
separate files (`lod1..3`, `hull`, `parts`). LODs are decimated with pymeshlab's texture-aware quadric, so UVs
and textures survive on every OS (meshoptimizer has no Windows wheel). Draco/meshopt compression is off (the
re-import check in `export_gltf` verifies triangle counts and LOD nodes).

**Gating**: the print workflows refuse to write STL/3MF when the profile fails (the export step fails
`bad_input` naming the failed checks; the job is `failed`, its report, heatmaps and previews are finals).
`allow_invalid: true` exports anyway with `meta.validated:false`. `cad.part` and the game workflows report and
never refuse. Wall thickness is measured by inward rays with a voxel cross-check; samples whose ray leaves
through an adjacent face at an edge (exit face turned < 120° from the origin face) are reported as
`unmeasured_pct` rather than as hair-thin walls, and the voxel value only counts where it resolves ≥ 3 voxels.

**Limits**: `print.prepare` needs `size_mm` (a workflow cannot skip `scale_to`; pass the current size to keep
it). `game.*` treat the input as metres, Y-up (glTF); QuadriFlow needs a closed, manifold mesh after
`repair` (use `reduce: "decimate"` otherwise). `game.character` rigs humanoids only (Rigify metarig fit,
T-pose); template rigs are the future `game.rig`. The relief input is used as a heightmap as-is: for a photo,
run `image.heightmap` first and pass `job:<id>/…` as the image.

## 9. Asset store and the Library

- **Harness asset store** (`C:\harness\assets\`, index in `harness.sqlite`):
  the agents' reusable working set on homepc. It can be large and is never
  counted against the Library cap. Id: `as_<kind>_<slug>_<6hex>`. Kinds:
  `mesh`, `texture`, `material` (a PBR set + `material.json`), `hdri`,
  `image`, `blend`, `cadquery` (a parametric script), `preset` (saved
  workflow params). Each asset holds `asset.json` (title, tags, files with
  sha256, source = `{job, path, manifest sha}` or `{url, licence}`, created
  by), plus revisions. Assets are referenced in steps as `asset:<id>`, and
  jobs that referenced an asset are kept.
- It starts with a few CC0 studio HDRIs and materials from Poly Haven (CC0),
  which the preview renderer needs.
- **Devon's Library** stays deliberate (`docs/library.md`). Only outputs
  marked `final` by the workflow, or named by the caller, are saved. Saving
  is on by default (`save:"finals"`) and can be set to `save:"none"` or a list
  of output names. `harness_save {job, outputs[]}` saves later, so a caller
  can review previews first. Intermediates are never saved automatically.
- The **project** is the caller's `project`, else `Image-3D harness`
  (manager's decision on Q1, as built in WP7).
- The Library note is written by casa: `harness job hj_… · <workflow>@<ver> ·
  <engine> <model> · seed N · validated pass|fail|n/a`. That is enough to
  find the manifest. `saved_by` is casa's session label, as for imagegen.
- Library limits apply (500 MB per file, 4 GB total). A refused save leaves
  the job `done`, with `library: {error: "<reason>"}` on that output, and the
  file stays on homepc. GLB exports use meshopt compression to stay small.

## 10. casa surface

### 10.1 Runner op `harness` (feature `harness1`, `runner/src/harness.mjs`)

`harness {method, path, json?, body_b64?, timeout_ms?}` goes to
`http://127.0.0.1:8189` with the token from
`CASA_HARNESS_TOKEN_FILE` (default `C:\harness\state\daemon.token`).
Allow-list:

```
GET  /v1/health | /v1/capabilities | /v1/lock
GET  /v1/jobs?owner=…&state=…&limit=N
GET  /v1/jobs/<id>                      GET /v1/jobs/<id>/files?dir=…     GET /v1/jobs/<id>/manifest
GET  /v1/jobs/<id>/file?path=<rel>&offset=N&length=N   (≤ 8 MB, answers b64 + sha256 of the chunk)
POST /v1/jobs                           (job spec: workflow | steps | script | reproduce | install | benchmark)
POST /v1/jobs/<id>/steps                (append to an open job)
POST /v1/jobs/<id>/cancel | /retry | /finalize | /pin | /library   (library: casa records a Library save result)
POST /v1/uploads  → {upload, chunk_bytes}   PUT /v1/uploads/<u>?offset=N (b64 body ≤ 8 MB)   POST /v1/uploads/<u>/finish {sha256}
POST /v1/lock/acquire | /v1/lock/renew | /v1/lock/release
GET  /v1/assets?kind&q   GET /v1/assets/<id>   POST /v1/assets {from_job, path, kind, title, tags}   DELETE /v1/assets/<id>
```

Id and path parameters are regex-checked. `path` is relative, with no `..`,
no drive letters and no ADS (`:`). The daemon re-checks paths against the
job root. Any other call is refused in the runner. The runner always lists
`harness1`. When the daemon is not answering, every call returns the plain
reason ("harnessd is not running on this machine (127.0.0.1:8189 refused);
task casa-harness restarts it within 5 minutes").

### 10.2 HTTP routes (`src/harness.ts`, `src/harness-routes.ts`)

Auth is identical to imagegen: the runner bearer plus `sid`, a team session
of that runner. Otherwise the answer is 404 (bad bearer) or 403 (audited). The
paths are added to the cookie-skip list like `isAgentImagegenPath`. The
harness machine is `CASA_HARNESS_RUNNER` (default `homepc`). All POST, JSON:

| Route | Body → answer |
|---|---|
| `/api/v1/harness/agent/capabilities` | `{sid, refresh?}` → capabilities (cached 60 s) + `{online, machine}` |
| `/api/v1/harness/agent/run` | `{sid, workflow?, version?, params?, steps?, inputs?: {name: {upload}\|{library_id, rev?}\|{job, path}\|{asset}}, job?, open?, title?, project?, save?, wake?, wait_for_gpu_s?, reproduce?, allow_drift?}` → `201` job |
| `/api/v1/harness/agent/script` | `{sid, engine, code\|file, args?, inputs?, outputs?, gpu?, timeout_s?, job?, wake?, save?}` → `201` job |
| `/api/v1/harness/agent/job` | `{sid, id, action?: "retry"\|"finalize"\|"pin"}` → job (+ manifest summary, validation summary, preview list) |
| `/api/v1/harness/agent/jobs` | `{sid, state?, limit?}` → the jobs this runner's sessions own |
| `/api/v1/harness/agent/cancel` | `{sid, id}` → job |
| `/api/v1/harness/agent/files` | `{sid, id, dir?}` → `[{path, bytes, sha256, kind}]` |
| `/api/v1/harness/agent/file` | `{sid, id, path, offset?, length? (≤ 32 MB)}` → raw bytes (`x-sha256`, `x-total-bytes`); casa relays 8 MB link chunks without buffering to disk |
| `/api/v1/harness/agent/uploads` (+ `PUT …/uploads/:u?offset=N` 32 MB parts, `POST …/:u/finish {sha256}`) | stage an input on homepc; same shape as the Library's agent uploads; casa relays each part as ≤ 8 MB link chunks, no staging on CT117 (16 GB disk) |
| `/api/v1/harness/agent/save` | `{sid, id, outputs[], project?, title?, note?}` → Library items |
| `/api/v1/harness/agent/assets` | `{sid, action: list\|get\|add\|remove, …}` |

- **Ownership**: on submit casa writes `owner = runner:<r>/<sid8>`,
  `saved_by` and `project` into the job spec. Only sessions of runner `<r>`
  see the job, the same rule as imagegen. A `job:` input from another
  runner's job gets 403.
- Devon (admin cookie, the Library's surface gate): `GET /api/v1/harness/status`,
  `/jobs`, `/jobs/:id`, `/jobs/:id/file?path=` and `POST /api/v1/harness/cancel/:id`.
  These are for a later Lab card. Not in phase 1 UI.
- Errors are `{error, reason}`: 503 `harness_offline` / `harness_down` /
  `wake_failed`, 409 `runner_needs_update` / `harness_outdated` (daemon
  `api` ≠ casa's), 400 `invalid` / `unknown_workflow` / `engine_not_installed`
  / `model_not_installed`, 424 `model_gated`, 409 `gpu_busy_devon`, 429
  `busy`, 507 `disk_low`, 413 `too_large`, 404 unknown job.
- **Sizes**: uploads and downloads up to **2 GB per file** (harness side), in
  8 MB link chunks with sha256 per chunk and for the whole file. At most 4
  open uploads per runner, expiring after 15 min idle. Library saves are
  limited by the Library caps.
- **Wake**: as imagegen. Asleep plus no `wake` gives an immediate 503
  "nothing was queued". `wake:true` sends WoL through ct105, waits 90 s for
  the runner, then 90 s for harnessd (it starts at logon with its task), then
  submits.

### 10.3 MCP tools (every manager/worker on every runner)

| Tool | Args (summary) | Returns |
|---|---|---|
| `harness_capabilities` | `{refresh?, engine?}` | compact text table + full JSON |
| `harness_run` | `{workflow? \| steps? \| reproduce?, version?, params?, inputs?: [{name, path? \| library_id? \| job?+file? \| asset?}], job?, open?, project?, title?, save?, wake?, wait? (default true, ≤ 20 min then returns the running job id), wait_for_gpu_s?, download_dir?}` | job summary, finals (+ Library links), validation verdicts, preview paths/links |
| `harness_script` | `{engine, code? \| script_path?, args?, inputs?, outputs?, gpu?, timeout_s?, job?, wait?, download_dir?}` | exit status, stdout/stderr tails, outputs |
| `harness_job` | `{id, wait?, action?}` | job + manifest/validation summary |
| `harness_file` | `{action: get\|put\|list, job?, path?, local_path?}` | `put` stages a local file and returns an upload ref usable as an input |
| `harness_cancel` | `{id}` | final state |
| `harness_save` | `{job, outputs[], project?, title?, note?}` | Library ids/links |
| `harness_assets` | `{action: list\|get\|add\|remove, id?, kind?, q?, job?, path?, title?, tags?}` | |

Local `path` inputs are uploaded by the tool before submitting.
`download_dir` copies finals and previews back to the caller's machine, so
Claude can *look at* the previews (the Read tool on PNGs).

**`generate_image`, `comfy_run` and `comfy_status` stay exactly as they
are.** Their only change is the lease in `src/imagegen.ts` (§3.3), which
makes them share the GPU lock. `comfy_status` gains nothing.
`harness_capabilities` reports the lock holder, including imagegen jobs.

### 10.4 As built (WP7)

What WP7 implemented, where it differs from or adds to §10.1–10.3:

- **Files**: `runner/src/harness.mjs` (op + allow-list + the eight tools),
  registered in `runner/src/runner.mjs` (`case 'harness'`, `harnessOps`) and
  `runner/src/team.mjs` (`harnessTools`, one prompt line); `src/harness.ts`
  (class `Harness`: link calls, wake, ownership, chunk relay, Library saves,
  the GPU lease), `src/harness-routes.ts`, wired in `src/server.ts` (cookie
  skip `isAgentHarnessPath`). Tests: `test/harness.test.mjs` (fake harnessd
  behind the real runner op, real routes, real tools over HTTP),
  `runner/test/harness.test.mjs`.
- **Allow-list additions**: `GET /v1/jobs/<id>/manifest` (job summaries) and
  `POST /v1/jobs/<id>/library` (casa writes back each Library result so a
  final is never saved twice). Upload ids are `up_[0-9a-f]{4,32}`, asset ids
  `as_[a-z0-9_-]+`. Query keys are allow-listed per route. PUT parts go to the
  daemon as raw `application/octet-stream`.
- **Upload part PUT** carries `sid` in the query (its body is the raw part):
  `PUT /api/v1/harness/agent/uploads/:u?offset=N&sid=…` → `{received, sha256}`.
  `POST /uploads` answers `chunk_bytes: 33554432` (casa's part size; casa
  re-chunks to 8 MB). Uploads are remembered by casa (in memory, 15 min) so
  one runner cannot use another's upload; a casa restart forgets them
  ("stage it again").
- **`file`** buffers at most the requested range (≤ 32 MB) in memory, never
  on disk, so `x-sha256` (of the range) is known up front; each 8 MB link
  chunk is checked against the daemon's sha256 (409 `checksum_mismatch`).
  Devon's `GET /jobs/:id/file` streams the whole file chunk by chunk.
- **Library**: casa saves when it SEES a job `done` (on any `job` read, and
  from an in-memory watcher started at submit, 15 s polls, up to 24 h): the
  outputs the job's `spec.save` names (`finals` = `final:true`), each without
  a `library` result yet. Results (item id + rev, or the refusal) go back to
  the daemon via `/library`; the job view adds `library.link`. Note format:
  `harness job hj_… · <workflow@ver | kind> · <engine op, …> · seed N ·
  validated pass|fail|n/a · <path>`. Tags `harness` + the kind's family.
  Over-cap files are refused before streaming and recorded as `library.error`.
- **Project default (Q1, manager's decision)**: the caller's `project`, else
  **`Image-3D harness`** (not the caller's casa project).
- **Owner**: `runner:<r>/<first 8 hex chars of the sid>` (non-hex sids padded),
  Devon's admin routes see all jobs.
- **jobs**: casa asks the daemon for up to 200 jobs and filters by the owner
  prefix `runner:<r>/` (the daemon's `owner=` is an exact match). WP1 may add
  a prefix filter later; casa then just narrows the query.
- **API check**: `health.api` / `capabilities.api` ≠ 1 → 409 `harness_outdated`.
  A daemon 401 (token mismatch) is 503 `harness_down`.
- **Offline job reads**: 503 `harness_offline` with `last_state` from a small
  in-memory cache of the last state casa saw.
- **Wake**: synchronous in the request: WoL, ≤ 90 s for the runner, ≤ 90 s for
  `GET /v1/health`, then submit (the runner tools wait 240 s for that answer).
- **Script jobs** go to the daemon as `kind:"script"` with one step
  `{name:"script", engine, op:"script", code|file, args, outputs, gpu,
  timeout_s, inputs:{n:"input:n"}}`.
- **Tool args** as §10.3, plus: inputs may also be `{name, upload}`;
  `harness_file` accepts `download_to` as a synonym for `local_path` on get;
  `harness_job` takes `download_dir`. Waiting tools always read the job back
  once (so summaries and Library links are present).
- **GPU lease in `src/imagegen.ts`**: holder `imagegen:<job id>`, ttl 120 s,
  acquire polled every `pollMs` (≤ 3 s, inside WP1's 30 s waiter window) while
  `granted:false` (job `queued`, `waiting_for: "waiting for harness job …"`,
  15 min timeout still applies, nothing sent to ComfyUI); renewed every 20 s
  while ComfyUI runs (not on every poll); released after `/free` (and on any
  failure). If the harness cannot be asked (asleep, no `harness1`, daemon down
  or absent, any daemon error), the job goes ahead and records
  `gpu_lease: "not used: …"`; the reason is in the casa log.
- **No `scripts/casa-harness`**: the design names no CLI for Devon; his admin
  routes exist for a later Lab card.

## 11. Repo layout and delivery

```
scripts/harness/
  README.md                  ops on homepc (install, logs, restart, prune)
  pyproject.toml, uv.lock    harnessd deps (fastapi, uvicorn, pydantic, nvidia-ml-py, pywin32 on Windows)
  harnessd/                  server.py api.py jobs.py queue.py gpu.py (lock, NVML, yield) spawn.py (Job Object)
                             workspace.py manifest.py hashcache.py uploads.py assets.py capabilities.py
                             workflows.py retention.py selfupdate.py power.py config.py
  harnessctl.py              CLI on homepc: install engine|model, health, status, gc, bench, token
  schemas/                   *.schema.json (draft 2020-12) + examples/: common, engine, step-request, step-response,
                             job, manifest, validation, capabilities, workflow, models, asset, api (the contract all WPs code against)
  models.json                model catalogue: id, engine, files [{file, url, sha256, size}], licence, gated, vram
  engines/_common/hx.py      stdlib-only adapter helper
  engines/<id>/              engine.json, adapter.py, ops/*.py, pyproject.toml + uv.lock, install.py, tests/
  engines/comfyui/custom_nodes.json, extra_model_paths.yaml.tmpl
  engines/geometry/profiles/*.json
  workflows/<id>/<ver>.json (+ graph.json)
  bench/                     suite.json, inputs/ (small CC0 refs, < 1 MB each), run.py, report.py
  windows/                   install-harness.ps1, harness-supervisor.ps1, install-harness-task.ps1
  tests/                     pytest; run on Linux (CT105) with fake engines; no GPU needed
src/harness.ts, src/harness-routes.ts, runner/src/harness.mjs, test/harness.test.mjs, runner/test/harness.test.mjs
```

- **Delivery = the runner's own checkout, by pull.** homepc's runner is
  already a git checkout of this repo at `C:\casa-runner`, updated by casa's
  Update button (`self_update`: fetch, ff-only, refuses a dirty tree). The
  daemon **runs from `C:\casa-runner\scripts\harness`** and **writes nothing into
  it**: venvs, models, jobs and state are all under `C:\harness`. That keeps
  the tree clean so runner updates are never refused.
- **Daemon updates**: harnessd records the commit it started on. When idle
  (no running or queued job), it checks every 60 s whether HEAD has moved,
  and if so it exits **42**. Its supervisor runs `uv sync --frozen` for the
  daemon venv when `uv.lock` changed, then starts the new code. A busy daemon
  defers, and `capabilities.harness_commit` shows what is running.
- **Engine installs are explicit jobs** (`kind:"install"`, holds the GPU lock;
  `harnessctl install engine <id>` on homepc does the same). They run
  `uv sync --frozen`, download weights from `models.json` with
  sha256-verify-then-rename, and finish with a health check. A changed engine
  lock after an update marks that engine `needs_install` in capabilities,
  and its ops refuse with that reason. Nothing reinstalls behind anyone's
  back.
- **Supervisor**: Task Scheduler task `casa-harness`, a copy of `casa-comfyui`
  in every respect. It runs at logon and every 5 min (no-op while alive,
  mutex), as Devon (Interactive, Limited), never SYSTEM or elevated, hidden
  via `conhost --headless`, with no `-WakeToRun`. It restarts harnessd with
  backoff from 10 s doubling to 5 min. Logs go to
  `C:\harness\state\logs\harnessd.log`, rotated at 10 MB × 5.
- **Bootstrap** (Devon or a homepc worker, not elevated, once):
  `git -C C:\casa-runner pull`, then `powershell -NoProfile -ExecutionPolicy
  Bypass -File C:\casa-runner\scripts\harness\windows\install-harness.ps1 -Root
  C:\harness -Start`. It is idempotent: it fetches uv, creates the daemon
  venv, makes the token, registers the task, and starts the daemon. Engines
  are installed afterwards, one install job each.

## 12. Benchmarks and licences

### 12.1 Benchmark plan

- Job kind `benchmark` (`scripts/harness/bench/suite.json`) holds the GPU lock and
  refuses to start if Devon is using the GPU. It does 1 cold run (model
  unloaded) plus 3 warm runs per configuration, with fixed seeds.
- **Image suite**: 6 prompts (product shot, character, line-art engraving,
  tileable texture, architectural, text-in-image), at 1024² plus one 1536²,
  per model and precision (Klein 4B bf16, Klein 4B fp8-storage, Klein 9B
  fp8-storage, SDXL+ControlNet, FLUX.1-schnell fp8 baseline). Also depth,
  normals and upscale on 3 fixed photos.
- **3D suite**: 6 reference images: hard-surface prop, organic creature,
  thin-walled vase/cup (wall test), a character for rigging, a relief-like
  flat object, and a mechanical part with holes. Every generator runs at
  default settings and at a quality setting. Every output is then
  `validate`d (generic + print.fdm profile) and rendered with
  `render_previews` (clay + textured).
- **Measurements**: wall time (load / run / total), device peak VRAM over
  baseline (NVML at 250 ms), torch peak alloc, peak RAM, output stats from the
  validation report, and pass/fail on the print profile.
- **Quality score**: the benchmark manager (Claude) scores each contact sheet
  1–5 against a written rubric in `bench/rubric.md` (silhouette fidelity to
  the reference, surface detail, texture fidelity, artefacts). Devon may
  override.
- Results go to `C:\harness\state\benchmarks\<engine>\<op>\<date>.json`,
  feeding the `est_s` values in capabilities. A Markdown report with the
  contact sheets is saved to the Library (project `Image-3D harness`).
  Default selection (which engine a workflow uses when not told) follows the
  table and is written into the workflow's next version, never changed
  silently.

Table format (Markdown in the report, JSON per row):

| Model / workflow | Variant / precision | Input | Settings | Cold s | Warm s (median of 3) | Peak VRAM GB | Peak RAM GB | Output | Print-profile | Quality 1–5 | Notes | Preview |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| hunyuan3d21 shape | fp16 | vase.png | 50 steps, octree 384 | – | – | – | – | – tris, watertight? | pass/fail (min wall) | – | | `bench/…/contact.png` link |

All figures are **measured, never taken from papers**. The 3D rows are still to measure (WP5/WP8).

**Preliminary image results (WP4, 2026-12-06, homepc, one GPU user, `tools/run_workflow.py` through the real adapter, ComfyUI 0.47.0 with `--disable-dynamic-vram --disable-smart-memory`).** Single runs, not the benchmark suite's cold/3×warm protocol. *Peak VRAM* is the device total from `nvidia-smi` (1 s samples, so short spikes can be missed) and includes the ~0.4 GB the desktop holds; where a leftover from a previous run inflated the baseline it says so. Wall seconds include loading models from disk, because ComfyUI moves models back to RAM after every job and the adapter ends with `/free`: roughly 30–60 s of each Klein/SDXL figure is loading, so warm reuse between steps (design §3.2) would cut it. Sample outputs (PNG, a teapot photo and derived maps) are on CT105 under `/home/agent/wp4-work/recv/out`; quality is judged by eye only here, no rubric scores yet.

| Workflow | Model / variant | Settings | Wall s (run 1) | Wall s (run 2) | Peak VRAM GB* | Output | Notes |
|---|---|---|---|---|---|---|---|
| `image.generate.flux2klein` | Klein 4B bf16 | 1024², 4 steps, cfg 1 | 93.2 | 77.9 | 8.1 (run 2) | image | text→image; 2nd run reloads models (--disable-smart-memory); run 1 read 10.2 GB because 5.6 GB was already in use when it started |
| `image.generate.sdxl` | SDXL base 1.0 | 1024², 30 steps dpmpp_2m karras | 85.0 | – | 10.2 | image | base VAE decodes in fp32: higher peak than RealVis |
| `image.generate.sdxl` | RealVisXL V5.0 fp16 | 1024², 30 steps | 54.0 | – | 5.5 | image | model already on disk cache |
| `image.edit.flux2klein` | Klein 4B | 1 ref, 1 MP, 4 steps | 74.9 | – | 8.5 | image | 'make the teapot blue': colour changed, scene kept |
| `image.reference_views` | Klein 4B | 4 views, 0.6 MP, 4 steps | 136.3 | – | 8.2 | view_front, view_right, view_back, view_left, sheet | front/right/back/left + sheet; shape drifts between views (e.g. spout missing in front/back): best-effort |
| `image.img2img.sdxl` | SDXL base | denoise 0.55, 1 MP, 30 steps | 56.1 | – | 5.5 | image |  |
| `image.depth` | Depth Anything V2 Small | 1024 px | 7.2 | – | 0.6 | depth16, depth | 16-bit + 8-bit PNG, near = white |
| `image.depth` | Marigold depth v1-1 fp16 | 768 px, 4 steps, 3 ensemble | 11.7 | – | 6.0 | depth16, depth | first run 73.9 s included the weight download (peak 6.2 GB); 2nd 27.2 s; 3rd 11.7 s (page-cached) |
| `image.normal` | DSINE | 1024 px | 3.8 | – | n/a (8.7 GB were already in use) | normal | needs the timm package (added); non-commercial licence |
| `image.normal` | Marigold normals v1-1 fp16 | 768 px, 4 steps, 3 ensemble | 26.5 | – | 6.0 (first run) | normal | first run 103.6 s incl. download (peak 6.2 GB), second 26.5 s |
| `image.normal` | from height (Sobel) | 1024² | 3.9 | – | 0.4 | normal | CPU-light |
| `image.heightmap` | DA2 Small → levels → normal | 1024 px | 4.0 | – | 0.7 | height16, height, normal | height16 + height + normal |
| `image.controlnet.sdxl` | SDXL + Union promax, hint=depth | 1024², 30 steps | 55.9 | – | 7.9 | hint, image | 2 steps: hint 3.5 s + generate |
| `image.controlnet.sdxl` | SDXL + Union promax, hint=canny | 1024², 30 steps | 51.2 | – | 7.9 | hint, image |  |
| `image.inpaint` | SDXL inpainting 0.1 | crop 1024, 30 steps | 56.0 | – | 5.5 | image, crop | small edit area: flowers small inside the mask circle |
| `image.inpaint` | Klein 4B | crop 1024, 4 steps | 78.3 | – | 8.5 | image, crop | fills the mask; edge slightly visible |
| `image.segment` | Florence-2 large + SAM 2.1 large | 'teapot' | 44.0 | – | 2.1 | mask, overlay, boxes | mask, overlay, boxes JSON; box correct |
| `image.upscale` | RealESRGAN x4plus | 1024² → 4096² | 14.4 | – | 4.5 | image |  |
| `image.upscale` | Ultimate SD Upscale (SDXL, RealESRGAN) | 1024² → 1536², denoise 0.25 | 131.1 | – | 5.5 | image | tile 1024 |
| `image.texture.tileable` | SDXL + SeamlessTile | 1024², 30 steps | 50.0 | – | 5.6 | albedo, height16, normal, roughness, ao, tiled_2x2, seam_check | albedo, height16, normal (wrapping), roughness, AO, 2x2 preview, seam check; derived maps are approximations |
| `3d.texture.project (ComfyUI part)` | SDXL + Union depth ×4 | 4 views, 1024², 30 steps | 181.7 | – | 7.9 | tex_front, tex_right, tex_back, tex_left | views are independent samples |

*Peak VRAM GB: device total (nvidia-smi), includes ~0.4 GB desktop baseline.

### 12.2 Licence table (verify each on its model page before install; "to verify" = not confirmed offline)

| Model / tool | Licence | Commercial use | Gated on HF | Status |
|---|---|---|---|---|
| FLUX.1-schnell (installed) | Apache-2.0 | yes | no | known |
| FLUX.2 [klein] 4B (+ Qwen3-4B text encoder, FLUX.2 VAE) | Apache-2.0 (HF cards of `black-forest-labs/FLUX.2-klein-4B`, `Comfy-Org/flux2-klein-4B`) | yes | no | verified 2026-12-06 |
| FLUX.2 [klein] 9B | FLUX non-commercial licence | no (personal/non-commercial) | yes | to verify |
| FLUX.1-dev / Fill-dev | FLUX.1 [dev] non-commercial | no | yes | known (imagegen doc) |
| SDXL base 1.0, RealVisXL V5.0, SDXL inpainting 0.1 (diffusers; single-file copy by wangqyqq) | CreativeML Open RAIL++-M (HF cards; the single-file inpaint copy has no card of its own, derived from the diffusers repo) | yes, use restrictions | no | verified 2026-12-06 |
| ControlNet-Union SDXL (xinsir, promax) | Apache-2.0 | yes | no | verified 2026-12-06 |
| Depth Anything V2 Small / Base·Large | Apache-2.0 / **CC-BY-NC-4.0** (HF cards) | yes / **no** | no | verified 2026-12-06 (workflows default to Small; Base is installed and flagged) |
| Marigold depth / normals v1-1 | code Apache-2.0; weights CreativeML Open RAIL++-M (HF cards `prs-eth/marigold-depth-v1-1`, `-normals-v1-1`) | yes, use restrictions | no | verified 2026-12-06 |
| DSINE normals (`hr16/Diffusion-Edge/dsine.pt`, code baegwangbin/DSINE) | Imperial College licence: **non-commercial, internal or academic research use only** (LICENSE text read; the HF repo card says MIT, which does not override the upstream code licence) | **no** | no | verified 2026-12-06: personal use only, so `image.normal` offers Marigold as the commercial-safe method |
| SAM 2.1 (Kijai safetensors conversions) | Apache-2.0 (HF card, upstream repo) | yes | no | verified 2026-12-06 |
| Florence-2 large | MIT (HF card) | yes | no | verified 2026-12-06 |
| RealESRGAN x4plus | BSD-3-Clause (GitHub licence) | yes | n/a | verified 2026-12-06 |
| SwinIR (realSR BSRGAN x4 GAN) | Apache-2.0 (GitHub licence) | yes | n/a | verified 2026-12-06 |
| 4x-UltraSharp | CC BY-NC-SA 4.0 (HF card) | **no** | no | verified 2026-12-06: personal use only |
| 4xNomos8kSC, 4xNomos2_hq_dat2 (DAT) | CC BY 4.0 (HF cards) | yes, with attribution | no | verified 2026-12-06 |
| Hunyuan3D 2.1 | Tencent Hunyuan 3D 2.1 Community Licence: **excludes EU, UK, South Korea**; licence needed above a large MAU threshold | yes within terms (US) | no | to verify |
| Hunyuan3D-2 mini/mv/turbo | Tencent Hunyuan 3D 2.0 Community Licence (similar territory terms) | as above | no | to verify |
| Stable Fast 3D | Stability AI Community Licence: free under **USD 1 M annual revenue** | yes under threshold | yes | to verify |
| SPAR3D | Stability AI Community Licence (same) | yes under threshold | yes | to verify |
| TRELLIS / TRELLIS.2 | MIT | yes | no | to verify |
| TripoSG | MIT | yes | no | to verify |
| Step1X-3D | Apache-2.0 | yes | no | to verify |
| Blender | GPL-3.0 (outputs are yours) | yes | n/a | known |
| CadQuery / trimesh / manifold3d / meshoptimizer / CoACD / Instant Meshes | Apache-2.0 / MIT / Apache-2.0 / MIT / MIT / BSD-3 | yes | n/a | to verify (CoACD, Instant Meshes) |
| PyMeshLab | GPL-3.0 (run as a separate tool; nothing redistributed) | yes | n/a | known |

`models.json` carries each model's licence id and `gated`. Capabilities
shows them. Workflows default to licence-permissive models (Klein 4B, DA-V2
Small), and a non-commercial model is used only when the caller names it or
installs it on purpose. Devon's use is personal. Commercial limits matter
only if he sells prints or assets, and the Library note records the model,
so that remains checkable.

**Gated models need Devon** (§13): SF3D, SPAR3D, FLUX.2 Klein 9B, FLUX.1-dev.
He accepts each licence on Hugging Face. Then either he downloads, or he puts
a read token at `C:\harness\secrets\hf_token`, which only `harnessctl`
reads.

**Windows builds**: Hunyuan3D 2.1 (custom rasterizer, mesh painter),
SF3D/SPAR3D (`texture_baker`, `uv_unwrapper`) and possibly TRELLIS ship CUDA
or C++ extensions. Order of preference:

1. Pinned prebuilt Windows wheels, built once and kept at
   `C:\harness\wheels\` with their sha256 in the engine lock.
2. Building them, which needs **VS 2022 Build Tools + CUDA Toolkit 12.4**.
   Their installers need elevation, so this is **Devon's step** (open
   question Q2).

WSL2 is not used. It needs admin, changes the system, and splits the GPU
story.

## 13. Failure modes (all visible)

| Situation | What the caller sees | Notes |
|---|---|---|
| homepc asleep/offline | 503 `harness_offline` "Home PC is asleep or offline: nothing was queued" | `wake:true` wakes it; no wake within 90 s gives `failed`, saying so |
| Runner on old code | 409 `runner_needs_update` (no `harness1`) | Update button |
| harnessd down / not installed | 503 `harness_down` with the runner's reason | task restarts it ≤ 5 min; install hint if `C:\harness` is absent |
| Daemon/casa API mismatch | 409 `harness_outdated` naming both versions | update the runner (pull) |
| Engine not installed / unhealthy / needs_install | 400 `engine_not_installed` (list of installed engines) or the health error | capabilities shows the same |
| Model missing | 400 `model_not_installed` + install command | |
| Model gated | 424 `model_gated` "needs Devon to accept the licence at <url>" | never worked around |
| CUDA OOM | step `failed`, `cuda_oom`, peak VRAM, the op's `low_vram` variant named | auto-retry with `low_vram` **only** if the caller set `on_oom:"low_vram"`; recorded in the manifest |
| Disk low | 507 `disk_low` at submit; mid-job write failure → `failed` `disk_full` | thresholds in capabilities |
| Timeout | `failed` `timeout`, process tree killed, partial outputs kept | |
| Engine crash | `failed` `engine_crashed`, exit code + stderr tail | |
| Daemon restart mid-job | `interrupted`, step named; `retry` resumes | |
| PC slept mid-job | `interrupted` "PC slept HH:MM–HH:MM during step N" | the runner holds the PC awake while a job runs (runner README "Keep-awake") unless its runner is down |
| Devon using the GPU (game) | 409 `gpu_busy_devon` naming the processes; or visible `waiting_gpu` with `wait_for_gpu_s` | never preempts Devon, never preempts a running step |
| GPU held by an imagegen job | `waiting_gpu`, `holder_ahead: "imagegen job …"` | and vice versa for imagegen |
| ComfyUI down | comfyui steps `failed` `comfyui_down` with the reason; `capabilities.gpu.comfyui.up=false` | |
| PyMeshLab plugins blocked (Windows App Control) | steps succeed through fallbacks: `metrics.backend` names the one used, a warning names the blocked backend; capabilities show `degraded` ops | probed once at install (§6.1.1); never loaded at run time; the policy is never changed |
| Validation fails | data, not an error; `print.prepare` export refuses unless `allow_invalid` | output marked `validated:false` |
| Library save refused | job `done`; that output's `library.error` carries casa's reason | file stays on homepc |
| casa restarted | nothing lost (jobs on homepc) | |
| Upload/download checksum mismatch | 409, the transfer must restart | |

## 14. Build phases and work packages

All file scopes are disjoint. The schemas in §2–§8 are the contract; WP0 turns them into
`scripts/harness/schemas/*.schema.json` (+ `examples/`, one valid example each,
`api.<def>.json` for the HTTP bodies in `api.schema.json#/$defs/<def>`).
Conventions fixed there: `job` and `capabilities` are open at the top level
(casa adds `manifest`/`validation_summary`/`previews` and `online`/`machine`
to its answers); `step-request` also carries `args`, `script` and
`declared_outputs` for script steps (§4.2); `validation.pass` is `null` for
the `generic` profile and can never be `true` for a print profile when
`units.assumed` is true (§6.1).
**WP0** turns them into JSON Schema files first (half a day), and the other
WPs code against those schemas, not against each other's code. Only one WP
at a time uses homepc's GPU, so the manager serialises homepc install and
benchmark work.

| WP | Scope (files) | Delivers | Where it can run | Depends on |
|---|---|---|---|---|
| **WP0 contracts** | `scripts/harness/schemas/**`, `scripts/harness/engines/_common/hx.py`, `scripts/harness/models.json` (skeleton), `scripts/harness/tests/test_schemas.py`, `scripts/harness/README.md` (dev quickstart), `scripts/harness/.gitignore`, `scripts/harness/requirements-dev.txt` | JSON Schemas + validator test, adapter helper | CT105 | this doc |
| **WP1 core daemon** | `scripts/harness/harnessd/**`, `scripts/harness/harnessctl.py`, `scripts/harness/pyproject.toml`, `scripts/harness/windows/**`, `scripts/harness/tests/**` (except `test_schemas.py`), `scripts/harness/README.md` (extends WP0's with the homepc ops sections) | API, queue, GPU lock + lease + yield, spawn (Job Object), workspaces, manifest + hash cache, uploads, assets, capabilities, retention, self-update, power/sleep detection, supervisor task; a `fake` engine for tests | CT105 (Linux tests) → homepc bootstrap | WP0 |
| **WP2 geometry engine** | `scripts/harness/engines/geometry/**` | all geometry ops, validation report + profiles, wall thickness, UV metrics, LODs, CoACD collision, CadQuery, heightmap→solid, exports incl. 3MF with units, `preview_raster` | CT105 (Linux; Windows smoke on homepc) | WP0 |
| **WP3 blender engine** | `scripts/harness/engines/blender/**` | `render_previews` (+ thickness/uv variants), uv_unwrap, bake, retopo (QuadriFlow + Instant Meshes), assemble, rig, export_gltf, script | CT105 (Blender Linux, CPU/Eevee where available) → homepc | WP0 |
| **WP4 ComfyUI adapter + image workflows + models** | `scripts/harness/engines/comfyui/**`, `scripts/harness/workflows/image.*/**`, `scripts/harness/workflows/3d.texture.project/**`, comfy entries in `models.json` | adapter, custom-node pins, `extra_model_paths.yaml`, Klein/SDXL/ControlNet/depth/normal/seg/upscale graphs; **plus the imagegen lease in `src/imagegen.ts`** (coordinate with 61e75a7d's branch) | homepc | WP0, WP1 for end-to-end |
| **WP5 3D generators** | `scripts/harness/engines/{hunyuan3d21,sf3d,spar3d}/**`, `scripts/harness/engines/candidates/**`, their `models.json` entries, `scripts/harness/workflows/3d.image_to_*/**`, `3d.texture.hunyuan21` | adapters, pinned installs, Windows wheels (Q2), health ops, low-VRAM variants | homepc (one at a time) | WP0, WP1 |
| **WP6 production workflows** | `scripts/harness/workflows/{print.*,game.*,cad.*,3d.relief_from_image}/**`, `scripts/harness/engines/geometry/profiles/*` additions agreed with WP2 | workflow JSONs + end-to-end tests on fixture meshes | CT105 with geometry+blender | WP2, WP3 ops (spec first) |
| **WP7 casa surface** | `src/harness.ts`, `src/harness-routes.ts`, `src/server.ts` wiring, `runner/src/harness.mjs` (+ registration in `runner/src/team.mjs`/`runner.mjs`), `test/harness.test.mjs`, `runner/test/harness.test.mjs` | op `harness` + allow-list, routes, chunked relay, MCP tools, wake, Library saves | CT105 (fake daemon) | WP0 (API shapes) |
| **WP8 benchmarks** | `scripts/harness/bench/**` | suite, runner, report, first results table → engine defaults | homepc | WP4, WP5 installed |

Phases:

1. **Phase 1, in parallel**: WP0 first, then WP1, WP2, WP3 and WP7 together.
   Exit: on CT105, a fake-engine pipeline goes from an MCP tool through casa
   to the daemon and back, with manifest, validation (real geometry) and
   previews (real Blender).
2. **Phase 2 (homepc)**: WP1 bootstrap on homepc, then WP4, then WP5
   (serialised on the GPU). WP6 continues on CT105.
3. **Phase 3**: WP8 benchmarks. The default engines get chosen. Then the
   Library report and a doc update.

Each WP ends with tests that run under `timeout`, the expected pass counts
stated in its report, and no deploy (the manager merges and deploys).

## Open questions (for the manager or Devon)

- **Q1 Library project default**: the spec names `Image-3D harness` as the
  default. This design uses the caller's casa project first, then
  `Image-3D harness`, to match `generate_image` and `save_to_library`. Should
  the default always be `Image-3D harness`?
- **Q2 Windows CUDA build toolchain**: Hunyuan3D 2.1, SF3D and SPAR3D need
  compiled CUDA extensions. If prebuilt wheels cannot be found or built
  elsewhere, Devon must install VS 2022 Build Tools + CUDA Toolkit 12.4
  (elevated installers) on homepc. OK to ask him?
- **Q3 Gated models**: SF3D, SPAR3D and FLUX.2 Klein 9B need Devon's HF
  licence acceptance (plus download or a token at
  `C:\harness\secrets\hf_token`).
- **Q4 homepc RAM and CPU (resolved)**: homepc is an i9-14900 (24C/32T) with
  64 GB RAM (~46 GB free at the probe), see `docs/ops/homepc-harness-probe.md`.
  Defaults, all in `C:\harness\state\config.json` and reported in
  capabilities `limits`: **`cpu_slots: 2`**, **`cpu_threads: 8`** per CPU step
  (set as `OMP_NUM_THREADS`/`MKL_NUM_THREADS`/`NUMEXPR_NUM_THREADS` and the
  embree/pymeshlab thread count), and a Job Object memory cap of **20 GB per
  GPU step** and **8 GB per CPU step**. Reason: the harness shares the PC with
  Devon, so the worst case is 8 GB × 2 CPU steps + 1 GPU step = 36 GB, which
  keeps ~10 GB of the ~46 GB free at idle in reserve, and 16 of 32 threads
  stay free. Steps already run at BELOW_NORMAL priority. 20 GB for a GPU step
  covers Hunyuan3D paint with sequential CPU offload (published weights plus
  activations well under that). Whether the offload is *fast enough* stays a
  WP5 benchmark question: RAM no longer blocks it. A step that hits its cap
  fails `engine_error` with "memory cap exceeded"; callers may raise the cap
  per step up to 32 GB.
- **Q5 Yield thresholds**: the 30% util / +1.5 GB defaults need tuning on
  homepc with Devon's real use. Is failing fast (rather than waiting) the
  right default?
