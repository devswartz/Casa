# homepc probe for the image + 3D generation harness (Phase 0)

Probed 2026-12-06 from CT105, read-only (nothing installed, no setting touched).
homepc = Devon's personal PC, runner `homepc`, LAN 192.168.12.179. The Work PC
(`workpc`) was not touched and must never be.

## 1. How a CT105 worker runs things on homepc

There is **no ssh/WinRM/RDP path**. From CT105 `ping` and ports 22/3389/5985
get no answer, `sshd` is not installed on homepc, and homepc does not trust
CT105's key. The only mechanism that exists is **a casa session on the homepc
runner**, started through casa's API (the same one 61e75a7d used to install
ComfyUI). The session is a Claude agent running *on homepc* as the local user
`homepc\devsw` (Medium integrity, **not administrator**), in
`C:\Users\devsw\Claude` (project `home`, the only project), PowerShell 5.1.

Status / awake check (works only if homepc is awake and its runner connected;
`dirs` is answered by the runner itself):
```
bash /home/agent/casa-work-jobs/casa-api.sh GET /api/v1/claude/runners/homepc/dirs
```
Awake = JSON listing `C:\Users\devsw`; asleep = an error. (Today: awake.)
Wake if asleep (existing, allowed path; wakes from S3 sleep only, not
hibernate/shutdown): `POST /api/v1/claude/runners/homepc/wake` through
casa-api.sh, or `scripts/wake-homepc` / `ssh root@192.168.12.50 python3 /root/wake_pc.py`.

Run a command: write the instruction as a prompt file, then use the helper
`/home/agent/imagegen-work/hp.sh` (written by 61e75a7d; it wraps casa-api.sh):
```
hp.sh start prompt.txt          # POST /api/v1/claude/sessions
                                #  {"runner":"homepc","project":"home","text":...,"mode":"bypassPermissions",
                                #   "model":"sonnet","from":"agent","as":"<worker-name>"}  -> prints session JSON (id)
hp.sh send  <sid> prompt.txt    # POST /api/v1/claude/sessions/<sid>/message  (follow-up turn, same session)
hp.sh wait  <sid> [maxsec]      # polls GET /api/v1/claude/sessions/<sid> until idle, prints the last text
hp.sh raw   <sid> [limit]       # raw events
```
The prompt must say precisely what to run and to "reply with raw output only";
the homepc agent runs it in PowerShell and returns the text. This probe took two
sessions (about 1-2 min each). Caveats: the executor is an LLM, so ask for raw
output and watch for blank sections (two items in the second probe came back
empty and are reported as unknown below); long jobs should be launched
detached (`Start-Process`/scheduled task like `casa-comfyui`) and polled with
`send`; a session counts against Devon's Claude account usage; sessions appear
in the casa Claude page under Home PC.

Files: no shared mount and no scp target. Existing pattern (61e75a7d,
`/home/agent/imagegen-work/recv.mjs`): CT105 runs a tiny token-protected HTTP
receiver (`node recv.mjs <token>`, listens 192.168.12.191:18731, accepts
`PUT /<name>?t=<token>`, 3 h life); homepc uploads with
`curl.exe -T file "http://192.168.12.191:18731/<name>?t=<token>"` (TCP from
homepc to CT105 works). For CT105 -> homepc, serve a file from a temporary
`python3 -m http.server`/node server bound to 192.168.12.191 (token path) and have
homepc `curl.exe -o`. Images can also go via casa itself: the ComfyUI op
(`comfy_run`/`generate_image`, see docs/image-gen.md) uploads inputs and saves
outputs to the Library. `scp.exe`, `curl.exe`, `tar.exe` exist on homepc;
there is no 7-Zip.

