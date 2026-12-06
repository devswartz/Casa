"""hunyuan3d21 engine adapter (docs/image-3d-harness.md §2.3, §2.4). Runs in the engine venv:

    <install_dir>\\venv\\Scripts\\python.exe -I adapter.py <request.json>

Ops: ``rembg`` (CPU, BiRefNet/U2Net cut-out), ``shape`` (image -> untextured GLB), ``texture``
(mesh + image -> PBR-textured GLB, staged so it fits 12 GB), ``health``, ``script``.
Upstream code is the pinned clone at <install_dir>\\src (hy3dshape, hy3dpaint); weights come from
<HARNESS_ROOT>\\models\\hunyuan3d21 (models.json ids hunyuan3d21.*).
"""
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, "..", "candidates", "_lib"))
sys.path.insert(0, HERE)
import genlib  # noqa: E402

COMMIT = "82920d643c0dc2f7bfd7255f45f62d386edfe60c"


def src_dir():
    d = os.environ.get("HY3D21_SRC") or os.path.join(genlib.install_dir(), "src")
    if not os.path.isdir(os.path.join(d, "hy3dshape")):
        raise genlib.OpError("engine_error", "Hunyuan3D-2.1 source missing at %s (reinstall the engine)" % d)
    return d


def op_rembg(req, params, ctx):
    from ops import prep
    return prep.rembg(req, params, ctx)


def op_shape(req, params, ctx):
    from ops import shape
    return shape.run(req, params, ctx, src_dir())


def op_texture(req, params, ctx):
    from ops import texture
    return texture.run(req, params, ctx, src_dir())


def op_health(req, params, ctx):
    from ops import health
    return health.run(req, params, ctx, src_dir())


def op_script(req, params, ctx):
    return genlib.script_op(req, ctx)


if __name__ == "__main__":
    genlib.run(HERE, {"rembg": op_rembg, "shape": op_shape, "texture": op_texture, "health": op_health,
                      "script": op_script},
               version_pkgs=("torch", "diffusers", "transformers", "custom_rasterizer", "mesh_inpaint_processor",
                             "rembg", "onnxruntime", "trimesh", "xatlas", "fast_simplification"),
               extra_versions={"engine_commit": COMMIT})
