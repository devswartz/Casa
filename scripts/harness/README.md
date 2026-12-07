# Image & 3D harness: dev quickstart

Architecture and contracts: [`docs/image-3d-harness.md`](../../docs/image-3d-harness.md).
Probe of the target machine: [`docs/ops/homepc-harness-probe.md`](../../docs/ops/homepc-harness-probe.md).

This directory is the harness code, delivered by the homepc runner's own
checkout (`C:\casa-runner\scripts\harness`). Nothing binary lives here: venvs,
weights, Blender and outputs go to `C:\harness` on homepc (see `.gitignore`).

## Contents (WP0)

- `schemas/*.schema.json`: JSON Schema draft 2020-12 for every contract (engine, step-request/response,
  job, manifest, validation, capabilities, workflow, models, asset, HTTP API bodies). `schemas/examples/`
  has one valid example each (`api.<def>.json` validates against `api.schema.json#/$defs/<def>`).
- `engines/_common/hx.py`: stdlib-only adapter helper (`read_request`, `progress`, `write_response`, `versions`, `fail`).
- `models.json`: model catalogue skeleton (`sha256`/`size` are null until installed).

## Contents (WP1)

- `harnessd/`: the daemon (stdlib only, Python 3.12). `server.py` HTTP API + wiring, `jobs.py` queue/steps/pipelines/
  manifests/retention, `gpu.py` NVML (ctypes) + ComfyUI client + the slot manager (GPU lock, imagegen leases,
  yield-to-Devon), `spawn.py` step processes (Job Object on Windows, process group on Linux), `uploads.py`,
  `assets.py`, `capabilities.py`, `workflows.py`, `engines.py`, `hashcache.py`, `power.py` (sleep detection),
  `selfupdate.py` (exit 42), `config.py`, `hostinfo.py`.
- `harnessctl.py`: local CLI (status, caps, jobs, run, tail, cancel/retry/finalize/pin, install engine, lock, gc, token, serve).
- `engines/fake/`: test engine (ok, copy, cpu_sleep, gpu, progress, crash, oom + low_vram, fail, hang, spawn_child,
  script, health) and an `install.py` showing the install hook. Disabled in production (`disabled_engines`).
- `windows/`: `install-harness.ps1` (bootstrap), `harness-supervisor.ps1`, `install-harness-task.ps1`.
- `pyproject.toml` + `uv.lock`: no runtime dependencies; dev group = pytest, jsonschema.

## Run the tests (CT105 or any Linux box, no GPU)

```
cd scripts/harness
uv sync --frozen                     # .venv with Python 3.12 + dev group
timeout 600 .venv/bin/python -m pytest -q tests
```

The daemon tests start real `harnessd` instances on 127.0.0.1:<ephemeral port> with a temp root, the fake engine,
and NVML/ComfyUI test doubles (`tests/conftest.py`). The old `requirements-dev.txt` route still works.

# Operating harnessd on homepc

