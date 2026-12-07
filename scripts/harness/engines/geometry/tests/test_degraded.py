"""PyMeshLab unavailable (Windows App Control blocks its unsigned plugin DLLs on homepc): every op still
succeeds through its fallback, says which backend it used (metrics.backend) and names the unavailable one in
a warning, and never loads a blocked plugin. Simulated with a stubbed installed.json backends record
(HX_GEOMETRY_INSTALLED) or the real probe with HX_PYMESHLAB_DENY."""
import json
import os
import subprocess
import sys

import numpy as np
import pytest
import trimesh

from conftest import GEO, cube, open_box, out_path, two_spheres
from test_ops import _textured_sphere, call, report_of, schema_ok

AC = "PyMeshLab plugins blocked by Windows App Control on this PC (filter_clean, filter_create, io_gltf)"
BLOCKED = {"pymeshlab": {"status": "blocked", "reason": "PyMeshLab core blocked by Windows App Control on this PC "
                         "(OSError: An Application Control policy has blocked this file)",
                         "missing_filters": [], "blocked_plugins": [], "loaded_plugins": [], "runtime_plugins": []},
           "fast_simplification": {"status": "ok", "reason": None}}


@pytest.fixture
def record(tmp_path, monkeypatch):
    """Write an installed.json with the given backends record (None = no record: an older install)."""
    def _set(backends):
        p = tmp_path / "installed.json"
        info = {"engine": "geometry", "python": sys.executable}
        if backends is not None:
            info["backends"] = backends
        p.write_text(json.dumps(info))
        monkeypatch.setenv("HX_GEOMETRY_INSTALLED", str(p))
        return p
    return _set


def _probe_record(monkeypatch, tmp_path, deny):
    sys.path.insert(0, str(GEO / "ops"))
    import _pml_probe
    env = dict(os.environ, HX_PYMESHLAB_DENY=deny)
    rec = _pml_probe.run_probe(sys.executable, cwd=str(tmp_path), env=env, timeout=300)
    p = tmp_path / "installed.json"
    p.write_text(json.dumps({"engine": "geometry", "backends": rec}))
    monkeypatch.setenv("HX_GEOMETRY_INSTALLED", str(p))
    return rec


def _warned(r, op, backend="pymeshlab"):
    ws = [w for w in r["warnings"] if w.startswith(op + ":") and "%s unavailable" % backend in w]
    assert ws, r["warnings"]
    return ws[0]


def _noisy_sphere():
    m = trimesh.creation.icosphere(4, 10.0)
    return m


# ----------------------------------------------------------------- blocked: every op through its fallback
def test_blocked_repair_uses_trimesh_manifold(make_req, tmp_path, record):
    record(BLOCKED)
    r = call(make_req, tmp_path, "repair", open_box(), {"units": "mm"})
    assert r["ok"], r["error"]
    assert r["metrics"]["backend"] == "trimesh+manifold3d"
    assert r["metrics"]["fixed"] is True and r["metrics"]["after"]["watertight"]
    assert "Windows App Control" in _warned(r, "repair")
    m = trimesh.load(out_path(r, "mesh"), process=False)
    assert m.is_watertight and m.volume == pytest.approx(1000.0, rel=1e-3)


def test_blocked_repair_handles_duplicates_degenerates_and_bigger_holes(make_req, tmp_path, record):
    record(BLOCKED)
    s = trimesh.creation.icosphere(3, 10.0)
    keep = np.ones(len(s.faces), bool)
    nb = s.face_adjacency[s.face_adjacency[:, 0] == 0][:, 1]
    keep[0] = False
    keep[nb] = False                                         # a 4-face hole (6-edge boundary loop)
    f = np.vstack([s.faces[keep], s.faces[5:7], [[1, 1, 2]]])  # + 2 duplicate faces + a degenerate one
    m = trimesh.Trimesh(s.vertices, f, process=False)
    r = call(make_req, tmp_path, "repair", m, {"units": "mm"}, name="sph")
    assert r["ok"], r["error"]
    assert r["metrics"]["backend"] == "trimesh+manifold3d" and r["metrics"]["fixed"], r["metrics"]
    out = trimesh.load(out_path(r, "mesh"), process=False)
    assert out.is_watertight and out.is_winding_consistent and out.volume > 0
    assert out.volume == pytest.approx(s.volume, rel=0.01)


