"""Install hook for candidates/triposg: pinned clone of VAST-AI-Research/TripoSG into <install_dir>\\src,
``uv sync --frozen`` (Python 3.12, torch 2.6.0+cu126) into <install_dir>\\venv, weights from weights.json
(VAST-AI/TripoSG at a pinned revision + the BiRefNet ONNX for background removal), import smoke test."""
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, "..", "_lib"))
import geninstall  # noqa: E402

REPO = "https://github.com/VAST-AI-Research/TripoSG"
COMMIT = "fc5c40990181e2a756c4e0b1c2f4d6b5202faf8c"

SMOKE = r"""
import sys, types, torch
sys.path.insert(0, r'{src}')
sys.modules.setdefault('diso', types.ModuleType('diso')); sys.modules['diso'].DiffDMC = object
print('torch', torch.__version__, 'cuda', torch.version.cuda, 'available', torch.cuda.is_available())
from triposg.pipelines.pipeline_triposg import TripoSGPipeline
import rembg, skimage, fast_simplification
print('imports ok')
"""


def body(inst):
    inst.progress(0.02, "cloning TripoSG @ %s" % COMMIT[:10])
    src = inst.clone(REPO, COMMIT)
    inst.progress(0.08, "uv sync (torch 2.6.0+cu126, py3.12)")
    py = inst.uv_sync("3.12")
    inst.progress(0.30, "fetching weights")
    inst.fetch_weights(None, frac=(0.30, 0.95))
    out = inst.smoke(py, SMOKE.replace("{src}", src))
    inst.info["smoke"] = out.strip().splitlines()[-2:]
    inst.finish("1.0.0", {"commit": COMMIT})


if __name__ == "__main__":
    geninstall.main("candidates/triposg", body)