Layout (`C:\harness`): `bin\uv.exe`, `python\` (uv-managed Pythons), `cache\uv\`, `daemon\venv` +
`daemon\harness-supervisor.ps1`, `engines\<id>\installed.json`, `models\`, `jobs\<id>\`, `assets\`,
`tmp\uploads\`, `state\{harness.sqlite, hashcache.sqlite, daemon.token, config.json, gpu.json, benchmarks\, logs\}`.
The daemon runs from the runner checkout (`C:\casa-runner\scripts\harness`) and writes nothing into it.

## Install / bootstrap (once, as Devon, not elevated)

```
git -C C:\casa-runner pull
powershell -NoProfile -ExecutionPolicy Bypass -File C:\casa-runner\scripts\harness\windows\install-harness.ps1 -Root C:\harness -Start
```

`-Repo` is the checkout the daemon runs from (default `C:\casa-runner`, the runner's own checkout, once the
harness is on main). Before that, or to test a branch, clone it anywhere and pass it: homepc was bootstrapped
from `C:\harness\src` (a clone of a git bundle) with `-Repo C:\harness\src`; the task and supervisor keep
that path. Re-run the installer with `-Repo C:\casa-runner` to switch (see `docs/ops/homepc-harness-bootstrap.md`).

Idempotent. Fetches uv, installs Python 3.12 under `C:\harness\python`, `uv sync --frozen --no-dev` into
`C:\harness\daemon\venv`, makes the token, copies the supervisor and registers task `casa-harness`
(at logon + every 5 min, Interactive/Limited, hidden via `conhost --headless`, single instance by mutex,
no `-WakeToRun`, no power or firewall changes). Then install engines, one job each:

```
set H=C:\harness\daemon\venv\Scripts\python.exe C:\casa-runner\scripts\harness\harnessctl.py
%H% install engine geometry --wait          (waits up to --wait-gpu 3600 s if the GPU is busy)
```

Smoke test of a live install (fake engine enabled in `state\config.json`, CPU only, kills and restarts the
daemon once): `C:\harness\daemon\venv\Scripts\python.exe <repo>\scripts\harness\windows\smoke-harness.py [--selfupdate]`.

An install job holds the GPU lock and runs `engines\<id>\install.py <request.json>` with the daemon's Python
(it must write `C:\harness\engines\<id>\installed.json`: `python`/`blender` paths, `lock_sha256`), then the
engine's `health` op; the result lands in `installed.json` and capabilities.

## Day to day

| What | How |
|---|---|
| Is it up? what runs? | `%H% status` (version, commit, pending update, GPU lock holder, active jobs) |
| Capabilities | `%H% caps` (or `--json`): GPU, disk, engines (health), models, workflows, and `unavailable` reasons |
| Run a job by hand | `%H% run spec.json --tail` (owner `admin`, project `Image-3D harness` unless the spec says otherwise) |
| Follow / stop | `%H% tail <id>`, `%H% cancel <id>`, `%H% retry <id>` |
| GPU lock | `%H% lock` (holders, waiters, last ComfyUI `/free`, expired leases) |
| Prune now | `%H% gc` (the daemon also sweeps daily when idle) |
| Logs | `C:\harness\state\logs\harnessd.log` (10 MB x 5), `supervisor.log`, `harnessd.out/err.log`; per job `jobs\<id>\log.txt` |
| Restart | `Stop-ScheduledTask casa-harness; Start-ScheduledTask casa-harness` (running jobs become `interrupted`; `retry` resumes) |
| Update | pull the runner checkout (casa Update button). harnessd notices HEAD moved, waits until idle, exits 42; the supervisor re-syncs the venv if `uv.lock` changed and restarts it |

ComfyUI warm reuse: when a job's next GPU step (or the earliest job waiting for the GPU) is also `comfyui`, harnessd passes
`params.free=false` to the current ComfyUI step so models stay loaded; an explicit `free` in the step is never overridden,
and any other engine taking the GPU still gets a `/free` first.

## Settings (`C:\harness\state\config.json`, all optional)

`gpu_slots` 1, `cpu_slots` 2, `cpu_threads` 8, `mem_cap_mb` {gpu 20480, cpu 8192}, `max_queue` 32,
`step_timeout_max_s` 7200, `script_timeout_s` 600, `job_timeout_max_s` 21600, `disk_floor_gb` 60, `disk_cap_gb` 400,
`retention_days` 30, `open_idle_s` 86400, `comfyui_url` http://127.0.0.1:8188, `devon_sample_s` 5,
`devon_util_pct` 30, `devon_vram_over_baseline_mb` 1536, `devon_recheck_s` 30, `lease_waiter_s` 30,
`disabled_engines` ["fake"], `workflows_dirs` [], `machine` (defaults to the host name). Restart to apply.

## HTTP API (127.0.0.1:8189, `Authorization: Bearer <state\daemon.token>`)

Any `Origin` header, or a `Host` other than `127.0.0.1:8189`, gets 403. Errors are `{error, reason}`
(`api.schema.json#/$defs/error_response`).

```
GET  /v1/health | /v1/capabilities[?refresh=1] | /v1/lock
GET  /v1/jobs?owner=&state=&limit=        GET /v1/jobs/<id>      GET /v1/jobs/<id>/manifest   GET /v1/jobs/<id>/log?offset=
GET  /v1/jobs/<id>/files?dir=             GET /v1/jobs/<id>/file?path=&offset=&length=   (<= 8 MB, b64 + sha256)
POST /v1/jobs                             (daemon_job_spec: workflow | steps | reproduce | kind install/benchmark/script)
POST /v1/jobs/<id>/steps                  (append to an open job)
POST /v1/jobs/<id>/cancel | retry | finalize | pin | unpin
POST /v1/jobs/<id>/library                {output, item_id, rev} | {output, error}   (casa records a Library save)
POST /v1/uploads {name, bytes, owner?} -> {upload, chunk_bytes}
PUT  /v1/uploads/<u>?offset=N             (raw bytes, or JSON {"b64": ...}; <= 8 MB)
POST /v1/uploads/<u>/finish {sha256}      (409 checksum_mismatch drops the upload: restart it)
POST /v1/lock/acquire {holder:"imagegen:<id>", ttl_s} -> {holder, granted, position, holder_ahead, expires_in_s}
POST /v1/lock/renew {holder, ttl_s}       (404 when the lease expired)    POST /v1/lock/release {holder} -> {released}
GET  /v1/assets?kind=&q=   GET /v1/assets/<id>   POST /v1/assets {from_job, path, kind, title, tags, id?}   DELETE /v1/assets/<id>
POST /v1/admin/gc
```

casa's own `npm test` only globs `test/*.test.mjs` and `tsc` only compiles `src/`, so none of this is picked up by them.
