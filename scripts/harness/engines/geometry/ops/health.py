"""op health: import the libraries and run a tiny round trip. PyMeshLab is NOT imported here (the daemon
runs health at every start; on homepc each import of a blocked plugin DLL pops an App Control notice):
its status comes from the install-time probe record. Params: probe_backends (bool) re-runs that probe once,
in a child process, and rewrites installed.json's `backends` record (the only other place plugins load)."""
import importlib
import json
import os
import sys

from . import _backends as B
from . import _io


def _write_backends(backends):
    p = B.installed_path()
    if not os.path.isfile(p):
        return None
    with open(p, encoding="utf-8") as f:
        info = json.load(f)
    info["backends"] = backends
    tmp = p + ".part"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(info, f, indent=1)
    os.replace(tmp, p)
    return p


def run(ctx):
    metrics = {}
    if ctx.param("probe_backends", False):
        from . import _pml_probe
        ctx.progress(0.1, "probing pymeshlab plugins (one child process)")
        backends = _pml_probe.run_probe(sys.executable, cwd=ctx.work, timeout=600)
        metrics["probe"] = {"written_to": _write_backends(backends), "pymeshlab": backends["pymeshlab"]}
        B._cache.clear()
    libs = {}
    for name in ("trimesh", "manifold3d", "coacd", "lib3mf", "cadquery", "embreex"):
        try:
            importlib.import_module(name)
            libs[name] = "ok"
        except Exception as e:
            libs[name] = "missing: %s" % e
    for name in ("fast_simplification", "meshoptimizer"):
        ok, why = B.module_status(name)
        libs[name] = "ok" if ok else "missing: %s" % why
    required = ("trimesh", "manifold3d", "coacd", "cadquery")
    bad = [k for k in required if libs[k] != "ok"]
    if bad:
        raise _io.OpError("engine_error", "required libraries failed to import: %s" % bad, libs)
    rec = B.record()
    libs["pymeshlab"] = rec.get("status")
    if rec.get("status") == "dev":
        try:
            B.pymeshlab()
            libs["pymeshlab"] = "ok (dev venv, not probed)"
        except ImportError as e:
            libs["pymeshlab"] = "missing: %s" % e
    for k in ("meshoptimizer", "lib3mf", "embreex", "fast_simplification"):
        if libs[k] != "ok":
            ctx.warnings.append("optional %s unavailable (%s): fallbacks in use" % (k, libs[k]))
    if rec.get("status") not in ("ok", "dev"):
        degraded = sorted(op for op, od in B.decl().get("ops", {}).items()
                          if not B.pml_check(od.get("filters") or [])[0] or (not od.get("filters")))
        ctx.warnings.append("pymeshlab %s: %s; degraded ops (fallbacks): %s" % (
            rec.get("status"), rec.get("reason"), ", ".join(degraded)))
        metrics["degraded_ops"] = degraded
    metrics["pymeshlab"] = {k: rec.get(k) for k in ("status", "reason", "missing_filters", "runtime_plugins")
                            if k in rec}
    metrics["pymeshlab"]["blocked_plugins"] = [b["plugin"] for b in rec.get("blocked_plugins") or []]
    import trimesh
    m = trimesh.creation.box()
    p = ctx.outpath("health.ply")
    _io.save_mesh(m, p, "mm")
    assert len(_io.load_mesh(p).mesh.faces) == 12
    metrics["libs"] = libs
    return [{"name": "health", "path": p, "kind": "mesh/ply"}], metrics
