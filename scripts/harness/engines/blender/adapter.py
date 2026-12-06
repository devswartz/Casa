"""Blender engine adapter (docs/image-3d-harness.md section 2.3). Runs INSIDE Blender:

    blender -b --factory-startup --python-exit-code 1 --python adapter.py -- <request.json>

Reads the step request, dispatches ``op`` to ``ops/<op>.py:run(req, params)`` and always writes
``response.json`` via hx (ok:true with outputs, or ok:false with an adapter error code).
"""
import os
import sys
import time
import traceback

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, "..", "_common"))
sys.path.insert(0, HERE)
for _s in (sys.stdout, sys.stderr):  # Windows consoles default to cp1252
    try:
        _s.reconfigure(encoding="utf-8", errors="replace")
    except Exception:
        pass

import hx  # noqa: E402

OPS = ("render_previews", "uv_unwrap", "bake", "retopo", "remesh_voxel", "sculpt_ops", "assemble", "rig",
       "export_gltf", "script", "health")


def main():
    t0 = time.time()
    try:
        req = hx.read_request()
    except SystemExit:
        raise
    except Exception as e:
        # no readable request, so no response path: let the daemon see engine_crashed
        sys.stderr.write("adapter: bad request: %s\n" % e)
        sys.exit(2)

    import bpy
    from ops import _lib
    op = req.get("op")
    versions = {"blender": bpy.app.version_string, "blender_hash": bpy.app.build_hash.decode()}
    try:
        if op not in OPS:
            raise _lib.OpError("bad_input", "unknown blender op %r (ops: %s)" % (op, ", ".join(OPS)))
        import importlib
        mod = importlib.import_module("ops." + op)
        if hasattr(mod, "run_raw"):  # script/health take unvalidated params
            params = req.get("params") or {}
        else:
            params = _lib.load_params(op, req.get("params"))
        if req.get("seed") is not None:
            import random
            random.seed(req["seed"])
        res = mod.run(req, params) or {}
        hx.write_response(outputs=res.get("outputs", []),
                          metrics=dict(res.get("metrics", {}), seconds={"total": round(time.time() - t0, 3)}),
                          versions=dict(versions, **res.get("versions", {})),
                          warnings=res.get("warnings", []))
    except _lib.OpError as e:
        _fail(e.code, e.message, e.detail, versions)
    except MemoryError:
        _fail("engine_error", "out of memory", None, versions)
    except Exception as e:
        tb = traceback.format_exc()
        sys.stderr.write(tb)
        code = "cuda_oom" if "out of memory" in str(e).lower() and "cuda" in str(e).lower() else "engine_error"
        _fail(code, "%s: %s" % (type(e).__name__, e), tb.splitlines()[-12:], versions)


def _fail(code, msg, detail, versions):
    sys.stderr.write("adapter: %s: %s\n" % (code, msg))
    hx.write_response(ok=False, versions=versions,
                      error={"code": code, "message": msg or code, **({"detail": detail} if detail else {})})
    sys.exit(1)


main()