def test_blocked_repair_nonmanifold(make_req, tmp_path, record):
    from conftest import nonmanifold
    record(BLOCKED)
    r = call(make_req, tmp_path, "repair", nonmanifold(), {"units": "mm", "close_holes": False}, name="nm")
    assert r["ok"], r["error"]
    assert r["metrics"]["backend"] == "trimesh+manifold3d"
    assert r["metrics"]["after"]["non_manifold_edges"] == 0


def test_blocked_decimate_plain_uses_fast_simplification(make_req, tmp_path, record):
    record(BLOCKED)
    s = _noisy_sphere()
    r = call(make_req, tmp_path, "decimate", s, {"target_tris": 2000, "backend": "pymeshlab", "units": "mm"})
    assert r["ok"], r["error"]
    assert r["metrics"]["backend"] == "fast_simplification"
    assert abs(r["metrics"]["tris_after"] - 2000) < 300 and r["metrics"]["watertight_after"]
    assert "Windows App Control" in _warned(r, "decimate")
    m = trimesh.load(out_path(r, "mesh"), process=False)
    assert m.volume == pytest.approx(s.volume, rel=0.05)


@pytest.mark.parametrize("op", ["decimate", "lods"])
def test_blocked_uv_decimation_keeps_uvs_and_texture(make_req, tmp_path, record, op):
    record(BLOCKED)
    g, uv = _textured_sphere()
    params = {"ratio": 0.25, "units": "mm"} if op == "decimate" else {"ratios": [1, 0.5, 0.25], "units": "mm"}
    r = call(make_req, tmp_path, op, g, params, fmt="glb", name="tex_" + op)
    assert r["ok"], r["error"]
    assert r["metrics"]["backend"] == "fast_simplification_uv"
    w = _warned(r, op, "pymeshlab_tex")
    assert "reprojected" in w and len([x for x in r["warnings"] if x.startswith(op + ":")]) == 1   # once, not per LOD
    last = r["outputs"][-1]
    m = trimesh.load(last["path"], process=False, force="mesh")
    assert len(m.faces) <= 0.3 * len(g.faces)
    assert m.visual.uv is not None and len(m.visual.uv) == len(m.vertices)
    assert getattr(m.visual.material, "baseColorTexture", None) is not None
    from scipy.spatial import cKDTree
    _, i = cKDTree(g.vertices).query(m.vertices)
    du = np.abs(m.visual.uv - uv[i])
    du = np.minimum(du, 1 - du)
    assert np.median(du) < 0.02
    assert m.volume == pytest.approx(g.volume, rel=0.05)


def test_fast_uv_respects_charts():
    """Two UV charts on one welded surface: no output face may take UVs from both charts."""
    sys.path.insert(0, str(GEO))
    from ops.decimate import _fast_uv
    g = trimesh.creation.icosphere(4, 5.0)
    left = g.triangles_center[:, 0] < 0
    V, F, UV = [], [], []
    for side, off in ((left, 0.0), (~left, 0.5)):
        sub = trimesh.Trimesh(g.vertices, g.faces[side], process=False)
        sub.remove_unreferenced_vertices()
        n = sum(len(v) for v in V)
        V.append(sub.vertices)
        F.append(sub.faces + n)
        UV.append(np.c_[sub.vertices[:, 1] / 20 + 0.25 + off, sub.vertices[:, 2] / 20 + 0.5])
    m = trimesh.Trimesh(np.vstack(V), np.vstack(F), process=False)
    m.visual = trimesh.visual.TextureVisuals(uv=np.vstack(UV))
    out, _ = _fast_uv(m, 600)
    assert len(out.faces) < 800
    fu = out.visual.uv[out.faces][:, :, 0]
    assert not ((fu < 0.5).any(axis=1) & (fu >= 0.5).any(axis=1)).any()


def test_blocked_validate_self_intersections_fallback(make_req, tmp_path, record):
    record(BLOCKED)
    clean = call(make_req, tmp_path, "validate", two_spheres(overlap=3.0), {"units": "mm"}, name="sep")
    over = call(make_req, tmp_path, "validate", two_spheres(overlap=0.7), {"units": "mm"}, name="ovl")
    for r in (clean, over):
        assert r["ok"], r["error"]
        assert r["metrics"]["backend"] == {"self_intersections": "trimesh+scipy"}
        assert "Windows App Control" in _warned(r, "validate")
        schema_ok("validation", report_of(r))
    assert report_of(clean)["self_intersections"]["count"] == 0
    si = report_of(over)["self_intersections"]
    assert si["count"] > 0 and si["backend"] == "trimesh+scipy" and "App Control" in si["fallback_reason"]


