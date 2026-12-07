"""One-shot probe of the optional native backends (see _backends.py). Two halves:

- ``run_probe(python, ...)`` (stdlib only: install.py calls it from the daemon's Python) starts this file
  in the engine venv as a child process and returns the ``backends`` record for installed.json.
- ``python -I _pml_probe.py`` (the child): loads PyMeshLab's core, then each plugin DLL exactly once
  (pymeshlab.load_plugin, never the stock ``import pymeshlab``), runs every filter the engine uses on a
  tiny mesh, tries fast_simplification and meshoptimizer, and prints one ``@@probe {json}`` line.

This is the ONLY place PyMeshLab plugins that might be blocked are touched, so Devon sees at most one round
of Windows App Control notifications, at install (or an explicit health probe_backends).

Test hook: ``HX_PYMESHLAB_DENY=io_gltf,filter_clean`` makes the child treat those plugins as blocked by
App Control without loading them ("*" = the core extension itself).
"""
import json
import os
import subprocess
import sys
import time

WIN = os.name == "nt"
APP_CONTROL = "PyMeshLab plugins blocked by Windows App Control on this PC"
_AC_MARKERS = ("application control", "app control", "4551", "0x800711c7", "blocked by group policy", "1260",
               "smart app control", "blocked")


def _is_app_control(msg):
    m = (msg or "").lower()
    return any(k in m for k in _AC_MARKERS)


def _now():
    return time.strftime("%Y-%m-%dT%H:%M:%S%z")


# --------------------------------------------------------------------------------------------- parent side
def run_probe(python, cwd=None, env=None, timeout=600):
    """-> backends dict {"pymeshlab": {...}, "fast_simplification": {...}, "meshoptimizer": {...}}.
    Never raises: a crashed or hung probe is recorded as pymeshlab blocked with the reason."""
    t0 = time.monotonic()
    try:
        r = subprocess.run([python, "-I", os.path.abspath(__file__)], cwd=cwd, env=env, stdin=subprocess.DEVNULL,
                           capture_output=True, text=True, timeout=timeout,
                           creationflags=0x08000000 if WIN else 0)
        out, err, rc = r.stdout, r.stderr, r.returncode
    except subprocess.TimeoutExpired as e:
        out, err, rc = (e.stdout or b"").decode("utf-8", "replace") if isinstance(e.stdout, bytes) else (e.stdout or ""), \
            "", "timeout after %ss" % timeout
    except OSError as e:
        out, err, rc = "", str(e), "could not start: %s" % e
    for line in reversed((out or "").splitlines()):
        if line.startswith("@@probe "):
            doc = json.loads(line[8:])
            doc["pymeshlab"]["probe_s"] = round(time.monotonic() - t0, 1)
            return doc
    reason = "PyMeshLab probe process failed (exit %s): %s" % (rc, (err or out or "")[-600:].strip())
    if _is_app_control(err):
        reason = "%s (%s)" % (APP_CONTROL, reason)
    return {"pymeshlab": {"status": "blocked", "reason": reason, "core": "probe failed", "loaded_plugins": [],
                          "blocked_plugins": [], "missing_filters": [], "runtime_plugins": [], "probed_at": _now(),
                          "probe_s": round(time.monotonic() - t0, 1)}}


# --------------------------------------------------------------------------------------------- child side
def _quiet_windows_errors():
    if WIN:  # no modal "cannot load" dialog boxes from a failed LoadLibrary
        try:
            import ctypes
            ctypes.windll.kernel32.SetErrorMode(0x0001 | 0x0002 | 0x8000)
        except Exception:
            pass


