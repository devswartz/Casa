"""Install hook for candidates/hunyuan3d2mini. No venv of its own: it runs on the hunyuan3d21 install
(its venv and its pinned Hunyuan3D-2.1 clone, whose hy3dshape package carries the 2.0-family classes), so
this only checks that install, downloads the 2mini weights (pinned HF revision, sha256-verified) and writes
installed.json pointing at hunyuan3d21's interpreter and lock."""
import json
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, "..", "_lib"))
import geninstall  # noqa: E402


def body(inst):
    base = os.path.join(inst.root, "engines", "hunyuan3d21", "installed.json")
    if not os.path.isfile(base):
        raise geninstall.InstallError("engine_error", "install hunyuan3d21 first (harnessctl install engine hunyuan3d21): "
                                      "this candidate runs in its venv")
    with open(base, "r", encoding="utf-8") as f:
        h = json.load(f)
    inst.progress(0.05, "fetching Hunyuan3D-2mini weights")
    inst.fetch_weights(None, frac=(0.05, 0.95))
    lock = os.path.normpath(os.path.join(inst.engine_dir, "..", "..", "hunyuan3d21", "uv.lock"))
    inst.info.update(python=h["python"], lock_sha256=geninstall.sha256_file(lock), src=h.get("src"),
                     wheels=h.get("wheels", []), runs_on="hunyuan3d21")
    inst.finish("2.0.0")


if __name__ == "__main__":
    geninstall.main("candidates/hunyuan3d2mini", body)
