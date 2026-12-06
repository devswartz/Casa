"""geometry engine adapter (docs/image-3d-harness.md §2.3). Usage: python -I adapter.py <request.json>

Every op is a module in ops/ exposing run(ctx) -> (outputs, metrics). Errors: OpError -> hx.fail(code)."""
import importlib
import os
import sys
import time
import traceback

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, "..", "_common"))
sys.path.insert(0, HERE)  # -I drops the script dir from sys.path

import hx  # noqa: E402

# op name -> (module, function)
OPS = {
    "validate": ("validate", "run"), "repair": ("repair", "run"), "boolean": ("boolean", "run"),
    "transform": ("transform", "run"), "scale_to": ("transform", "run_scale_to"),
    "decimate": ("decimate", "run"), "lods": ("decimate", "run_lods"), "collision": ("collision", "run"),
    "cadquery": ("cadquery_op", "run"), "heightmap_to_solid": ("heightmap_to_solid", "run"),
    "normal_from_height": ("normal_from_height", "run"), "export": ("export", "run"),
    "preview_raster": ("preview_raster", "run"), "thickness_map": ("thickness_map", "run"),
    "script": ("script", "run"), "health": ("health", "run"),
}
PKGS = ["numpy", "scipy", "trimesh", "rtree", "embreex", "manifold3d", "pymeshlab", "meshoptimizer", "coacd",
        "lib3mf", "cadquery", "cadquery-ocp", "pillow"]


def main():
    t0 = time.time()
    req = hx.read_request()
    op = req["op"]
    if op not in OPS:
        hx.fail("bad_input", "geometry has no op %r (ops: %s)" % (op, ", ".join(sorted(OPS))))
    from ops._io import Ctx, OpError
    ctx = Ctx(req, hx.progress)
    for var in ("OMP_NUM_THREADS", "MKL_NUM_THREADS"):
        os.environ.setdefault(var, "8")
    mod, fn = OPS[op]
    try:
        outputs, metrics = getattr(importlib.import_module("ops." + mod), fn)(ctx)
    except OpError as e:
        hx.fail(e.code, e.msg, e.detail)
    except MemoryError:
        hx.fail("engine_error", "out of memory in op %s" % op)
    except OSError as e:
        if getattr(e, "errno", None) == 28:
            hx.fail("disk_full", str(e))
        hx.fail("engine_error", "%s: %s" % (type(e).__name__, e), traceback.format_exc()[-4000:])
    except Exception as e:
        hx.fail("engine_error", "%s: %s" % (type(e).__name__, e), traceback.format_exc()[-4000:])
    missing = [o["path"] for o in outputs if not os.path.isfile(o["path"])]
    if missing:
        hx.fail("outputs_missing", "op %s did not write: %s" % (op, missing))
    metrics = dict(metrics or {})
    metrics["seconds"] = {"run": round(time.time() - t0, 3)}   # §2.3 shape: {load?, run}
    hx.write_response(outputs=outputs, metrics=metrics, versions=hx.versions(PKGS), warnings=ctx.warnings)


if __name__ == "__main__":
    main()