def _filter_tests(pml, work):
    """filter name -> callable(ms_factory) that runs it the way the ops do. Returns {name: "ok" | error}."""
    import numpy as np
    import trimesh

    def ms_of(mesh):
        ms = pml.MeshSet()
        ms.add_mesh(pml.Mesh(np.asarray(mesh.vertices, float), np.asarray(mesh.faces, np.int32)))
        return ms

    box = trimesh.creation.box(extents=[10, 10, 10])
    holed = trimesh.Trimesh(box.vertices, box.faces[1:], process=False)
    sphere = trimesh.creation.icosphere(2, 5.0)
    b2 = sphere.copy()
    b2.apply_translation([4.0, 0, 0])
    overlap = trimesh.util.concatenate([sphere, b2])
    diag = float(np.linalg.norm(box.extents))

    def t_quadric():
        ms = ms_of(sphere)
        ms.meshing_decimation_quadric_edge_collapse(targetfacenum=80, preserveboundary=True, preservenormal=True,
                                                    preservetopology=False, qualitythr=0.5)
        assert 0 < ms.current_mesh().face_number() < len(sphere.faces)

    def t_obj():
        ms = _tex_meshset(pml, work, sphere)
        assert ms.current_mesh().face_number() == len(sphere.faces)

    def t_tex():
        ms = _tex_meshset(pml, work, sphere)
        ms.meshing_decimation_quadric_edge_collapse_with_texture(
            targetfacenum=80, qualitythr=0.5, extratcoordw=1.0, preserveboundary=False, boundaryweight=1.0,
            optimalplacement=True, preservenormal=True, planarquadric=False)
        assert ms.current_mesh().face_number() < len(sphere.faces)

    def t_selfx():
        ms = ms_of(overlap)
        ms.compute_selection_by_self_intersections_per_face()
        assert ms.current_mesh().selected_face_number() > 0

    def simple(name, **kw):
        def f():
            ms = ms_of(holed)
            getattr(ms, name)(**kw)
        return f

    tests = {
        "meshing_remove_duplicate_faces": simple("meshing_remove_duplicate_faces"),
        "meshing_merge_close_vertices": lambda: ms_of(holed).meshing_merge_close_vertices(
            threshold=pml.PureValue(diag * 1e-7)),
        "meshing_remove_duplicate_vertices": simple("meshing_remove_duplicate_vertices"),
        "meshing_remove_null_faces": simple("meshing_remove_null_faces"),
        "meshing_repair_non_manifold_edges": simple("meshing_repair_non_manifold_edges", method="Remove Faces"),
        "meshing_repair_non_manifold_vertices": simple("meshing_repair_non_manifold_vertices", vertdispratio=0.0),
        "meshing_remove_unreferenced_vertices": simple("meshing_remove_unreferenced_vertices"),
        "meshing_close_holes": simple("meshing_close_holes", maxholesize=200, selfintersection=False),
        "meshing_decimation_quadric_edge_collapse": t_quadric,
        "load_new_mesh": t_obj,
        "meshing_decimation_quadric_edge_collapse_with_texture": t_tex,
        "compute_selection_by_self_intersections_per_face": t_selfx,
    }
    return tests


def _tex_meshset(pml, work, mesh):
    """An OBJ + MTL with per-wedge UVs, loaded the way decimate's pymeshlab_tex path loads it."""
    import numpy as np
    d = os.path.join(work, "probe_obj")
    os.makedirs(d, exist_ok=True)
    with open(os.path.join(d, "in.mtl"), "w") as f:
        f.write("newmtl m0\nmap_Kd tex.png\n")
    from PIL import Image
    Image.new("RGB", (1, 1), (128, 128, 128)).save(os.path.join(d, "tex.png"))
    V = np.asarray(mesh.vertices, float)
    F = np.asarray(mesh.faces, np.int64) + 1
    W = (V[np.asarray(mesh.faces).reshape(-1), :2] / 20.0 + 0.5)
    T = np.arange(1, len(W) + 1).reshape(-1, 3)
    p = os.path.join(d, "in.obj")
    with open(p, "w") as f:
        f.write("mtllib in.mtl\n")
        np.savetxt(f, V, fmt="v %.9g %.9g %.9g")
        np.savetxt(f, W, fmt="vt %.9g %.9g")
        f.write("usemtl m0\n")
        np.savetxt(f, np.c_[F[:, 0], T[:, 0], F[:, 1], T[:, 1], F[:, 2], T[:, 2]], fmt="f %d/%d %d/%d %d/%d")
    ms = pml.MeshSet()
    ms.load_new_mesh(p)
    return ms


def _plugin_name(fn):
    base = os.path.splitext(fn)[0]
    return base[3:] if base.startswith("lib") and not WIN else base