def test_selfx_matches_pymeshlab_on_overlapping_spheres():
    sys.path.insert(0, str(GEO))
    from ops import _selfx
    from ops import _backends as B
    m = two_spheres(overlap=0.7)
    ours = set(_selfx.self_intersecting_faces(m.vertices, m.faces).tolist())
    pml = B.load_selective(["filter_select"])[0] if "pymeshlab" not in sys.modules else sys.modules["pymeshlab"]
    ms = pml.MeshSet()
    ms.add_mesh(pml.Mesh(np.asarray(m.vertices, float), np.asarray(m.faces, np.int32)))
    ms.compute_selection_by_self_intersections_per_face()
    theirs = set(np.nonzero(ms.current_mesh().face_selection_array())[0].tolist())
    assert ours and len(ours ^ theirs) <= 0.05 * len(theirs), (len(ours), len(theirs))
    assert len(_selfx.self_intersecting_faces(cube().vertices, cube().faces)) == 0


def test_blocked_collision_proxy_uses_fast_simplification(make_req, tmp_path, record):
    record(BLOCKED)
    s = trimesh.creation.icosphere(5, 10.0)
    r = call(make_req, tmp_path, "collision", s, {"units": "mm", "proxy_tris": 500, "timeout_s": 120,
                                                   "max_convex_hull": 2}, fmt="ply")
    assert r["ok"], r["error"]
    assert r["metrics"]["backend"] == {"proxy": "fast_simplification"}
    assert r["metrics"]["coacd"]["proxy_backend"] == "fast_simplification"
    assert r["metrics"]["coacd"]["proxy_tris"] < 700
    assert "Windows App Control" in _warned(r, "collision")


def test_blocked_health_reports_degradation_without_loading_pymeshlab(make_req, tmp_path, record):
    record(BLOCKED)
    r = call(make_req, tmp_path, "health")
    assert r["ok"], r["error"]
    assert r["metrics"]["pymeshlab"]["status"] == "blocked"
    assert r["metrics"]["degraded_ops"] == ["collision", "decimate", "lods", "repair", "script", "validate"]
    assert any("Windows App Control" in w for w in r["warnings"])


def test_blocked_script_import_pymeshlab_is_refused_clearly(make_req, tmp_path, record):
    from conftest import run_op
    record(BLOCKED)
    src = tmp_path / "s.py"
    src.write_text("import hx, os\ntry:\n    import pymeshlab\n    r = 'imported'\nexcept ImportError as e:\n    r = str(e)\n"
                   "open(os.path.join(hx.out_dir, 'r.txt'), 'w').write(r)\n")
    req, d = make_req("script", {}, {}, "scr")
    req.update(script=str(src), declared_outputs=["r.txt"])
    r = run_op(req, d)
    assert r["ok"], r["error"]
    txt = open(out_path(r, "r")).read()
    assert "pymeshlab is unavailable on this PC" in txt and "App Control" in txt
    assert any(w.startswith("script:") for w in r["warnings"])


def _importtime(req, d):
    """Run the adapter with -X importtime: stderr lists every module imported."""
    rp = d / "request.json"
    rp.write_text(json.dumps(req))
    env = {k: v for k, v in os.environ.items() if k != "PYTHONPATH"}
    p = subprocess.run([sys.executable, "-X", "importtime", "-I", str(GEO / "adapter.py"), str(rp)],
                       cwd=req["dirs"]["work"], env=env, capture_output=True, text=True, timeout=600)
    return json.loads((d / "response.json").read_text()), p.stderr


@pytest.mark.parametrize("op,params", [("repair", {}), ("decimate", {"ratio": 0.5}), ("lods", {}),
                                       ("validate", {}), ("collision", {"proxy_tris": 100, "max_convex_hull": 2}),
                                       ("health", {})])
