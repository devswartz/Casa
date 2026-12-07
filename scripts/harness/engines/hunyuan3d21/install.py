"""Install hook for hunyuan3d21 (docs/image-3d-harness.md §11): run by harnessd as
``install.py <request.json>`` with the daemon's Python inside an install job (GPU lock held).

1. pinned clone of Tencent-Hunyuan/Hunyuan3D-2.1 into <install_dir>\\src
2. ``uv sync --frozen`` (Python 3.12, torch 2.6.0+cu126, prebuilt custom_rasterizer + mesh_inpaint_processor
   cp312 wheels pinned by URL and sha256 in uv.lock) into <install_dir>\\venv
3. weights from weights.json into <models_dir> (sha256-verified, then renamed)
4. import smoke test, then installed.json

params (all optional): ``parts`` subset of ["shape", "paint", "rembg"] (default all).
"""
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, "..", "candidates", "_lib"))
import geninstall  # noqa: E402

REPO = "https://github.com/Tencent-Hunyuan/Hunyuan3D-2.1"
COMMIT = "82920d643c0dc2f7bfd7255f45f62d386edfe60c"
VERSION = "2.1.0"
PARTS = {"shape": ["hunyuan3d21.dit", "hunyuan3d21.vae"],
         "paint": ["hunyuan3d21.paint", "hunyuan3d21.dinov2_giant", "hunyuan3d21.realesrgan_x4plus"],
         "rembg": ["rembg.birefnet_general", "rembg.u2net"]}

SMOKE = r"""
import sys, torch
sys.path[:0] = [r'{src}\hy3dshape', r'{src}\hy3dpaint', r'{lib}']
import genlib  # installs the pymeshlab stub
print('torch', torch.__version__, 'cuda', torch.version.cuda, 'available', torch.cuda.is_available())
import custom_rasterizer, custom_rasterizer_kernel, mesh_inpaint_processor, xatlas, rembg, spandrel
from hy3dshape.pipelines import Hunyuan3DDiTFlowMatchingPipeline
import types; sys.modules.setdefault('bpy', types.ModuleType('bpy')); sys.modules['DifferentiableRenderer.mesh_inpaint_processor'] = mesh_inpaint_processor
from DifferentiableRenderer.MeshRender import MeshRender
from utils.pipeline_utils import ViewProcessor
from hunyuanpaintpbr.unet.modules import Dino_v2
import pytorch_lightning, fast_simplification
import importlib.metadata as md; assert 'pymeshlab' not in {d.metadata['Name'].lower() for d in md.distributions()}, 'pymeshlab is installed in the venv (App Control blocks its plugins on homepc)'
print('imports ok')
"""


CONVERT = r"""
import sys
sys.path[:0] = [r'{here}', r'{here}\..\candidates\_lib']
from ops.shape import convert_ckpt
print('converted', convert_ckpt(r'{ckpt}'))
"""


def body(inst):
    parts = inst.params.get("parts") or list(PARTS)
    bad = [p for p in parts if p not in PARTS]
    if bad:
        raise geninstall.InstallError("bad_input", "unknown parts %s (known: %s)" % (bad, ", ".join(PARTS)))
    inst.progress(0.02, "cloning %s @ %s" % (REPO, COMMIT[:10]))
    src = inst.clone(REPO, COMMIT)
    inst.progress(0.08, "uv sync (torch 2.6.0+cu126, py3.12)")
    py = inst.uv_sync("3.12")
    inst.progress(0.30, "fetching weights for %s" % ", ".join(parts))
    ids = [i for p in parts for i in PARTS[p]]
    inst.fetch_weights(ids, frac=(0.30, 0.95))
    if "shape" in parts:
        ckpt = os.path.join(inst.models_dir, "hunyuan3d21", "hunyuan3d-dit-v2-1", "model.fp16.ckpt")
        st = ckpt[:-len(".ckpt")] + ".safetensors"
        if not os.path.isfile(st) or os.path.getmtime(st) < os.path.getmtime(ckpt):
            inst.progress(0.93, "converting the DiT checkpoint to safetensors (streamed loading)")
            inst.smoke(py, CONVERT.replace("{here}", HERE).replace("{ckpt}", ckpt), timeout=1800)
        inst.info["converted"] = {"file": st, "bytes": os.path.getsize(st)}
    inst.progress(0.96, "import smoke test")
    out = inst.smoke(py, SMOKE.replace("{src}", src).replace("{lib}", os.path.join(HERE, "..", "candidates", "_lib")))
    inst.info["smoke"] = out.strip().splitlines()[-3:]
    inst.finish(VERSION, {"parts": parts, "commit": COMMIT})


if __name__ == "__main__":
    geninstall.main("hunyuan3d21", body)
