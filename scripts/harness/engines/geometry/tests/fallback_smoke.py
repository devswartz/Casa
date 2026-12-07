"""Manual check of the PyMeshLab probe and the fallbacks on a real PC (homepc), without the daemon.

    <venv python> fallback_smoke.py <scratch dir> [--probe] [--record blocked|probe] [--extra-path DIR]

--probe          run the one-shot probe (ops/_pml_probe.py; loads each PyMeshLab plugin once -> on a PC with
                 App Control that is one round of block notifications) and save <scratch>/probe.json.
--record         which backends record the op runs see (written to <scratch>/installed.json, passed with
                 HX_GEOMETRY_INSTALLED): "probe" = the saved probe result (default), "blocked" = PyMeshLab
                 fully unavailable.
--extra-path     prepended to sys.path of each adapter child (e.g. a `uv pip install --target` dir holding
                 fast_simplification when the venv predates it); the venv itself is never modified.

Each op runs through adapter.py in its own process like the daemon runs it; prints one JSON line per op
(ok, metrics.backend, warnings) and a summary. Writes only under <scratch>.
"""
import argparse
import json
import os
import subprocess
import sys

GEO = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, GEO)
sys.path.insert(0, os.path.join(GEO, "ops"))


def meshes(d):
    import numpy as np
    import trimesh
    from PIL import Image
    from ops import _io
    out = {}
    box = trimesh.creation.box(extents=[10, 10, 10])
    out["open_box"] = trimesh.Trimesh(box.vertices, box.faces[1:], process=False)
    out["sphere"] = trimesh.creation.icosphere(4, 10.0)
    a = trimesh.creation.icosphere(3, 5.0)
    b = a.copy()
    b.apply_translation([3.5, 0, 0])
    out["overlap"] = trimesh.util.concatenate([a, b])
    paths = {}
    for k, m in out.items():
        p = os.path.join(d, k + ".ply")
        _io.save_mesh(m, p, "mm")
        paths[k] = p
    g = trimesh.creation.uv_sphere(radius=5.0, count=[48, 48])
    uv = np.c_[(np.arctan2(g.vertices[:, 1], g.vertices[:, 0]) / (2 * np.pi)) % 1, g.vertices[:, 2] / 10 + 0.5]
    img = Image.fromarray((np.indices((32, 32)).sum(0) % 2 * 255).astype(np.uint8)).convert("RGB")
    g.visual = trimesh.visual.TextureVisuals(uv=uv, image=img)
    p = os.path.join(d, "textured.glb")
    _io.save_mesh(g, p, "mm")
    paths["textured"] = p
    return paths


