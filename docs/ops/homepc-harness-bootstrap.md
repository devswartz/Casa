# homepc harness bootstrap (harnessd + geometry engine on Windows)

Done 2026-12-06 by worker `4c9b8d7e` (branch `casa/4c9b8d7e-harness-homepc-bootstrap`), entirely through a
casa session on runner `homepc`, project `home` (user `devsw`, not elevated). Nothing elevated was run, and no
power, firewall or AV setting was changed. The homepc runner's config and the Work PC were not touched.
ComfyUI kept running throughout (WP4 was using it), and no harness job used the GPU.
Design: `docs/image-3d-harness.md` §2, §3, §11. Earlier steps: `homepc-harness-probe.md` and
`homepc-harness-toolchain.md`.

## 1. What is installed where

| Item | Where |
|---|---|
| Harness code (temporary) | `C:\harness\src`: a `git clone` of a git bundle of the branch (served from CT105; the branch is not on GitHub). Other workers deploy merges there too (WP5 3b69b595 deployed `185aa18` = this branch + WP5). `C:\harness\tmp\upd.ps1` fetches a new bundle and **fast-forwards only**: a bundle that does not contain the current HEAD is refused, never reset over |
| Blender engine | `C:\harness\engines\blender\blender-5.2.1-windows-x64` (0.9 GB; zip sha256-verified, fetched from the clarkson.edu mirror when download.blender.org refused) + `installed.json` |
| Daemon venv | `C:\harness\daemon\venv` (uv, CPython 3.12.16; harnessd is stdlib-only). `daemon\synced-uv.lock.sha256` records the lock it was synced from |
| Supervisor | `C:\harness\daemon\harness-supervisor.ps1` (a copy, so an update never edits a running supervisor) |
| Task | `casa-harness`: `conhost.exe --headless powershell.exe ... -File C:\harness\daemon\harness-supervisor.ps1 -Root "C:\harness" -Repo "C:\harness\src"`. User `devsw`, LogonType Interactive, RunLevel Limited, Hidden, WakeToRun False, MultipleInstances IgnoreNew, triggers: at logon + every 5 min |
| Token | `C:\harness\state\daemon.token` (the profile's default ACL). `harnessctl token` prints the path |
| State / logs | `C:\harness\state\` (`harness.sqlite`, `gpu.json` baseline, `config.json`), `C:\harness\state\logs\` (`harnessd.log`, `supervisor.log`, `harnessd.out/err.log`, `install.log`) |
| uv cache | `C:\harness\cache\uv` (the toolchain worker's existing cache; the scripts used `uv-cache\` before, which would have duplicated 9 GB) |
| Geometry engine | `C:\harness\engines\geometry\venv` (CPython 3.12, `uv sync --frozen --compile-bytecode`, no `meshopt` extra) + `installed.json` (lock sha, timings, health) |
| Test venv (removable) | `C:\harness\tmp\devvenv` (daemon dev group, for pytest), `C:\harness\tmp\pt-*` (pytest temp dirs) |
| API | `127.0.0.1:8189` only |

`C:\harness\state\config.json` is `{}` (production defaults: fake engine disabled). It held
`{"disabled_engines": []}` during the smoke tests; the change applies at the daemon's next restart (it was not
forced, because other workers' jobs may be running). Re-enable the fake engine only for a smoke test.

## 2. (Re)install

Not elevated, from any PowerShell on homepc:

```
powershell -NoProfile -ExecutionPolicy Bypass -File C:\harness\src\scripts\harness\windows\install-harness.ps1 -Root C:\harness -Repo C:\harness\src -Start
C:\harness\daemon\venv\Scripts\python.exe C:\harness\src\scripts\harness\harnessctl.py install engine geometry --wait
```

`-Repo` is the checkout the daemon runs from. The installer passes it to the task and the supervisor, and
harnessd's self-update watches that checkout's HEAD. **Once the harness is on main**, switch to the runner's own
checkout, as the design intends:

```
git -C C:\casa-runner pull            (or the casa Update button)
powershell -NoProfile -ExecutionPolicy Bypass -File C:\casa-runner\scripts\harness\windows\install-harness.ps1 -Root C:\harness -Start
C:\harness\daemon\venv\Scripts\python.exe C:\casa-runner\scripts\harness\harnessctl.py install engine geometry --wait
```

(`-Repo` defaults to `C:\casa-runner`). Then `C:\harness\src` can be deleted. The geometry install records
`{repo}` paths at run time, so it does not need reinstalling unless its `uv.lock` changes.

The installer is idempotent: it re-registers the task with `-Force` and skips uv/Python if they are present.
`harnessctl install engine <id>` waits up to `--wait-gpu 3600` s if the GPU is busy, because an install job holds
the GPU lock and Devon's games or ComfyUI would otherwise fail it at once with `gpu_busy_devon`.

## 3. Start, stop, restart, logs

| What | How |
|---|---|
| Status | `C:\harness\daemon\venv\Scripts\python.exe <repo>\scripts\harness\harnessctl.py status` (and `caps`) |
| Stop | `Stop-ScheduledTask casa-harness`. The supervisor sees its conhost go and stops harnessd; engine children die with harnessd's Job Objects. The 5-minute trigger starts it again, so to keep it down use `Disable-ScheduledTask casa-harness` |
| Start | `Start-ScheduledTask casa-harness` (or wait up to 5 min) |
| Restart | `Stop-ScheduledTask casa-harness; Start-ScheduledTask casa-harness` (running jobs become `interrupted`; `retry` resumes) |
| Logs | `C:\harness\state\logs\supervisor.log` (starts, exits, restarts, uv syncs), `harnessd.log` (10 MB x 5), `harnessd.err.log`; per job `C:\harness\jobs\<id>\log.txt` |
| Smoke test | `C:\harness\daemon\venv\Scripts\python.exe <repo>\scripts\harness\windows\smoke-harness.py [--selfupdate]` (needs the fake engine enabled; CPU only; kills the daemon once on purpose) |

Note: `daemon\venv\Scripts\python.exe` is uv's venv *launcher*, so each harnessd shows as two `python.exe`
processes: the launcher (the PID the supervisor logs) and the interpreter (the PID `/v1/health` reports). Killing
either one ends both.

## 4. Smoke-test results (Windows 11 26H2, RTX A2000 12 GB, driver 596.51)

`windows/smoke-harness.py --selfupdate`, 2026-12-06 11:26: **14 passed, 0 failed**.

| Check | Result |
|---|---|
| `harnessctl status` / `caps` | PASS: version, commit, GPU, disk, engines, models listed |
| Auth refusals | PASS: no token 401, wrong token 401, any `Origin` 403, `Host: localhost:8189` 403, good 200 |
| Fake job over HTTP | PASS: `fake/ok` done in 0.5 s, manifest `harness.manifest/1` |
| Timeout | PASS: `hang` with `timeout_s: 3` failed `timeout` after 3.4 s, tree killed |
| Cancel | PASS: `spawn_child` cancelled, both step processes gone |
| BELOW_NORMAL | PASS: adapter launcher, interpreter and grandchild are all `BelowNormal` |
| Job Object | PASS: `taskkill /F` on harnessd's interpreter; the whole step tree (3 processes, including the grandchild) was gone 0.5 s later (`tasklist` finds nothing) |
| Supervisor restart | PASS: new daemon up 22 s after the kill (backoff 20 s, since that daemon had lived under 60 s) |
| Restart -> interrupted + retry | PASS: job `interrupted` ("harnessd restarted at 11:26 during step 1 spawn_child"); `retry` ran attempt 2 |
| Sleep detection clocks | PASS: GetTickCount64 400125 s vs QueryUnbiasedInterruptTime 339416 s (the PC had slept 60709 s since boot in total); over a 2 s window both advanced 2.00 s, gap -0.002 s. The PC was never put to sleep |
| NVML via ctypes | PASS: `NVIDIA RTX A2000 12GB`, 12282 MB total, real free VRAM (11787 MB idle, 1611 MB while WP4's ComfyUI job ran), utilisation, baseline 494 MB |
| Yield-to-Devon reading | PASS: a 5 s sample during WP4's ComfyUI run gave `busy=True` "GPU 96% busy, 10670 MB used (+10176 MB over idle)". It named Lunar Client/SystemSettings/msedge; fixed afterwards to list compute users first (§6) |
| Exit 42 self-update | PASS: an empty commit in the checkout; the idle daemon exited 42 within one 60 s check, the supervisor logged it and restarted on the new commit (65 s in total); the probe commit was then reset |
| Stop/Start task | PASS: `Stop-ScheduledTask` left no harnessd or supervisor process; `Start-ScheduledTask` started a new one |

## 5. Geometry engine on Windows

Installed through the daemon's install-job hook (`harnessctl install engine geometry --wait`):
`engines/geometry/install.py` (new) runs `uv sync --frozen --compile-bytecode --python 3.12` into
`C:\harness\engines\geometry\venv` (no `meshopt` extra), then a timed import of trimesh, manifold3d, pymeshlab,
coacd, lib3mf and cadquery, then writes `installed.json`. The daemon then runs the `health` op.

| Run | Result |
|---|---|
| First install (no bytecode, cold) | uv sync 163 s (57 packages downloaded), then **health timed out at 120 s** (first imports of OCP/vtk without .pyc files) |
| Install with `--compile-bytecode` + warm import | 208 s wall, of which 194 s was **waiting for the GPU lock** (an install job holds it and another worker's GPU job ran). Sync 6.1 s (cache warm, 5466 files compiled), warm import 6.0 s, **health ok in 2 s** |
| Geometry pytest on Windows | **36 passed, 1 skipped** (meshopt) warm, 133 s. The cold first run had 1 failure (the cadquery test, slow cold start) that passed on re-run and in the warm full run. Linux: 36 passed, 1 skipped (40 passed, 1 skipped after the WP6 merge) |
| lib3mf | `lib3mf 2.5.0` loads; 3MF export works (zip with `3D/3dmodel.model`, `unit="millimeter"`) |
| Blender install (WP6 hook) | 177 s (download from the mirror + sha256 + unpack 148 s, health 23 s), Blender 5.2.1 LTS, health ok. Its stderr carries a harmless rigify add-on traceback (`script_path_user()` is None under `--factory-startup`) |
| pymeshlab vs Application Control | Smart App Control is **On** (enforce, `VerifiedAndReputablePolicyState=1`) and blocks unsigned PyMeshLab plugin DLLs by reputation, per file. Measured 2026-12-06 (Code Integrity log, events 3033/3077, last 30 days): **every block was in other engines' copies of pymeshlab 2023.12.post3**: `hunyuan3d21\venv` (`io_gltf`, `filter_create`, `filter_cubization`, `filter_quality` 21 times each 11:49-13:13, plus `filter_select` and `filter_measure` once at first evaluation) and `candidates\triposg\venv` (the same four, twice). Each stock `import pymeshlab` retries all of them, which is where Devon's popups came from. The **geometry venv's pymeshlab 2025.7.post1 had no block event**, and the one-shot probe loaded all 58 of its plugins (status `ok`). Reputation is per file and can change, so the geometry engine no longer depends on it (below). The policy was not changed |
| Geometry degrade path (branch `casa/25ef7481-geometry-engine-degrade`) | Checked in a scratch clone (`C:\harness\tmp\geomtest`) with the existing geometry venv, daemon untouched: `tests/fallback_smoke.py --probe` gave pymeshlab `ok` and 7/7 ops on PyMeshLab; `--record blocked` gave **7/7 ops through the fallbacks** (repair `trimesh+manifold3d` fixed, decimate `fast_simplification`, UV decimate/lods `fast_simplification_uv`, validate `trimesh+scipy` with the same 172 self-intersecting faces as PyMeshLab, collision proxy `fast_simplification`, health listing the degraded ops). `fast_simplification` 0.2.0's win_amd64 wheel loads under Smart App Control. No Code Integrity event during the probe or the runs. The venv predates the lock change, so fast_simplification came from a scratch `--target` dir; **after merge, re-install geometry** (`harnessctl install engine geometry`: lock changed -> `needs_install`), which also writes the probe record |

Daemon pipeline jobs (timings from each job's manifest; run = process time, total includes queueing):

| Job | Steps (run s) | Wall | Result |
|---|---|---|---|
| `hj_20261206_120703_fc21cb` ad hoc steps | cadquery 2.3, validate 6.4, preview_raster 14.2, export STL+3MF 0.5 | 25.5 s | done. validate reported a false 0.234 mm wall (WP2 voxel bug, fixed by WP6 before the runs below) |
| `hj_20261206_123008_3dddbd` workflow **print.from_cad** | cad 2.2, repair 0.7, validate 14.7, thickness_map 15.0, blender render_previews 27.0 (Eevee on the GPU, waited 4.8 s for the lock), export STL+3MF+STEP 0.5 | 67.5 s | done, **print.fdm_0.4 pass**, min wall 5.86 mm (correct: hole to edge) |
| `hj_20261206_123116_c2c1e2` workflow **game.asset** (input: the bracket mesh at scale 0.01, decimate to 2000 tris, 512 px, 16 samples) | transform 0.5, repair 0.6, retopo 0.9, uv_unwrap 1.1, bake 4.0 (OptiX on the A2000; **waited 56 s** for the GPU lock), lods 1.0, collision **326**, validate 3.9, export_gltf 0.9, render_previews 27.2 | 430 s | done, game.prop pass (one warning: "867 components": validate counts UV-split islands as components). GLB + LOD1-3 + hull/parts + base_color/normal/orm/ao/curvature + previews |

Outputs, manifests and previews on CT105: `/home/agent/harness-boot/results/<job id>/` (the whole job folder
minus `work/.tmp`: `manifest.json`, `job.json`, `log.txt`, `outputs/`, `previews/`, `steps/*/`).

## 6. Windows fixes made (and other bugs found on the way)

Windows fixes (all on branch `casa/4c9b8d7e-harness-homepc-bootstrap`):

1. **Supervisor adopted the wrong daemon** (`harness-supervisor.ps1` `Find-Harnessd`): it matched any
   `python -m harnessd` whose command line *contained* the root. After an exit 42 it adopted a pytest daemon
   (`--root C:\harness\tmp\pt-d\...`) and waited on it while nothing served 8189. It now matches exactly
   `--root "<Root>" --port <Port>`. The supervisor is a copy, so **re-run `install-harness.ps1` to deploy a
   supervisor change**.
2. **Installer died on Windows PowerShell 5.1 native stderr**: `uv` and `git` print progress on stderr, which PS 5.1
   turns into terminating errors under `$ErrorActionPreference='Stop'` when output is redirected (runner
   sessions, tasks). Natives now run through `Invoke-Native` (Continue, logged, judged by exit code).
3. **uv cache path**: the scripts used `<Root>\uv-cache`; the toolchain's 9 GB cache is `<Root>\cache\uv`. Unified
   on `cache\uv` (scripts, README, geometry install).
4. **Script steps written with CRLF**: `jobs.py` wrote `code` in text mode, so on Windows the file and
   `script_sha256` (which `reproduce` compares) differed from the submitted code. Now written with `newline=""`.
5. **Geometry first health timed out**: `install.py` byte-compiles and warms the imports (above).
6. **Tests that could not run on Windows**: `os.kill(pid, 0)` *terminates* a process on Windows (and raises
   WinError 87 for a dead one): new `pid_alive()` (OpenProcess + WaitForSingleObject). The real-process test used
   SIGKILL/SIGINT + `pgrep` (it leaked a daemon, which triggered fix 1): now `Popen.kill/terminate`. The symlink
   escape test skips where creating a symlink needs a privilege (WinError 1314).

Other bugs found and fixed on the way:

7. **Every geometry step crashed the daemon**: the geometry adapter wrote `metrics.seconds` as a number, and
   `_exec_step` called `.get` on it (`AttributeError`, reported as "harnessd internal error"). The daemon now treats
   a bare number as the run time (test `test_daemon_metrics.py`); WP6 fixed the adapter to write `{run: s}`.
8. **False thin walls** in geometry `validate` (0.234 mm on any CAD part with holes): found here; WP6 owns the fix
   (merged; the print.from_cad run above shows 5.86 mm).
9. **Install jobs failed whenever the GPU was busy** (an install holds the GPU lock and the Devon check refuses):
   `harnessctl install engine` now waits (`--wait-gpu`, default 3600 s).
10. **`gpu_busy_devon` named the wrong programs**: WDDM lists every window as a graphics client in pid order;
    compute users (C, C+G) now come first.
11. Added `engines/geometry/install.py` (it did not exist) and `windows/smoke-harness.py`.

Test counts: Linux (CT105) daemon suite **193 passed** on the final merged tree (it was 157 at the start; WP6's
end-to-end workflow tests make it take about 9 minutes instead of 30 s). Windows (homepc) daemon suite **170 passed,
12 skipped** on the WP6-merged tree (11 end-to-end workflow tests skip on homepc because they need a
`engines/geometry/.venv` beside the checkout and a Blender path; 1 symlink test). Before the merge it was 157 passed,
1 skipped, after 152/5 on the first try.

## 7. Open issues

- **PyMeshLab under Smart App Control**: geometry probes once at install (§6.1.1 of the design doc) and
  never loads a plugin the probe did not prove loadable; blocked ops run on fallbacks and capabilities mark
  them `degraded` ("PyMeshLab plugins blocked by Windows App Control on this PC"). The blocks Devon saw
  came from `hunyuan3d21` and `candidates/triposg`, whose stock `import pymeshlab` (2023.12.post3)
  retried the blocked plugins on every import. WP5 removed pymeshlab from both (commit 725880e, deployed
  81e92b5; reinstalled 14:57 and 15:00 on 2026-12-06). Checked read-only at 15:25: no `pymeshlab` in
  either venv, and the newest Code Integrity pymeshlab block is 13:13:59, before both reinstalls (190
  such events in 30 days, none after). Geometry's pymeshlab is **2025.7.post1**, a different build whose
  58 plugins all load under Smart App Control today. To re-probe geometry without a reinstall: a job step `geometry` / `health` with
  params `{"probe_backends": true}` (one round of possible notifications).

- **Move to `C:\casa-runner`** once the harness reaches main (re-run the installer without `-Repo`, §2), then
  delete `C:\harness\src` and `C:\harness\tmp\upd.ps1`. Until then, updates arrive only as bundles from CT105
  workers, and WP5 deploys there too.
- **CoACD collision took 326 s** for a 2000-triangle plate with five holes (cpu_threads 8). Look at the
  `coacd_threshold`/`max_convex_hulls` defaults or the thread cap before game.asset is used on real meshes.
- The game.asset `validate` counts UV-split islands as components ("867 components (max 8)" warning) (WP6).
- The geometry first-start cost is mostly Windows scanning new DLLs/py files; a re-install after a lock change
  pays the sync but not the downloads (cache).
- The Windows run of WP6's end-to-end tests skips; to run them there, point them at
  `C:\harness\engines\geometry\venv` and the installed Blender.
- Task result `0x800710E0` ("refused the request") appears in `LastTaskResult` while the supervisor runs: that is
  the 5-minute trigger meeting `IgnoreNew`, which is expected.
- Leftovers: `C:\harness\tmp\devvenv` (pytest venv; delete it when the Windows suite is no longer
  needed) and an empty `C:\harness\tmp\harnessctl` file from a broken `tar` path in one of my runs (safe to
  delete). uv's `python3.1x.exe` shims in `C:\Users\devsw\.local\bin` predate this work.
- Never verified here: `WM_POWERBROADCAST` (only the clocks were read; the PC was never put to sleep), and the
  run-at-logon trigger (a new logon was not made).
