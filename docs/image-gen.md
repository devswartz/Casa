# Image generator (ComfyUI + FLUX on the Home PC)

A local AI image generator for laser-engraving art and anything else a casa
project needs (first user: the Cribbage board project). It runs on Devon's
personal PC **homepc** ("Home PC", Windows 11, NVIDIA RTX A2000 12 GB) and is
usable by **any casa manager or worker on any runner** (ct105, workpc, homepc)
and by Devon. Results land in Devon's **Library** (Lab → Library) under the
project the caller names.

Never on the Work PC: it is employer-managed and off limits.

## How it works

```
manager/worker (any runner) ──MCP tool──► its runner ──HTTPS + runner bearer──► casa (CT117)
                                                                                  │ /api/v1/imagegen/*
casa ──runner link (wss, op `comfy`)──► homepc's casa runner ──► ComfyUI 127.0.0.1:8188 ──► GPU
casa ◄── PNG (base64 over the link) ── … ──► Library.save (Devon-only)
```

- **ComfyUI listens on 127.0.0.1 only** and has no authentication of its own.
  Nothing is opened on the LAN or in the Windows firewall. casa reaches it
  only through homepc's own casa runner link (already authenticated, already
  dialled out to casa), op `comfy` (feature `comfy1`, `runner/src/comfy.mjs`),
  which allows just these ComfyUI calls: `GET /system_stats`, `/queue`,
  `/object_info/<node>`, `/history/<id>`, `/view?…`, `POST /prompt`,
  `/upload/image`, `/free`.
- casa (`src/imagegen.ts`, routes in `src/imagegen-routes.ts`) runs each job:
  checks → (wake) → upload inputs → `POST /prompt` → poll `/history` (and
  `/queue` for "queued N / running") → fetch every output with `/view` → save
  each to the Library with `saved_by` written by casa (e.g. `worker 95711655 ·
  Cribbage board@workpc`) → `POST /free` (unload models) once nothing else is
  waiting, so the GPU is given back to Devon.
- **Fail visibly, never queue silently.** homepc asleep → immediate 503
  `imagegen_offline` "Home PC (homepc) is asleep or offline: nothing was
  queued" unless the caller passed `wake: true`. ComfyUI down → 503
  `comfyui_down` with the reason. A runner without `comfy1` → 409
  `runner_needs_update`. Unknown checkpoint → 400 listing what is installed.
  ComfyUI's own validation or execution errors, a job ComfyUI lost (restart),
  homepc going to sleep mid-job (90 s grace) and a 15 min timeout all end the
  job as `failed` with the reason. Nothing is saved on failure.
- Jobs live in casa's memory for 24 h (at most 8 running at once). A casa
  restart loses them; an unknown id says so.
- Which machine: `CASA_IMAGEGEN_RUNNER` in `/opt/casa/.env` (default `homepc`).

## For managers and workers: the MCP tools

Every manager and worker started by casa, on every runner, has:

| Tool | Does |
|---|---|
| `mcp__casa__generate_image {prompt, project?, title?, note?, width?, height?, steps?, seed?, model?, negative?, cfg?, style?, bw?, wake?, download_to?}` | text → image with the built-in engraving workflow; returns the Library id + link and the seed used |
| `mcp__casa__comfy_run {workflow? \| workflow_path?, inputs?: [{name, path? \| library_id?, rev?}], outputs?, project?, title?, note?, save?, wake?, download_dir?}` | ANY ComfyUI API-format workflow (inpainting, img2img, ControlNet, …); returns every output and its Library id |
| `mcp__casa__comfy_status {}` | homepc online/asleep, ComfyUI up, the checkpoints installed, jobs running |
| `mcp__casa__wake_pc {machine, wait_s?}` | wakes homepc (any machine casa can wake), waits up to 300 s, says why if it cannot (docs/ops/wake-homepc.md) |