def run_op(d, name, op, inputs, params, extra, env):
    sd = os.path.join(d, "steps", name)
    for x in ("outputs", "previews", "work"):
        os.makedirs(os.path.join(sd, x), exist_ok=True)
    req = {"schema": "harness.step-request/1", "job_id": "hj_20261206_000000_smoke0", "step": 1, "name": name,
           "engine": "geometry", "op": op, "params": params, "seed": 1, "inputs": inputs, "models": {},
           "dirs": {"work": os.path.join(sd, "work"), "out": os.path.join(sd, "outputs"),
                    "previews": os.path.join(sd, "previews")}, "device": "cpu", "timeout_s": 600}
    rp = os.path.join(sd, "request.json")
    with open(rp, "w") as f:
        json.dump(req, f)
    adapter = os.path.join(GEO, "adapter.py")
    boot = ("import sys, runpy; sys.path[:0] = %r; sys.argv = [%r, %r]; runpy.run_path(%r, run_name='__main__')"
            % (extra, adapter, rp, adapter))
    r = subprocess.run([sys.executable, "-I", "-c", boot], cwd=req["dirs"]["work"], env=env,
                       capture_output=True, text=True, timeout=900)
    try:
        with open(os.path.join(sd, "response.json")) as f:
            resp = json.load(f)
    except OSError:
        return {"op": name, "ok": False, "error": "no response (exit %s): %s" % (r.returncode, r.stderr[-800:])}
    m = resp.get("metrics") or {}
    back = m.get("backend")
    if op == "validate":
        with open(next(o["path"] for o in resp["outputs"] if o["name"] == "report")) as f:
            back = dict(back or {}, count=json.load(f)["self_intersections"]["count"])
    if op == "health":
        back = {"pymeshlab": m.get("pymeshlab"), "degraded_ops": m.get("degraded_ops"), "libs": m.get("libs")}
    return {"op": name, "ok": resp["ok"], "backend": back, "error": resp.get("error"), "warnings": resp["warnings"],
            "extra": {k: m[k] for k in ("tris_after", "fixed") if k in m}}


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("scratch")
    ap.add_argument("--probe", action="store_true")
    ap.add_argument("--record", default="probe", choices=("probe", "blocked"))
    ap.add_argument("--extra-path", action="append", default=[])
    a = ap.parse_args()
    d = os.path.abspath(a.scratch)
    os.makedirs(d, exist_ok=True)
    env = dict(os.environ)
    if a.extra_path:   # the probe child sees fast_simplification too
        env["PYTHONPATH"] = os.pathsep.join(a.extra_path)
    pp = os.path.join(d, "probe.json")
    if a.probe:
        import _pml_probe
        probe_env = dict(env)
        rec = _pml_probe.run_probe(sys.executable, cwd=d, env=probe_env, timeout=600)
        if a.extra_path and rec.get("fast_simplification", {}).get("status") != "ok":
            # -I ignores PYTHONPATH: re-check fast_simplification the way the ops will load it
            r = subprocess.run([sys.executable, "-I", "-c", "import sys; sys.path[:0] = %r; import fast_simplification as f;"
                                " print(getattr(f, '__version__', 'ok'))" % a.extra_path], capture_output=True, text=True)
            rec["fast_simplification"] = {"status": "ok" if r.returncode == 0 else "missing", "reason": None if
                                          r.returncode == 0 else r.stderr[-400:], "via": "extra-path"}
        with open(pp, "w") as f:
            json.dump(rec, f, indent=1)
    if a.record == "blocked":
        rec = {"pymeshlab": {"status": "blocked", "reason": "simulated: PyMeshLab unavailable (fallback_smoke --record blocked)",
                             "missing_filters": [], "blocked_plugins": [], "runtime_plugins": []}}
    else:
        with open(pp) as f:
            rec = json.load(f)
    ip = os.path.join(d, "installed.json")
    with open(ip, "w") as f:
        json.dump({"engine": "geometry", "python": sys.executable, "backends": rec}, f, indent=1)
    env["HX_GEOMETRY_INSTALLED"] = ip
    env.pop("PYTHONPATH", None)
    p = rec["pymeshlab"]
    print(json.dumps({"pymeshlab": {k: p.get(k) for k in ("status", "reason", "core", "plugins_total", "missing_filters",
                                                          "runtime_plugins")},
                      "blocked_plugins": [(b["plugin"], b["error"][:160]) for b in p.get("blocked_plugins") or []],
                      "fast_simplification": rec.get("fast_simplification")}, indent=1))
    ms = meshes(d)
    plan = [("repair", "repair", {"mesh": ms["open_box"]}, {"units": "mm"}),
            ("decimate_plain", "decimate", {"mesh": ms["sphere"]}, {"ratio": 0.2, "backend": "pymeshlab", "units": "mm"}),
            ("decimate_uv", "decimate", {"mesh": ms["textured"]}, {"ratio": 0.25, "units": "mm"}),
            ("lods_uv", "lods", {"mesh": ms["textured"]}, {"ratios": [1, 0.5, 0.25], "units": "mm"}),
            ("validate", "validate", {"mesh": ms["overlap"]}, {"units": "mm"}),
            ("collision", "collision", {"mesh": ms["sphere"]}, {"units": "mm", "proxy_tris": 500, "max_convex_hull": 2}),
            ("health", "health", {}, {})]
    res = []
    for name, op, ins, params in plan:
        r = run_op(d, name, op, ins, params, a.extra_path, env)
        res.append(r)
        print(json.dumps(r))
    print("SUMMARY: %d/%d ok" % (sum(1 for r in res if r["ok"]), len(res)))


if __name__ == "__main__":
    main()