def probe_pymeshlab(work):
    here = os.path.dirname(os.path.abspath(__file__))
    sys.path.insert(0, os.path.dirname(here))
    from ops import _backends as B
    deny = {x.strip() for x in os.environ.get("HX_PYMESHLAB_DENY", "").split(",") if x.strip()}
    sim = " (simulated by HX_PYMESHLAB_DENY)" if deny else ""
    needed = B.needed_filters()
    rec = {"status": None, "reason": None, "core": None, "plugins_total": 0, "loaded_plugins": [],
           "blocked_plugins": [], "filters_available": 0, "missing_filters": [], "filter_errors": {},
           "runtime_plugins": [], "probed_at": _now(), "platform": sys.platform}
    import importlib.util
    spec = importlib.util.find_spec("pymeshlab")
    if spec is None:
        rec.update(status="blocked", core="not installed", reason="pymeshlab is not installed in this venv",
                   missing_filters=needed)
        return rec
    pdir = list(spec.submodule_search_locations)[0]
    plug_dir = os.path.join(pdir, "lib", "plugins")
    files = sorted(f for f in os.listdir(plug_dir) if f.lower().endswith((".dll", ".so", ".dylib"))) \
        if os.path.isdir(plug_dir) else []
    rec["plugins_total"] = len(files)
    try:
        if "*" in deny:
            raise OSError("An Application Control policy has blocked this file: pmeshlab" + sim)
        pml, _ = B.load_selective([])
        rec["core"] = "ok"
    except BaseException as e:
        msg = "%s: %s" % (type(e).__name__, e)
        rec.update(status="blocked", core=msg, missing_filters=needed,
                   reason=("PyMeshLab core blocked by Windows App Control on this PC (%s)" % msg) if _is_app_control(msg)
                   else "PyMeshLab core does not load: %s" % msg)
        return rec
    core = pml.pmeshlab
    filter_plugin = {}
    before = set(core.filter_list())
    for fn in files:
        name = _plugin_name(fn)
        try:
            if name in deny:
                raise RuntimeError("An Application Control policy has blocked this file: %s%s" % (fn, sim))
            core.load_plugin(os.path.join(plug_dir, fn))
        except Exception as e:
            rec["blocked_plugins"].append({"plugin": name, "file": fn, "error": str(e)[-400:],
                                           "app_control": _is_app_control(str(e))})
            continue
        rec["loaded_plugins"].append(name)
        now = set(core.filter_list())
        for f in now - before:
            filter_plugin[f] = name
        before = now
    for fname in core.filter_list():
        setattr(core.MeshSet, fname, B._bind(fname))
    rec["filters_available"] = len(before)
    work_ok = []
    for fname, test in _filter_tests(pml, work).items():
        if fname != "load_new_mesh" and fname not in before:
            rec["filter_errors"][fname] = "filter not available (its plugin did not load)"
            continue
        try:
            test()
            work_ok.append(fname)
        except Exception as e:
            rec["filter_errors"][fname] = ("%s: %s" % (type(e).__name__, e))[-300:]
    rec["missing_filters"] = sorted(f for f in needed if f not in work_ok)
    plugins = {filter_plugin[f] for f in work_ok if f in filter_plugin}
    if "load_new_mesh" in work_ok and "io_base" in rec["loaded_plugins"]:
        plugins.add("io_base")
    rec["runtime_plugins"] = sorted(plugins)
    rec["filter_plugins"] = {f: filter_plugin.get(f) for f in needed if f in filter_plugin}
    blocked = rec["blocked_plugins"]
    names = ", ".join(b["plugin"] for b in blocked)
    if not work_ok:
        rec["status"] = "blocked"
    elif blocked or rec["missing_filters"]:
        rec["status"] = "partial"
    else:
        rec["status"] = "ok"
    if blocked and all(b["app_control"] for b in blocked):
        rec["reason"] = "%s (%s)%s" % (APP_CONTROL, names, sim)
    elif blocked:
        rec["reason"] = "PyMeshLab plugins failed to load (%s)%s" % (names, sim)
    if rec["missing_filters"] and not blocked:
        rec["reason"] = "PyMeshLab filters fail here: %s" % ", ".join(rec["missing_filters"])
    return rec


def probe_module(name):
    t0 = time.monotonic()
    try:
        m = __import__(name)
        return {"status": "ok", "reason": None, "version": getattr(m, "__version__", None),
                "import_s": round(time.monotonic() - t0, 2)}
    except BaseException as e:
        msg = "%s: %s" % (type(e).__name__, e)
        st = "blocked" if _is_app_control(msg) else "missing"
        return {"status": st, "reason": ("%s blocked by Windows App Control on this PC (%s)" % (name, msg))
                if st == "blocked" else "%s not importable: %s" % (name, msg)}


def main():
    _quiet_windows_errors()
    import tempfile
    with tempfile.TemporaryDirectory(prefix="pmlprobe-") as work:
        try:
            pml = probe_pymeshlab(work)
        except BaseException as e:
            pml = {"status": "blocked", "reason": "PyMeshLab probe raised %s: %s" % (type(e).__name__, e),
                   "loaded_plugins": [], "blocked_plugins": [], "missing_filters": [], "runtime_plugins": [],
                   "probed_at": _now()}
    doc = {"pymeshlab": pml, "fast_simplification": probe_module("fast_simplification"),
           "meshoptimizer": probe_module("meshoptimizer")}
    sys.stdout.write("@@probe " + json.dumps(doc) + "\n")
    sys.stdout.flush()


if __name__ == "__main__":
    main()