def test_blocked_ops_never_import_pymeshlab(make_req, tmp_path, record, op, params):
    record(BLOCKED)
    p = tmp_path / "in.ply"
    from ops import _io
    _io.save_mesh(trimesh.creation.icosphere(3, 5.0), str(p), "mm")
    req, d = make_req(op, {} if op == "health" else {"mesh": p}, dict(params, units="mm"), "it_" + op)
    resp, err = _importtime(req, d)
    assert resp["ok"], resp["error"]
    assert "pymeshlab" not in err, [l for l in err.splitlines() if "pymeshlab" in l][:3]


def test_unprobed_install_falls_back_and_says_how_to_probe(make_req, tmp_path, record):
    record(None)
    r = call(make_req, tmp_path, "repair", open_box(), {"units": "mm"})
    assert r["ok"] and r["metrics"]["backend"] == "trimesh+manifold3d"
    assert "probe_backends" in _warned(r, "repair")


# ----------------------------------------------------------------- the real probe, simulated blocks
def test_probe_partial_uses_pymeshlab_where_it_loads(make_req, tmp_path, monkeypatch):
    rec = _probe_record(monkeypatch, tmp_path, "filter_clean,filter_create,io_gltf")
    pml = rec["pymeshlab"]
    assert pml["status"] == "partial" and pml["reason"].startswith("PyMeshLab plugins blocked by Windows App Control")
    assert {b["plugin"] for b in pml["blocked_plugins"]} == {"filter_clean", "filter_create", "io_gltf"}
    assert "meshing_remove_duplicate_faces" in pml["missing_filters"]
    assert "meshing_decimation_quadric_edge_collapse" not in pml["missing_filters"]
    assert pml["runtime_plugins"] == ["filter_meshing", "filter_select", "io_base"]
    assert rec["fast_simplification"]["status"] == "ok"
    # repair needs filter_clean -> fallback; decimate/validate keep pymeshlab
    r = call(make_req, tmp_path, "repair", open_box(), {"units": "mm"})
    assert r["ok"] and r["metrics"]["backend"] == "trimesh+manifold3d" and "missing here" in _warned(r, "repair")
    r = call(make_req, tmp_path, "decimate", _noisy_sphere(), {"ratio": 0.3, "backend": "pymeshlab", "units": "mm"})
    assert r["ok"] and r["metrics"]["backend"] == "pymeshlab quadric" and not r["warnings"]
    g, _ = _textured_sphere()
    r = call(make_req, tmp_path, "decimate", g, {"ratio": 0.3, "units": "mm"}, fmt="glb", name="tex")
    assert r["ok"] and "texture-aware" in r["metrics"]["backend"] and not r["warnings"]
    r = call(make_req, tmp_path, "validate", two_spheres(overlap=0.7), {"units": "mm"}, name="ovl")
    assert r["ok"] and r["metrics"]["backend"] == {"self_intersections": "pymeshlab"}


def test_probe_partial_script_never_maps_blocked_plugin(make_req, tmp_path, monkeypatch):
    if not os.path.exists("/proc/self/maps"):
        pytest.skip("needs /proc/self/maps")
    from conftest import run_op
    _probe_record(monkeypatch, tmp_path, "filter_clean,io_gltf")
    src = tmp_path / "s.py"
    src.write_text("import hx, os, pymeshlab\nmaps = open('/proc/self/maps').read()\n"
                   "open(os.path.join(hx.out_dir, 'r.txt'), 'w').write(repr(("
                   "'filter_clean' in maps, 'io_gltf' in maps, 'filter_meshing' in maps, "
                   "hasattr(pymeshlab.MeshSet, 'meshing_close_holes'))))\n")
    req, d = make_req("script", {}, {}, "scr")
    req.update(script=str(src), declared_outputs=["r.txt"])
    r = run_op(req, d)
    assert r["ok"], r["error"]
    assert open(out_path(r, "r")).read() == "(False, False, True, True)"


def test_probe_core_blocked(tmp_path, monkeypatch):
    rec = _probe_record(monkeypatch, tmp_path, "*")
    assert rec["pymeshlab"]["status"] == "blocked"
    assert "PyMeshLab core blocked by Windows App Control" in rec["pymeshlab"]["reason"]