**Can a worker run directly ON homepc?** Yes. A worker started with
`runner:"homepc", project:"home"` (casa Claude page, or the API above, or a
manager's worker spawn on that runner) executes its tools locally on homepc
(PowerShell, `C:\Users\devsw\Claude`). Only the `home` project exists; further
projects are added live with `POST /api/v1/claude/runners/homepc/projects
{"name","path"}` (runner README "Adding a project live"), e.g. a `harness`
project at `C:\harness`. That is the better structure for Phases 1+: install
and test with a worker living on homepc, instead of relaying prompts from
CT105. Limit: runner/agent runs as non-admin `devsw`, so anything needing
elevation (MSVC Build Tools installer, CUDA toolkit installer, long-path
registry key) is a Devon step.

## 2. Facts collected

| Item | Value |
|---|---|
| Windows | 11 Pro, DisplayVersion **26H2**, build **26300** (NT 10.0.26300.0; ProductName reports "Windows 10 Pro" as it always does) |
| CPU | Intel Core i9-14900, 24 cores / 32 threads |
| RAM | 64 GB (63.6 GiB); ~46 GiB free at probe time |
| GPU | NVIDIA RTX A2000 12 GB (12282 MiB), WDDM, **driver 596.51, CUDA 13.2** (driver-side); idle 38 C |
| VRAM now | 1313 MiB used / 10797 MiB free (ComfyUI python PID 33364, display, Edge, Lunar Client, Bambu Studio, ChatGPT/Codex, Claude all hold some). Devon uses this GPU for other things; budget ~10 GB |
| Disk | one physical disk: Samsung MZVL21T0HDLU NVMe SSD 954 GB. **Only drive C:** (951.6 GB NTFS, **748.8-749 GB free**, 218 GB used) plus 2 GB WinRE. **No D:** drive |
| Biggest C: users | OneDrive 116 GB, AppData 29 GB, Downloads 10 GB, ComfyUI 27.4 GB, .lunarclient 3 GB |
| Python | **none usable**: `python`/`python3` are Microsoft Store stubs, no `py` launcher, no `py -0p`. ComfyUI has its own embedded Python 3.13.14 (torch 2.14.1+cu130) in `C:\ComfyUI\ComfyUI_windows_portable\python_embeded` |
| git | 2.55.0.windows.5 at `C:\Program Files\Git\cmd\git.exe` |
| Node | `C:\Program Files\nodejs\node.exe` |
| Blender | **installed**: 5.2.1 LTS (build 2026-08-25) at `C:\Program Files\Blender Foundation\Blender 5.2\blender.exe` |
| MSVC / VS Build Tools | **not installed** (`cl` absent, no vswhere, no VS Installer) |
| CUDA toolkit / nvcc | **not installed** (no `CUDA_PATH`, no NVIDIA GPU Computing Toolkit dir). Torch wheels carry their own CUDA runtime; compiling CUDA extensions needs the toolkit + MSVC |
| uv, conda/miniconda/anaconda | not installed |
| 7-Zip | not installed (`tar.exe` can unpack zip/tar; ComfyUI was extracted from its 7z by 61e75a7d some other way) |
| ffmpeg/ffprobe, cmake, ninja | not installed |
| winget | v1.29.380 present |
| OpenSSH | client only (OpenSSH_for_Windows 9.5p2, scp.exe); sshd service not present |
| PowerShell | 5.1.26100.9818; ExecutionPolicy CurrentUser RemoteSigned (Process Bypass in the agent session) |
| Privileges | `homepc\devsw`, **not admin**, Medium integrity |
| LongPathsEnabled | 0 (deep model/repo trees can hit 260-char limits: keep roots short) |
| Sleep | AC "sleep after" = 0 (never), DC = 1500 s (25 min) |
| ComfyUI | `C:\ComfyUI` present (casa, ComfyUI_windows_portable, downloads; 27.4 GB). **Running**: ComfyUI 0.47.0, frontend 1.59.15, Python 3.13.14, torch 2.14.1+cu130, listening **127.0.0.1:8188** only (PID 33364), cuda:0 RTX A2000 cudaMallocAsync, vram_total 12.88 GB, free 11.8 GB at the time. Task `casa-comfyui` state Running (logon + 5-min trigger). Reachable only via casa's runner op `comfy` |

Not established (blank in the probe reply): display name of the video
controller list and the `sshd` Get-Service line (consistent with "not
installed", but unconfirmed); whether OneDrive "Files On-Demand" keeps its 116 GB
local (it counts toward C: used).

## 3. Disk estimate and recommendation

Planned footprint (rough upper bounds): FLUX.2 Klein ~15-25 GB (+ text
encoder), SDXL + ControlNets ~30-40 GB, depth/seg/upscale models ~10 GB,
Hunyuan3D 2.1 (shape + paint, ~30-40 GB with its dependencies and caches),
Stable Fast 3D ~10 GB, SPAR3D ~10 GB, Python envs with torch (each ~5-8 GB, 3-4
envs), Blender already present, geometry libs ~2 GB, plus caches/outputs
headroom: **~150-250 GB**. C: has **~749 GB free**, so it fits with >500 GB left
even at the top of the range. **Disk is sufficient.** No second drive exists, so
nothing can be placed "elsewhere"; the real constraint is keeping Devon's
OneDrive/Downloads headroom (still >400 GB free after 250 GB).

Recommendation: a **short, dedicated root `C:\harness`** (not under
`C:\Users`, not OneDrive-synced, short path because LongPaths is off), created
by the homepc worker as `devsw` (C:\ root creation worked for `C:\ComfyUI`).
Layout: `C:\harness\models` (shared model store, point ComfyUI
`extra_model_paths.yaml` at it or symlink), `C:\harness\engines\<hunyuan3d|sf3d|spar3d>`,
`C:\harness\venvs\<name>`, `C:\harness\cache` (set `HF_HOME`/`TORCH_HOME`/
`PIP_CACHE_DIR` here so nothing fills AppData), `C:\harness\work`. Keep the existing
`C:\ComfyUI` as is. Add a casa project `harness` -> `C:\harness` on the homepc
runner so workers can run there directly.

## 4. Blockers / things for Phase 1

- **No Python**: needs a managed Python (e.g. `winget install Python.Python.3.12`
  or uv, per-user, no admin) or use ComfyUI's embedded 3.13. Hunyuan3D/SF3D/SPAR3D
  typically pin Python 3.10-3.12 and torch/CUDA combos: plan separate venvs.
- **No MSVC and no CUDA toolkit**: Hunyuan3D 2.1's paint pipeline compiles CUDA
  extensions (custom rasterizer, differentiable renderer); that needs VS Build
  Tools (C++ workload) + CUDA toolkit matching the torch build, both of which need
  admin to install: Devon's step (or find prebuilt wheels). The driver (CUDA 13.2)
  is new enough for cu128/cu130 wheels.
- 12 GB VRAM shared with Devon's desktop apps: run one heavy model at a time and
  `POST /free` ComfyUI after jobs.
- Runner session as non-admin; ComfyUI binds localhost only (keep it so).
