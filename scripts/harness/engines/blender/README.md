# blender engine (WP3)

Headless Blender **5.2.1 LTS** adapter for the image & 3D harness (`docs/image-3d-harness.md` §2.3, §6.2).
`adapter.py` runs *inside* Blender, reads `request.json`, dispatches to `ops/<op>.py:run(req, params)` and always
writes `response.json` through `engines/_common/hx.py`. Params are validated against `ops/<op>.schema.json`
(unknown or mistyped params are `bad_input`). Everything fails visibly: `ok:false` + an adapter error code, exit 1.

## Ops

| op | gpu | inputs | outputs |
|---|---|---|---|
| `render_previews` | yes | `mesh` | `front back left right top iso` (768², ortho; iso perspective), `contact` (12×256 → 1024×768), `cameras` (+ `<view>.camera.json`), variants `thickness_<view>`, `uv_checker_<view>`, optional `turntable` mp4. Files are written to `dirs.previews` and listed as outputs. |
| `uv_unwrap` | no | `mesh` | `mesh` (GLB), report in `metrics.uv` (islands, area stretch median/p95/max, utilisation) |
| `bake` | yes (Cycles) | `high` (list ok), `low` | `normal ao curvature base_color orm` (PNG), `mesh` = low poly GLB with PBR material (ORM wired incl. glTF occlusion) |
| `retopo` | no | `mesh` | `mesh`; QuadriFlow, Instant Meshes if installed, or `method:"decimate"` (collapse, keeps UVs); `target_tris` = triangle budget (quads aim for half); shrinkwrap; `metrics.retopo` (faces before/after, quad %, surface error) |
| `remesh_voxel`, `sculpt_ops` | no | `mesh` | `mesh` |
| `assemble` | no | `parts` (files; spec refers to `{"input":"parts","index":i}`) | `mesh` GLB, `blend` |
| `rig` | no | `mesh` (+`template`) | `mesh` (skinned GLB), `blend`; Rigify humanoid or template armature, automatic weights, coverage reported |
| `export_gltf` | no | `mesh` (+ optional `base_color normal orm emissive`, `lod1..lod3`, `collision_hull`, `collision_parts`) | `mesh` GLB, Draco **off** unless `draco:true`; re-imported to verify. With LOD/collision inputs: one GLB, root Empty `<name>` → `<name>_LOD0..3` (shared material) + `UCX_<name>_hull` / `UCX_<name>_NN` (no material), node extras `hx_role`/`hx_lod`/`hx_collision`, root extras list them |
| `script` | yes | any | declared outputs (or whatever lands in `dirs.out`); scene starts empty; `hx.inputs/args/out_dir/seed` |
| `health` | no | – | `health.json` |

Mesh inputs: glb/gltf/obj/stl/ply/fbx/blend. **No unit conversion**: numbers pass through; the glTF writer is
metres and Y-up (`y_up:false` to keep Z-up).

## Install (`install.py`, run by harnessd's install job)

Downloads engine.json's pinned zip (download.blender.org, then the official mirrors; the sha256 decides), verifies
it before use, unpacks it with `C:\Windows\System32\tar.exe` into `C:\harness\engines\blender`, checks
`blender --version`, deletes the zip and writes `installed.json` (`blender`, `lock_sha256` = archive sha256). The
daemon then runs `health`. Params for dev/offline: `archive` (local file), `url` + `sha256`, `mirrors`.

## Renderers (render_previews)

`renderer:auto` ladder: **Eevee → Cycles → Workbench** (`quality:"final"` starts at Cycles). Eevee is probed in a
child Blender (it can abort the process); `HX_BLENDER_EEVEE=0/1` forces the answer. Cycles walks **OptiX → CUDA →
CPU** and moves down on a device error (the T1000 lists OptiX but has no RT cores and fails at the first render).
A blank first frame also triggers the next renderer. The renderer used, its device, samples and every fallback
reason are in `metrics.renderer` and `warnings`. A CPU op (`device:"cpu"` or empty `CUDA_VISIBLE_DEVICES`) skips
Eevee and GPU Cycles.

## Instant Meshes (optional)

Looked up as `$HX_INSTANT_MESHES`, `params.instant_meshes_path`, `<blender dir>\..\tools\Instant Meshes*.exe`
(homepc: `C:\harness\engines\blender\tools`), then `engines/blender/tools`. `method:auto` uses it when found, else
QuadriFlow; `method:instant_meshes` without the binary is `model_missing`. Only the plumbing is tested (stub binary).

## Dev / tests

```
# CT105: Linux 5.2.1 tarball, sha256 a31f524f...5fd10e9 (published), unpacked outside the repo
/home/agent/harness-dev/blender/blender          # or export HX_BLENDER=/path/to/blender
timeout 900 python -m pytest -q scripts/harness/engines/blender/tests   # needs jsonschema, pytest
```
download.blender.org is Cloudflare-blocked from CT105 with curl; mirror.clarkson.edu / ftp.nluug.nl serve the same
files (checked against the published `blender-5.2.1.sha256`).

## Windows notes

- engine.json pins the Windows zip (`blender-5.2.1-windows-x64.zip`, sha256 `0e631dad…da2c`); unpack with `tar.exe`.
- All paths come from the request as native Windows paths; the adapter uses `os.path` throughout and forces UTF-8 on
  stdout/stderr (Blender's console is cp1252).
- The Eevee probe re-launches `bpy.app.binary_path`; child processes stay in the daemon's Job Object.
- Not run on Windows yet: only Linux was exercised.

## Render times (CT105: T1000 8 GB, i9-13900T; 20k-tri sphere, 768², 6 views + 12×256 turntable)

| renderer | 6 views | turntable | whole op |
|---|---|---|---|
| Eevee (here: software GL, no /dev/dri) | 26 s | 31 s | 84 s |
| Cycles CUDA, 24 spp + denoise | 26 s (first view includes ~20 s kernel compile) | 10 s | 42 s |
| Cycles CPU, 24 spp + denoise | 36 s | 7 s | 49 s |
| Cycles CUDA, 64 spp (final) | 30 s | 10 s | 45 s |
| Workbench | 1.2 s | 0.9 s | 3.5 s |

OptiX errors on the T1000 (no RT cores) and falls back to CUDA. Eevee on homepc has a real GPU: expect far less.