- `generate_image` defaults: 1024×1024 (256–2048, rounded to 16), 4 steps,
  cfg 1, random seed (returned, so a good result can be repeated),
  `flux1-schnell-fp8.safetensors`, `style: "engraving"`, `bw: true`.
  `style: "engraving"` wraps the prompt in the line-art style text of
  `workflows/flux-schnell-engraving.json`; `style: "none"` sends it as is.
  `bw: true` thresholds the result to pure black and white (ComfyUI
  `ImageToMask → ThresholdMask 0.5 → MaskToImage`), which is what a laser
  wants; `bw: false` keeps the grayscale. Describe the subject plainly
  ("a cribbage board border of interlocking oak leaves"). `negative` has
  little effect on FLUX schnell at cfg 1.
- `comfy_run` inputs: the workflow loads each input by its `name` (e.g. a
  `LoadImage` node with `"image": "ref.png"`). casa uploads it to ComfyUI as
  `casa_<job>_<name>` and rewrites every input that is exactly `<name>`. A name
  the workflow never uses is refused. `path` is a file on the caller's machine;
  `library_id` reads a Library item (latest revision, or `rev`). Up to 8
  images, 24 MB each. For a mask, use `LoadImageMask` on an uploaded image (its
  alpha or a colour channel). Workflows must be **API format** (ComfyUI:
  Workflow → Export (API)); a UI-format file is refused with that hint. casa's
  own `{casa, prompt}` files in `workflows/` are accepted too.
- `outputs: ["9"]` keeps only those nodes' images (default: every `SaveImage`
  output; previews only if there is none). `save: false` keeps them out of the
  Library; `download_dir` (and `download_to` for `generate_image`) copies them
  to the caller's machine to look at.
- Measured on homepc (2026-12-06): a 1024×1024 engraving image takes about
  **40 s** end to end in ComfyUI, model load included, in the gentle memory
  mode (below; ~20 s with the model kept in VRAM, 4 steps ≈ 8 s); casa adds a few seconds of polling and the
  Library save. Example: Library item `b7e51ce1b9798c7c` (project Cribbage
  board), seed 1234.

## HTTP API (any runner, bearer)

The tools are thin clients of these routes; a script on any runner machine can
call them directly. Auth is the runner's own link credential
(`Authorization: Bearer casarun1.<runner>.<secret>`, the one in that runner's
config, checked by `authenticateRunner`) plus `sid`, a casa **team session**
(manager / worker / deploy) of that runner, exactly like the Library's agent
routes (`docs/library.md`). Anything else: 404 (bad bearer) or 403 (not a team
session of this runner, audited). All POST, JSON, at `https://home.devswartz.com`:

| Route | Body | Answer |
|---|---|---|
| `/api/v1/imagegen/agent/generate` | `{sid, prompt, …generate_image's options}` | `201` the job |
| `/api/v1/imagegen/agent/run` | `{sid, workflow, inputs?: [{name, b64} \| {name, library_id, rev?}], outputs?, project?, title?, note?, save?, wake?}` (≤ 90 MB) | `201` the job |
| `/api/v1/imagegen/agent/job` | `{sid, id}` | the job |
| `/api/v1/imagegen/agent/output` | `{sid, id, index}` | that output's bytes (from ComfyUI; homepc must be up) |
| `/api/v1/imagegen/agent/status` | `{sid}` | `{runner, machine, online, comfy, models, error, active}` |

A job: `{id, kind: generate|run, state: waking|starting|uploading|queued|running|saving|done|failed, error, position, project, title, saved_by, params, prompt_id, outputs: [{node, filename, subfolder, type, item_id, rev, link, bytes}], item_id, rev, link, created_at, finished_at}`.
Poll `job` every few seconds until `done` or `failed`. A job is visible only to
sessions of the runner that started it. Errors are `{error, reason}`.

