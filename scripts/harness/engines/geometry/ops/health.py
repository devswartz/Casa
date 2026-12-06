"""op health: import every library and run a tiny round trip."""
import importlib

import numpy as np

from . import _io


def run(ctx):
    libs = {}
    for name in ("trimesh", "manifold3d", "pymeshlab", "coacd", "lib3mf", "cadquery", "embreex", "meshoptimizer"):
        try:
            importlib.import_module(name)
            libs[name] = "ok"
        except Exception as e:
            libs[name] = "missing: %s" % e
    required = ("trimesh", "manifold3d", "pymeshlab", "coacd", "cadquery")
    bad = [k for k in required if libs[k] != "ok"]
    if bad:
        raise _io.OpError("engine_error", "required libraries failed to import: %s" % bad, libs)
    for k in ("meshoptimizer", "lib3mf", "embreex"):
        if libs[k] != "ok":
            ctx.warnings.append("optional %s unavailable (%s): fallbacks in use" % (k, libs[k]))
    import trimesh
    m = trimesh.creation.box()
    p = ctx.outpath("health.ply")
    _io.save_mesh(m, p, "mm")
    assert len(_io.load_mesh(p).mesh.faces) == 12
    return [{"name": "health", "path": p, "kind": "mesh/ply"}], {"libs": libs}
