"""candidates/hunyuan3d2mini adapter: Hunyuan3D-2mini (0.6B) and mini-turbo on the hunyuan3d21 venv + code.
Ops: ``shape`` (same contract as hunyuan3d21 shape), ``health``."""
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
H21 = os.path.join(HERE, "..", "..", "hunyuan3d21")
sys.path.insert(0, os.path.join(HERE, "..", "_lib"))
sys.path.insert(0, H21)
import genlib  # noqa: E402

VARIANTS = {"turbo": {"ckpt": "hunyuan3d2mini/hunyuan3d-dit-v2-mini-turbo/model.fp16.safetensors", "model_id": "hunyuan3d2mini.turbo",
                      "vae_ckpt": "hunyuan3d2mini/hunyuan3d-vae-v2-mini-turbo/model.fp16.safetensors", "steps": 5,
                      "label": "Hunyuan3D-2mini-turbo"},
            "base": {"ckpt": "hunyuan3d2mini/hunyuan3d-dit-v2-mini/model.fp16.safetensors", "model_id": "hunyuan3d2mini.base",
                     "steps": 30, "label": "Hunyuan3D-2mini"}}


def src_dir():
    d = os.path.join(genlib.install_dir(), "src")
    if not os.path.isdir(os.path.join(d, "hy3dshape")):
        raise genlib.OpError("engine_error", "hunyuan3d21 source missing at %s (install hunyuan3d21)" % d)
    return d


def op_shape(req, params, ctx):
    from ops import shape
    v = dict(VARIANTS[params["variant"]])
    if params.get("steps") is None:
        params["steps"] = v["steps"]
    return shape.run(req, params, ctx, src_dir(), weights=v)


def op_health(req, params, ctx):
    ctx.phase("run")

    def cuda():
        import torch
        if not torch.cuda.is_available():
            raise genlib.OpError("engine_error", "no CUDA device")
        return torch.__version__

    checks = [("torch_cuda", cuda), ("source", src_dir)]
    for k, v in VARIANTS.items():
        checks.append((v["model_id"], lambda v=v: genlib.model_path(v["ckpt"], req)))
    return genlib.health_report(ctx, checks)


if __name__ == "__main__":
    genlib.run(HERE, {"shape": op_shape, "health": op_health}, version_pkgs=("torch", "trimesh", "rembg"),
               extra_versions={"engine_commit": "82920d643c0dc2f7bfd7255f45f62d386edfe60c"})
