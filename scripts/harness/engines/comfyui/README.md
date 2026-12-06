# comfyui engine (WP4)

Adapter, node pins, extra-model-paths, install hook and test tools for the existing ComfyUI on homepc
(`C:\ComfyUI\ComfyUI_windows_portable`, ComfyUI 0.47.0, embedded Python 3.13, torch 2.14.1+cu130,
`127.0.0.1:8188`, supervised by task `casa-comfyui`). ComfyUI is shared with casa's `generate_image` /
`comfy_run`; the harness GPU lock (design §3.3) serialises them. Design: `docs/image-3d-harness.md` §2.3, §2.4, §8.

| File | What |
|---|---|
| `engine.json` | `harness.engine/1`; runtime `daemon-venv` (stdlib adapter, run with the daemon's Python) |
| `adapter.py` | ops `graph`, `template`, `health` (below) |
| `install.py` | install job: records the existing install, writes `extra_model_paths.yaml`, copies `hx_nodes`, checks pins and models |
| `custom_nodes.json` | custom nodes pinned by commit, licences, pip additions, classes the health op checks |
| `extra_model_paths.yaml.tmpl` | search paths under `C:\harness\models\comfy` |
| `nodes/hx_nodes/` | the harness's own small ComfyUI nodes (16-bit PNG, text output, depth/height/normal/PBR maths) |
| `tools/run_workflow.py` | run a workflow's comfyui steps without the daemon (used for the WP4 tests) |
| `tests/` | fake-ComfyUI HTTP server + adapter tests (`python -m pytest scripts/harness/engines/comfyui/tests`) |

## Adapter contract

`python -I adapter.py <request.json>`; `HX_COMFY_URL` overrides the ComfyUI URL (tests).

* `graph`: `params.graph` is an API-format graph object (or `inputs.graph` is a `graph.json` path).
* `template`: `params.template` is a workflow id; the graph is `workflows/<id>/graph.json`, or
  `graph.<variant>.json` with `params.graph_name` (workflows pick a variant with `"graph.{{method}}.json"`).
* `health`: ComfyUI answers and every class listed in `custom_nodes.json` exists (object_info).
* Both graph ops substitute `{{name}}` / `{{name|default}}` / `{{seed}}` / `{{input.<step input>}}` (see the adapter
  docstring). Step inputs are uploaded to ComfyUI's `input/hx/` first. Unbound names fail `bad_input` naming them.
* Outputs are the nodes titled `out:<name>` (`SaveImage`, `HXSaveImage16`, `HXSaveText`, `PreviewImage`). Text becomes
  `<name>.json` or `<name>.txt`. The submitted graph is stored next to the step as `graph.json`.
* Progress comes from ComfyUI's websocket (`@@hx` lines); without it the adapter polls `/history`.
  Metrics: `device_peak_mb` / `device_baseline_mb` (nvidia-smi, 1 s), `seconds`, `seed`, `prompt_id`.
* `/free` runs at the end unless `params.free` is `false` (the daemon may keep models warm between comfyui steps).
* Errors: `/prompt` validation: `model_missing` (a loader's file is not in the list) or `bad_input` (with ComfyUI's
  `node_errors` in `detail`); execution: `cuda_oom`, `disk_full`, `engine_error` (node id, type, traceback tail);
  unreachable: `comfyui_down`; nothing collectable: `outputs_missing`. SIGTERM interrupts the ComfyUI job.

## Install state on homepc (done by hand 2026-12-06; `install.py` re-checks it)

Custom nodes: see `custom_nodes.json` (commits, licences, pip). pip additions went into ComfyUI's embedded Python
under a constraints file pinning torch/torchvision/torchaudio/numpy/transformers/huggingface_hub/safetensors/pillow/scipy:

    python_embeded\python.exe -m pip install -c C:\harness\tmp\constraints.txt -r requirements.txt

(`--dry-run` first; if pip wants to change a pinned package, stop). `mediapipe` is deliberately not installed.

Models live in `C:\harness\models\comfy\...` (catalogue: `scripts/harness/models.json`). `extra_model_paths.yaml`
covers checkpoints, diffusion_models/unet, text_encoders/clip, vae, controlnet, upscale_models, clip_vision, loras.
Three node packs ignore it and use fixed folders, so `ComfyUI\models\sam2`, `\LLM`, `\diffusers` are **junctions**
(`mklink /J`, no admin) to `C:\harness\models\comfy\{sam2,LLM,diffusers}`. Depth Anything V2 weights go to
`C:\harness\models\comfy\controlnet_aux\<hf repo>\` (controlnet_aux `config.yaml`); DSINE's `dsine.pt` is read from the
node's own `ckpts\hr16\Diffusion-Edge\` (a copy is kept in both places).

A change to `nodes/hx_nodes/` or `extra_model_paths.yaml` needs a ComfyUI restart (`Stop-ScheduledTask casa-comfyui;
Start-ScheduledTask casa-comfyui`, only when `GET /queue` is empty).

## Testing without the daemon (on homepc)

    python tools/run_workflow.py image.generate.flux2klein --out C:\harness\wp4\out\gen --param prompt="a red teapot" --seed 1
    python tools/run_workflow.py image.depth --out ... --input image=C:\path\photo.png --param method=da2

Any Python 3 works (stdlib only). It writes `summary.json` (seconds, peak VRAM per step) and each step folder like the daemon.