Devon's own (admin cookie, the Library's surface gate; anyone else 404):
`POST /api/v1/imagegen/generate` and `/run` (same bodies without `sid`,
`project` required), `GET /api/v1/imagegen/status`, `/jobs`, `/jobs/:id`,
`/jobs/:id/output/:index`. On CT105, `scripts/casa-image "PROMPT" --project P
[--seed N] [--gray] [--wake] …` uses these with Devon's unattended sign-in
(like `scripts/casa-save`), and `scripts/casa-image --status`.

## Waking homepc

homepc does idle-sleep (S3), on AC too (it slept under a worker on
2026-12-18). Its runner holds it awake while a session works, while a ComfyUI
prompt is running or queued, and while a harness job or GPU lease is active,
then 2 min more (`runner/README.md` "Keep-awake"). If it is asleep, `wake: true` (tools and HTTP) makes casa send
its existing Wake-on-LAN (the Wake button's path: ct105's runner sends the
magic packet, see `runner/README.md` "Waking a sleeping machine" and
`docs/ops/wake-homepc.md`), waits up to 5 min for the runner, then up to 90 s
for ComfyUI, then runs. If it does not come back the job fails saying so;
`wake_pc` tells why (asleep/off vs awake with no runner).
`scripts/wake-homepc` does the same from CT105.

## On homepc