def test_health_probe_backends_rewrites_record(make_req, tmp_path, monkeypatch, record):
    p = record(None)
    monkeypatch.setenv("HX_PYMESHLAB_DENY", "filter_select")
    r = call(make_req, tmp_path, "health", params={"probe_backends": True})
    assert r["ok"], r["error"]
    assert r["metrics"]["probe"]["written_to"] == str(p)
    info = json.loads(p.read_text())
    assert info["backends"]["pymeshlab"]["status"] == "partial"
    assert info["backends"]["pymeshlab"]["missing_filters"] == ["compute_selection_by_self_intersections_per_face"]
    assert r["metrics"]["pymeshlab"]["status"] == "partial" and r["metrics"]["degraded_ops"] == ["script", "validate"]


# ----------------------------------------------------------------- bounded self-intersection fallback
def _relief_mesh(make_req, tmp_path):
    """A heightmap relief from the real heightmap_to_solid op: flat plateaus + a bottom fan of big
    triangles (the shape that once drove an unbounded broad phase to 19 GB)."""
    from PIL import Image
    yy, xx = np.mgrid[0:160, 0:160]
    h = ((np.hypot(xx - 80, yy - 80) < 40) * 0.6 + ((xx // 40 + yy // 40) % 2) * 0.3) * 255
    img = tmp_path / "relief.png"
    Image.fromarray(h.astype(np.uint8)).save(img)
    req, d = make_req("heightmap_to_solid", {"image": img}, {"width_mm": 80.0, "relief_mm": 2.0, "base_mm": 1.6,
                                                              "max_res": 160}, "relief")
    from conftest import run_op
    r = run_op(req, d)
    assert r["ok"], r["error"]
    return out_path(r, "mesh")


def test_selfx_relief_is_bounded_in_memory_and_time(make_req, tmp_path):
    p = _relief_mesh(make_req, tmp_path)
    assert len(trimesh.load(p, process=False).faces) >= 25000
    code = ("import sys, time, resource, json; sys.path.insert(0, %r); import trimesh; from ops import _selfx\n"
            "m = trimesh.load(%r, process=False); t = time.time()\n"
            "f, info = _selfx.self_intersections_bounded(m.vertices, m.faces)\n"
            "print(json.dumps({'n': int(len(f)), 'complete': info['complete'], 's': time.time() - t,"
            " 'rss_mb': resource.getrusage(resource.RUSAGE_SELF).ru_maxrss / 1024}))" % (str(GEO), p))
    out = subprocess.run([sys.executable, "-I", "-c", code], capture_output=True, text=True, timeout=300)
    assert out.returncode == 0, out.stderr[-2000:]
    res = json.loads(out.stdout.strip().splitlines()[-1])
    print("relief selfx:", res)
    assert res["complete"] and res["n"] == 0          # a heightmap solid does not self-intersect
    assert res["rss_mb"] < 1000, res                   # was 18-19 GB with the centroid-radius broad phase
    assert res["s"] < 60, res


def test_selfx_budget_stops_visibly(make_req, tmp_path, record, monkeypatch):
    sys.path.insert(0, str(GEO))
    from ops import _selfx
    m = two_spheres(overlap=0.7)
    monkeypatch.setattr(_selfx, "MAX_PAIRS", 1000)
    monkeypatch.setattr(_selfx, "CHUNK_PAIRS", 500)
    found, info = _selfx.self_intersections_bounded(m.vertices, m.faces)
    assert info["complete"] is False and "candidate pairs > 1000" in info["reason"]
    with pytest.raises(RuntimeError):
        _selfx.self_intersecting_faces(m.vertices, m.faces)
    # through validate: count null, the limit named, and a warning
    record(BLOCKED)
    from ops import _backends as B, validate
    B._cache.clear()
    si = validate.self_intersections(m, 500_000)
    B._cache.clear()
    assert si["count"] is None and si["limit"] == "candidate pairs > 1000" and "stopped" in si["method"]


def test_fast_uv_survives_degenerate_source_triangles():
    """A bake output with zero-area triangles once gave NaN UVs (and a glTF Blender could not import)."""
    sys.path.insert(0, str(GEO))
    from ops.decimate import _fast_uv
    g, uv = _textured_sphere()
    f = np.vstack([g.faces, [[0, 0, 1], [5, 6, 5]]])            # two zero-area faces
    m = trimesh.Trimesh(g.vertices, f, process=False)
    m.visual = trimesh.visual.TextureVisuals(uv=uv)
    out, _ = _fast_uv(m, len(f) // 3)
    assert np.isfinite(out.visual.uv).all() and np.isfinite(out.vertices).all()