| What | Where |
|---|---|
| ComfyUI (Windows portable, NVIDIA, embedded Python 3.13) | `C:\ComfyUI\ComfyUI_windows_portable` |
| Checkpoint: FLUX.1-schnell fp8 all-in-one (UNet + CLIP-L + T5-XXL fp8 + VAE; Apache-2.0) | `…\ComfyUI\models\checkpoints\flux1-schnell-fp8.safetensors` (16.1 GB) |
| Split FLUX parts for dev / Fill-dev workflows (ungated) | `…\models\text_encoders\t5xxl_fp8_e4m3fn.safetensors` (4.6 GB), `clip_l.safetensors` (0.2 GB), `…\models\vae\ae.safetensors` (0.3 GB) |
| Outputs (ComfyUI's own copy) and uploaded inputs | `…\ComfyUI\output\casa\`, `…\ComfyUI\input\casa_*` |
| Supervisor + logs | `C:\ComfyUI\casa\comfyui-supervisor.ps1`, `comfyui.log` (supervisor), `comfyui.out.log` / `comfyui.err.log` (ComfyUI), `install.log` |
| Downloaded installer archive (can be deleted) | `C:\ComfyUI\downloads\` (2 GB) |

Disk: about 26 GB in all (C: had 829 GB free before, 749 GB after).
Outputs accumulate slowly in `output\casa\` (a B/W 1024² PNG is tens of KB);
the Library holds the kept copy, so that folder can be emptied any time.

**Auto-start**: Task Scheduler task `casa-comfyui` (Devon's own rights,
Interactive, Limited, never SYSTEM, never elevated, hidden via
`conhost --headless`), triggered at logon and every 5 minutes (a no-op while
the supervisor lives, one instance by mutex). The supervisor starts ComfyUI
with `--listen 127.0.0.1 --port 8188 --disable-auto-launch
--disable-dynamic-vram --disable-smart-memory` and restarts it
whenever it exits (10 s, doubling up to 5 min while it keeps crashing).
Stopping the task stops ComfyUI.

**GPU memory**: the two `--disable-*` flags make ComfyUI move the model back
to RAM after every job, so Devon's GPU is free between jobs (measured: 0.3 GB
held after a job, against 8.1 GB with ComfyUI 0.47's default dynamic VRAM,
which `/free` did not release). The price is speed: ~40 s instead of ~20 s per
1024² job. To trade back, run the supervisor with `-KeepInVram` (edit the
task's arguments). No power setting is touched and nothing holds
the PC awake (`-WakeToRun` is not set).

**Restart ComfyUI** (from a homepc session or PowerShell on homepc):
`Stop-ScheduledTask casa-comfyui; Start-ScheduledTask casa-comfyui`. Or just
kill its `python.exe`: the supervisor starts it again within 10 s.

**Install / repair** (re-runnable; skips what is present, resumes downloads):
```
powershell -NoProfile -ExecutionPolicy Bypass -File <casa checkout>\scripts\imagegen\windows\install-comfyui.ps1 -Root C:\ComfyUI -Start
```
`-NoModel` / `-NoSplit` skip the checkpoint / split parts; `-NoTask` skips the
task. The task alone: `install-comfyui-task.ps1 -Root C:\ComfyUI [-Start]`.

## FLUX.1-dev and FLUX.1-Fill-dev (inpainting): installed 2026-12-06

Both are **gated** on Hugging Face and under the **FLUX.1 [dev] Non-Commercial
licence**: fine for Devon's personal use, **not for commercial use of the
model** (don't build a paid product on them; see the licence's output terms).
Devon accepted the licence on both BFL model pages and gave a read token, kept
on homepc only at `C:\harness\secrets\hf_token` (never in a chat, doc or
commit). Catalogue entries: `flux1.dev.fp8`, `flux1.fill.dev` in
`scripts/harness/models.json` (sha256 + size recorded).

| Model | File on homepc | Size | Use |
|---|---|---|---|
| FLUX.1-dev fp8 all-in-one (Comfy-Org's fp8 of the official weights; UNet + CLIP-L + T5-XXL fp8 + VAE) | `C:\harness\models\comfy\checkpoints\flux1-dev-fp8.safetensors` (checkpoint name `flux1-dev-fp8.safetensors`, listed by `comfy_status`) | 17.2 GB | text to image |
| FLUX.1-Fill-dev, official bf16 | `C:\harness\models\comfy\diffusion_models\flux1-fill-dev.safetensors` (not in `comfy_status`) | 23.8 GB | inpainting / outpainting |

Both folders are search paths through `extra_model_paths.yaml` (`harness` entry).

**flux1-dev workflow nodes** (API format, for `comfy_run`): `CheckpointLoaderSimple`
(`flux1-dev-fp8.safetensors`) → `CLIPTextEncode` → `FluxGuidance` (3.5) →
`KSampler` (cfg **1**, `euler`/`simple`, 20 steps) with an empty negative
`CLIPTextEncode`, `EmptySD3LatentImage`, `VAEDecode`, `SaveImage`. Measured:
512×512, 20 steps: 81 s including the model load, peak VRAM 11.1 GB (12 GB card:
leave no other GPU job running; take the harnessd lease).

**Fill-dev workflow nodes**: `UNETLoader` (`flux1-fill-dev.safetensors`,
`weight_dtype fp8_e4m3fn` to fit 12 GB) + `DualCLIPLoader` (`clip_l`,
`t5xxl_fp8_e4m3fn`, type `flux`) + `VAELoader` (`ae`) + `LoadImage` (mask = the
image's alpha: transparent = repaint) → `InpaintModelConditioning` (positive
from `FluxGuidance` **30**, empty negative, vae, pixels, mask) → `KSampler`
(cfg 1, euler/normal) → `VAEDecode` → `SaveImage`. Measured: 512×512, 20 steps, a
centre-square mask: 107 s including the load, peak VRAM 11.8 GB; the masked
square was repainted as asked.

`comfy_status` lists the checkpoints; models loaded by `UNETLoader` live in
`models\diffusion_models` and are not in that list (ComfyUI validates the name
when the workflow runs).

## Code and tests

`src/imagegen.ts`, `src/imagegen-routes.ts`, wiring in `src/server.ts`;
`runner/src/comfy.mjs` (op + tools), `runner/src/team.mjs`, `runner/src/runner.mjs`;
`workflows/flux-schnell-engraving.json`; `scripts/imagegen/windows/*.ps1`;
`scripts/casa-image`, `scripts/wake-homepc`. Tests: `test/imagegen.test.mjs`
(fake ComfyUI behind a fake hub, the real routes and the real runner client
over HTTP), `runner/test/comfy.test.mjs`.
