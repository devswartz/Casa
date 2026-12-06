"""End-to-end: every op through the adapter as a subprocess, plus validation numbers."""
import json
import sys
from pathlib import Path

import numpy as np
import pytest
import trimesh
from jsonschema import Draft202012Validator
from referencing import Registry, Resource

from conftest import (GEO, HARNESS, cube, hollow_box, nonmanifold, open_box, out_path, run_op, save, two_spheres,
                      uv_plane)

SCHEMAS = HARNESS / "schemas"
_s = {p.name: json.loads(p.read_text()) for p in SCHEMAS.glob("*.schema.json")}
REG = Registry().with_resources([(s["$id"], Resource.from_contents(s)) for s in _s.values()] +
                                [(n, Resource.from_contents(s)) for n, s in _s.items()])


def schema_ok(name, doc):
    v = Draft202012Validator(_s[name + ".schema.json"], registry=REG)
    errs = list(v.iter_errors(doc))
    assert not errs, [e.message for e in errs[:3]]


def call(make_req, tmp_path, op, mesh=None, params=None, inputs=None, fmt="ply", name=None, units=None):
    ins = dict(inputs or {})
    if mesh is not None:
        p = tmp_path / ("in_%s.%s" % (name or op, fmt))
        from ops import _io
        _io.save_mesh(mesh, str(p), units or "mm")
        ins["mesh"] = p
    req, d = make_req(op, ins, params, name or op)
    resp = run_op(req, d)
    schema_ok("step-response", {k: v for k, v in resp.items() if not k.startswith("_")})
    return resp


def report_of(resp):
    return json.loads(Path(out_path(resp, "report")).read_text())


# ----------------------------------------------------------------- validate
def test_validate_cube_report_matches_schema(make_req, tmp_path):
    r = call(make_req, tmp_path, "validate", cube(10), {"profile": "print.fdm_0.4", "units": "mm"})
    assert r["ok"], r
    rep = report_of(r)
    schema_ok("validation", rep)
    assert rep["topology"]["watertight"] and rep["topology"]["manifold"] and rep["topology"]["euler"] == 2
    assert rep["topology"]["genus"] == 0 and rep["counts"]["components"] == 1
    assert rep["geometry"]["bbox_mm"] == pytest.approx([10, 10, 10])
    assert rep["geometry"]["volume_mm3"] == pytest.approx(1000.0, rel=1e-6)
    assert rep["geometry"]["area_mm2"] == pytest.approx(600.0, rel=1e-6)
    assert rep["wall_thickness"]["min_mm"] == pytest.approx(10.0, abs=0.3)
    assert rep["geometry"]["manifold3d_status"] == "NoError"
    assert rep["pass"] is True
    assert {c["id"] for c in rep["checks"]} >= {"watertight", "min_wall", "units_known"}


def test_validate_units_scale_and_assumed(make_req, tmp_path):
    # PLY written by this engine carries its unit: cm -> 100 mm bbox
    r = call(make_req, tmp_path, "validate", cube(10), {"profile": "generic"}, units="cm", name="v_cm")
    rep = report_of(r)
    assert rep["units"] == {"declared": "cm", "assumed": False, "scale_to_mm": 10.0}
    assert rep["geometry"]["bbox_mm"] == pytest.approx([100, 100, 100])
    assert rep["pass"] is None  # generic: numbers only
    # STL has no unit: assumed mm, and a print profile can then never pass
    r = call(make_req, tmp_path, "validate", cube(10), {"profile": "print.fdm_0.4"}, fmt="stl", name="v_stl")
    rep = report_of(r)
    schema_ok("validation", rep)
    assert rep["units"]["assumed"] is True and rep["pass"] is False
    assert any(c["id"] == "units_known" and not c["pass"] for c in rep["checks"])
    # explicit units makes it pass
    r = call(make_req, tmp_path, "validate", cube(10), {"profile": "print.fdm_0.4", "units": "mm"}, fmt="stl", name="v_stl2")
    assert report_of(r)["pass"] is True


def test_validate_hollow_box_wall_thickness(make_req, tmp_path):
    r = call(make_req, tmp_path, "validate", hollow_box(20, 2.0), {"profile": "print.resin", "units": "mm"})
    rep = report_of(r)
    schema_ok("validation", rep)
    wt = rep["wall_thickness"]
    assert wt["min_mm"] == pytest.approx(2.0, abs=0.15)
    assert wt["median_mm"] == pytest.approx(2.0, abs=0.15)
    assert rep["counts"]["components"] == 2
    assert rep["geometry"]["volume_mm3"] == pytest.approx(20 ** 3 - 16 ** 3, rel=1e-6)
    assert "embree" in wt["method"] and "voxel" in wt["method"]
    # resin: the sealed cavity is a warning, wall 2 mm passes the 0.6 mm minimum
    cav = next(c for c in rep["checks"] if c["id"] == "cavities_drained")
    assert cav["pass"] is False and cav["severity"] == "warning"
    assert rep["pass"] is True
    assert (Path(out_path(r, "thickness"))).is_file()
    assert wt["heatmap"] == "previews/thickness.png"


def test_validate_thin_wall_flagged(make_req, tmp_path):
    r = call(make_req, tmp_path, "validate", hollow_box(20, 0.8), {"profile": "print.fdm_0.4", "units": "mm"})
    rep = report_of(r)
    assert rep["pass"] is False
    mw = next(c for c in rep["checks"] if c["id"] == "min_wall")
    assert not mw["pass"] and "<" in mw["detail"]
    assert rep["wall_thickness"]["thin_regions"] and rep["wall_thickness"]["below_threshold_pct"] > 90
    # caller override of a profile threshold
    r = call(make_req, tmp_path, "validate", hollow_box(20, 0.8),
             {"profile": "print.fdm_0.4", "units": "mm", "thresholds": {"min_wall_mm": 0.5}}, name="ovr")
    assert next(c for c in report_of(r)["checks"] if c["id"] == "min_wall")["pass"]


def test_validate_open_mesh(make_req, tmp_path):
    rep = report_of(call(make_req, tmp_path, "validate", open_box(), {"profile": "print.fdm_0.4", "units": "mm"}))
    schema_ok("validation", rep)
    t = rep["topology"]
    assert t["watertight"] is False and t["boundary_edges"] == 3 and t["holes"] == 1
    assert t["manifold"] is True and rep["geometry"]["volume_mm3"] is None
    assert rep["wall_thickness"]["min_mm"] is None
    assert rep["pass"] is False


def test_validate_nonmanifold(make_req, tmp_path):
    rep = report_of(call(make_req, tmp_path, "validate", nonmanifold(), {"units": "mm"}, name="nm"))
    schema_ok("validation", rep)
    t = rep["topology"]
    assert t["manifold"] is False and t["non_manifold_edges"] == 1 and t["watertight"] is False


def test_validate_flipped_faces_counted(make_req, tmp_path):
    m = cube()
    f = m.faces.copy()
    f[0] = f[0][::-1]
    m = trimesh.Trimesh(m.vertices, f, process=False)
    rep = report_of(call(make_req, tmp_path, "validate", m, {"units": "mm"}, name="flip"))
    assert rep["topology"]["normals_consistent"] is False and rep["topology"]["flipped_faces"] == 1


def test_validate_self_intersections(make_req, tmp_path):
    clean = report_of(call(make_req, tmp_path, "validate", two_spheres(overlap=3.0), {"units": "mm"}, name="sep"))
    over = report_of(call(make_req, tmp_path, "validate", two_spheres(overlap=0.7), {"units": "mm"}, name="ovl"))
    assert clean["self_intersections"]["count"] == 0
    assert over["self_intersections"]["count"] > 0
    assert over["counts"]["components"] == 2


def test_validate_uv_overlap_and_density(make_req, tmp_path):
    ok = report_of(call(make_req, tmp_path, "validate", uv_plane(False), {"units": "mm"}, fmt="glb", name="uv_ok"))
    bad = report_of(call(make_req, tmp_path, "validate", uv_plane(True), {"units": "mm"}, fmt="glb", name="uv_bad"))
    schema_ok("validation", ok)
    assert ok["uv"]["present"] and ok["uv"]["islands"] == 2
    assert ok["uv"]["overlap_pct"] == pytest.approx(0.0, abs=0.01)
    assert bad["uv"]["overlap_pct"] == pytest.approx(100.0, abs=0.5)  # both quads cover the same UV square
    assert ok["uv"]["utilisation_pct"] == pytest.approx(50.0, abs=1.0)  # two 0.5x0.5 squares
    assert ok["uv"]["out_of_bounds_pct"] == 0
    # 10 mm quad -> uv 0.5 of a 2048 texture: 1024 px over 10 mm = 102400 px/m
    assert ok["uv"]["texel_density_px_per_m"]["median"] == pytest.approx(102400, rel=0.01)
    g = report_of(call(make_req, tmp_path, "validate", uv_plane(True), {"units": "mm", "profile": "game.prop"}, fmt="glb", name="uv_g"))
    assert next(c for c in g["checks"] if c["id"] == "uv_overlap")["pass"] is False and g["pass"] is False
    noun = report_of(call(make_req, tmp_path, "validate", cube(), {"units": "mm"}, name="nouv"))
    assert noun["uv"] == {"present": False}


def test_validate_components_weld_uv_split_vertices(make_req, tmp_path):
    b = cube()
    v = np.asarray(b.vertices)[np.asarray(b.faces).reshape(-1)]          # every triangle owns its 3 vertices
    uv = np.asarray(v)[:, :2] / 10.0 + 0.5
    split = trimesh.Trimesh(v, np.arange(len(v)).reshape(-1, 3), process=False,
                            visual=trimesh.visual.TextureVisuals(uv=uv))
    rep = report_of(call(make_req, tmp_path, "validate", split, {"units": "mm", "profile": "game.prop"},
                         fmt="glb", name="split"))
    schema_ok("validation", rep)
    assert rep["counts"]["components"] == 1                      # one body, however the UVs split it
    assert rep["counts"]["uv_islands"] == rep["uv"]["islands"] and rep["counts"]["uv_islands"] > 1
    assert next(c for c in rep["checks"] if c["id"] == "component_count")["pass"] is True
    two = trimesh.util.concatenate([b, b.copy().apply_translation([30, 0, 0])])
    assert report_of(call(make_req, tmp_path, "validate", two, {"units": "mm"}, name="two"))["counts"]["components"] == 2


def test_validate_unknown_profile_and_bad_file(make_req, tmp_path):
    r = call(make_req, tmp_path, "validate", cube(), {"profile": "print.nope"}, name="badprof")
    assert r["ok"] is False and r["error"]["code"] == "bad_input"
    p = tmp_path / "junk.stl"
    p.write_text("not a mesh")
    req, d = make_req("validate", {"mesh": p}, {}, "junk")
    r = run_op(req, d)
    assert r["ok"] is False and r["error"]["code"] == "bad_input"


def test_every_profile_file_is_loadable_and_schema_names_ok(make_req, tmp_path):
    for p in (GEO / "profiles").glob("*.json"):
        r = call(make_req, tmp_path, "validate", cube(), {"profile": p.stem, "units": "mm", "wall": False}, name="p_" + p.stem.replace(".", "_"))
        assert r["ok"], (p.stem, r)
        schema_ok("validation", report_of(r))


# ----------------------------------------------------------------- repair
def test_repair_closes_open_mesh(make_req, tmp_path):
    r = call(make_req, tmp_path, "repair", open_box(), {"units": "mm"})
    assert r["ok"], r
    assert r["metrics"]["before"]["watertight"] is False and r["metrics"]["after"]["watertight"] is True
    m = trimesh.load(out_path(r, "mesh"), process=False)
    assert m.is_watertight and m.is_winding_consistent and m.volume == pytest.approx(1000.0, rel=0.02)
    # and validation agrees
    rep = report_of(call(make_req, tmp_path, "validate", m, {"units": "mm"}, name="after"))
    assert rep["topology"]["watertight"]


def test_repair_nonmanifold_and_small_components(make_req, tmp_path):
    m = trimesh.util.concatenate([cube(10), nonmanifold()])
    m.apply_translation([0, 0, 0])
    r = call(make_req, tmp_path, "repair", m, {"units": "mm", "remove_small_components_pct": 30}, name="nm")
    assert r["ok"]
    a = r["metrics"]["after"]
    assert a["manifold"] and a["watertight"] and a["components"] == 1


def test_repair_flipped_normals(make_req, tmp_path):
    c = cube()
    c.invert()  # fully inside-out
    f = c.faces.copy(); f[:3] = f[:3][:, ::-1]
    m = trimesh.Trimesh(c.vertices, f, process=False)
    r = call(make_req, tmp_path, "repair", m, {"units": "mm"}, name="flip")
    out = trimesh.load(out_path(r, "mesh"), process=False)
    assert out.is_winding_consistent and out.volume > 0


# ----------------------------------------------------------------- boolean / transform
def test_boolean_ops(make_req, tmp_path):
    a, b = cube(10), cube(10)
    b.apply_translation([5, 0, 0])
    pa, pb = tmp_path / "a.ply", tmp_path / "b.ply"
    from ops import _io
    _io.save_mesh(a, str(pa), "mm"); _io.save_mesh(b, str(pb), "mm")
    vols = {}
    for op in ("union", "difference", "intersection"):
        req, d = make_req("boolean", {"a": pa, "b": pb}, {"op": op}, "b_" + op)
        r = run_op(req, d)
        assert r["ok"], r
        vols[op] = trimesh.load(out_path(r, "mesh")).volume
    assert vols["union"] == pytest.approx(1500, rel=1e-4)
    assert vols["difference"] == pytest.approx(500, rel=1e-4)
    assert vols["intersection"] == pytest.approx(500, rel=1e-4)


def test_boolean_rejects_open_mesh(make_req, tmp_path):
    pa, pb = tmp_path / "a.ply", tmp_path / "b.ply"
    from ops import _io
    _io.save_mesh(open_box(), str(pa), "mm"); _io.save_mesh(cube(), str(pb), "mm")
    req, d = make_req("boolean", {"a": pa, "b": pb}, {"op": "union"}, "bo")
    r = run_op(req, d)
    assert r["ok"] is False and r["error"]["code"] == "bad_input" and "repair" in r["error"]["message"]


def test_transform_and_scale_to(make_req, tmp_path):
    r = call(make_req, tmp_path, "transform", cube(10), {"scale": [2, 1, 1], "translate": [0, 0, 20], "ground": True,
                                                        "units": "mm"})
    m = trimesh.load(out_path(r, "mesh"), process=False)
    assert np.ptp(m.bounds, axis=0) == pytest.approx([20, 10, 10], rel=1e-5) and m.bounds[0][2] == pytest.approx(0, abs=1e-9)
    r = call(make_req, tmp_path, "transform", cube(10), {"mirror": "x", "translate": [5, 0, 0], "units": "mm"}, name="mir")
    m = trimesh.load(out_path(r, "mesh"), process=False)
    assert m.volume > 0 and m.is_winding_consistent
    # scale_to: input in metres (0.05 m cube) -> 80 mm
    r = call(make_req, tmp_path, "scale_to", cube(0.05), {"size_mm": 80, "units": "m"}, name="st")
    assert r["ok"], r
    m = trimesh.load(out_path(r, "mesh"), process=False)
    assert np.ptp(m.bounds, axis=0) == pytest.approx([80, 80, 80], rel=1e-6)
    assert r["outputs"][0]["meta"]["units"] == "mm"
    # the output carries its unit: validate with no units param reads mm, not assumed
    rep = report_of(call(make_req, tmp_path, "validate", None, {"profile": "generic"}, inputs={"mesh": out_path(r, "mesh")}, name="chain"))
    assert rep["units"]["declared"] == "mm" and rep["units"]["assumed"] is False
    assert rep["geometry"]["bbox_mm"] == pytest.approx([80, 80, 80], rel=1e-6)


# ----------------------------------------------------------------- decimate / lods / collision
def test_decimate_and_lods(make_req, tmp_path):
    s = trimesh.creation.icosphere(5, 10.0)  # 20480 tris
    r = call(make_req, tmp_path, "decimate", s, {"ratio": 0.25, "units": "mm"})
    assert r["ok"], r
    n = r["metrics"]["tris_after"]
    assert 0.15 * len(s.faces) < n < 0.4 * len(s.faces)
    m = trimesh.load(out_path(r, "mesh"), process=False)
    assert m.volume == pytest.approx(s.volume, rel=0.05)
    r = call(make_req, tmp_path, "decimate", s, {"target_tris": 2000, "backend": "pymeshlab", "units": "mm"}, name="dq")
    assert r["ok"] and abs(r["metrics"]["tris_after"] - 2000) < 300
    r = call(make_req, tmp_path, "lods", s, {"units": "mm"})
    assert r["ok"], r
    tris = [l["tris"] for l in r["metrics"]["lods"]]
    assert tris[0] == len(s.faces) and tris == sorted(tris, reverse=True) and len(tris) == 4
    assert [o["name"] for o in r["outputs"]] == ["lod0", "lod1", "lod2", "lod3"]


@pytest.mark.skipif(__import__('importlib.util').util.find_spec('meshoptimizer') is None, reason='meshoptimizer (optional extra) not installed')
def test_decimate_keeps_uvs(make_req, tmp_path):
    g = trimesh.creation.icosphere(4, 5.0)
    uv = np.c_[(np.arctan2(g.vertices[:, 1], g.vertices[:, 0]) / (2 * np.pi) + 0.5), g.vertices[:, 2] / 10 + 0.5]
    g.visual = trimesh.visual.TextureVisuals(uv=uv)
    r = call(make_req, tmp_path, "decimate", g, {"ratio": 0.3, "backend": "meshopt", "units": "mm"}, fmt="glb", name="uvd")
    assert r["ok"], r["error"]
    assert out_path(r, "mesh").endswith(".glb")
    m = trimesh.load(out_path(r, "mesh"), process=False, force="mesh")
    assert m.visual.uv is not None and len(m.visual.uv) == len(m.vertices)
    assert len(m.faces) < len(g.faces)


def test_collision_hull_and_coacd(make_req, tmp_path):
    l = trimesh.util.concatenate([trimesh.creation.box(extents=[20, 4, 4]), trimesh.creation.box(extents=[4, 4, 20])])
    l = l.union(trimesh.creation.box(extents=[1, 1, 1])) if False else l
    r = call(make_req, tmp_path, "collision", l, {"mode": "both", "threshold": 0.1, "units": "mm"})
    assert r["ok"], r
    hull = trimesh.load(out_path(r, "hull"), process=False)
    assert hull.is_convex
    parts = trimesh.load(out_path(r, "parts"))
    assert isinstance(parts, trimesh.Scene) and len(parts.geometry) >= 1
    assert r["metrics"]["coacd"]["parts"] == len(parts.geometry)


def test_collision_uses_decimated_proxy_and_reports_it(make_req, tmp_path):
    s = trimesh.creation.icosphere(subdivisions=5, radius=10)
    assert len(s.faces) > 10000
    r = call(make_req, tmp_path, "collision", s, {"mode": "coacd", "proxy_tris": 400, "threshold": 0.2, "units": "mm"})
    assert r["ok"], r
    c = r["metrics"]["coacd"]
    assert c["proxy_tris"] <= 450 and not c["timed_out"] and c["parts"] >= 1


def test_collision_timeout_falls_back_to_hull_with_warning(make_req, tmp_path):
    s = trimesh.creation.icosphere(subdivisions=3, radius=10)
    r = call(make_req, tmp_path, "collision", s, {"mode": "both", "timeout_s": 0.01, "units": "mm"})
    assert r["ok"], r
    assert r["metrics"]["coacd"]["timed_out"] is True and r["metrics"]["coacd"]["parts"] == 1
    assert any("timeout_s" in w for w in r["warnings"]), r["warnings"]
    parts = trimesh.load(out_path(r, "parts"))
    assert len(parts.geometry) == 1 and next(iter(parts.geometry.values())).is_convex


def test_collision_schema_exposes_runtime_bounds():
    props = json.loads((Path(__file__).resolve().parent.parent / "ops" / "collision.schema.json").read_text())["properties"]
    for k in ("threshold", "max_convex_hull", "resolution", "proxy_tris", "sample_resolution", "mcts_iterations",
              "max_ch_vertex", "timeout_s"):
        assert "default" in props[k], k


# ----------------------------------------------------------------- cadquery
def test_cadquery_script_to_step_and_mesh(make_req, tmp_path):
    src = ("w = PARAMS.get('w', 30)\n"
           "result = cq.Workplane('XY').box(w, 20, 10).faces('>Z').workplane().hole(6)\n")
    req, d = make_req("cadquery", {}, {"script": src, "vars": {"w": 40}}, "cq")
    r = run_op(req, d)
    assert r["ok"], r
    step = Path(out_path(r, "step"))
    assert step.is_file() and b"ISO-10303" in step.read_bytes()[:200]
    m = trimesh.load(out_path(r, "mesh"), process=False)
    assert m.is_watertight
    expect = 40 * 20 * 10 - np.pi * 3 ** 2 * 10
    assert m.volume == pytest.approx(expect, rel=0.01)
    assert r["metrics"]["volume_mm3"] == pytest.approx(expect, rel=1e-3)
    import cadquery as cq
    back = cq.importers.importStep(str(step))  # STEP reloads
    assert back.val().Volume() == pytest.approx(expect, rel=1e-3)


def test_cadquery_failures(make_req):
    req, d = make_req("cadquery", {}, {"script": "import subprocess\nresult=None"}, "cq_deny")
    r = run_op(req, d)
    assert r["ok"] is False and r["error"]["code"] == "script_error"
    req, d = make_req("cadquery", {}, {"script": "result = cq.Workplane('XY').box(1,1,1).faces('>Q')"}, "cq_err")
    r = run_op(req, d)
    assert r["ok"] is False and r["error"]["code"] == "script_error"
    req, d = make_req("cadquery", {}, {"script": "x = 1"}, "cq_nores")
    r = run_op(req, d)
    assert r["ok"] is False and r["error"]["code"] == "script_error" and "result" in r["error"]["message"]


# ----------------------------------------------------------------- images / heightmap
def test_heightmap_to_solid(make_req, tmp_path):
    from PIL import Image
    yy, xx = np.mgrid[0:64, 0:96]
    h = ((np.sin(xx / 9.0) * np.cos(yy / 7.0) + 1) / 2 * 65535).astype(np.uint16)
    img = tmp_path / "h.png"
    Image.fromarray(h).save(img)  # 16-bit greyscale
    req, d = make_req("heightmap_to_solid", {"image": img}, {"width_mm": 96, "relief_mm": 6, "base_mm": 2}, "hm")
    r = run_op(req, d)
    assert r["ok"], r
    m = trimesh.load(out_path(r, "mesh"), process=False)
    m.merge_vertices()
    assert m.is_watertight and m.is_winding_consistent and m.volume > 0
    ext = np.ptp(m.bounds, axis=0)
    assert ext[0] == pytest.approx(96, abs=1e-3) and ext[1] == pytest.approx(96 * 63 / 95, abs=1e-3)
    assert m.bounds[0][2] == pytest.approx(0) and m.bounds[1][2] == pytest.approx(2 + 6 * float(h.max()) / 65535, abs=0.01)
    assert r["outputs"][0]["meta"]["units"] == "mm"
    rep = report_of(call(make_req, tmp_path, "validate", None, {"profile": "print.fdm_0.4", "wall": False},
                         inputs={"mesh": out_path(r, "mesh")}, name="hmv"))
    assert rep["topology"]["watertight"] and rep["topology"]["manifold"] and rep["units"]["assumed"] is False


def test_heightmap_flat_and_bad_params(make_req, tmp_path):
    from PIL import Image
    img = tmp_path / "flat.png"
    Image.fromarray(np.full((8, 8), 128, np.uint8)).save(img)
    req, d = make_req("heightmap_to_solid", {"image": img}, {"width_mm": 10, "relief_mm": 3, "base_mm": 1.5}, "flat")
    r = run_op(req, d)
    m = trimesh.load(out_path(r, "mesh"), process=False)
    assert m.volume == pytest.approx(10 * 10 * (1.5 + 3 * 128 / 255), rel=1e-6) and m.is_watertight
    req, d = make_req("heightmap_to_solid", {"image": img}, {"base_mm": 0}, "bad")
    r = run_op(req, d)
    assert r["ok"] is False and r["error"]["code"] == "bad_input"


def test_normal_from_height(make_req, tmp_path):
    from PIL import Image
    ramp = np.tile(np.linspace(0, 255, 64).astype(np.uint8), (64, 1))  # height rises toward +x
    img = tmp_path / "ramp.png"
    Image.fromarray(ramp).save(img)
    req, d = make_req("normal_from_height", {"image": img}, {"strength": 4}, "nfh")
    r = run_op(req, d)
    assert r["ok"], r
    n = np.asarray(Image.open(out_path(r, "normal"))).astype(float)[32, 32] / 255 * 2 - 1
    assert n[0] < -0.3 and abs(n[1]) < 0.05 and n[2] > 0.5  # slope up in +x -> normal tilts to -x
    req, d = make_req("normal_from_height", {"image": img}, {"strength": 4, "convention": "directx"}, "nfh2")
    n2 = np.asarray(Image.open(out_path(run_op(req, d), "normal"))).astype(float)[32, 32] / 255 * 2 - 1
    assert n2[0] == pytest.approx(n[0], abs=0.02)
    flat = tmp_path / "flat.png"
    Image.fromarray(np.full((16, 16), 90, np.uint8)).save(flat)
    req, d = make_req("normal_from_height", {"image": flat}, {}, "nfh3")
    px = np.asarray(Image.open(out_path(run_op(req, d), "normal")))[8, 8]
    assert tuple(px) == (128, 128, 255)


# ----------------------------------------------------------------- export
def test_export_formats_reload(make_req, tmp_path):
    s = trimesh.creation.icosphere(2, 10.0)
    r = call(make_req, tmp_path, "export", s, {"formats": ["stl", "3mf", "glb", "obj", "ply"], "units": "mm"})
    assert r["ok"], r
    names = {o["name"]: o for o in r["outputs"]}
    assert set(names) == {"stl", "3mf", "glb", "obj", "ply"}
    for n, o in names.items():
        from ops import _io as _i
        m = _i.load_mesh(o["path"]).mesh
        assert len(m.faces) == len(s.faces), n
    # glb is metres by spec: 10 mm sphere radius -> 0.02 m bbox
    g = trimesh.load(names["glb"]["path"], force="mesh")
    assert np.ptp(g.bounds, axis=0)[0] == pytest.approx(0.02, rel=0.01)
    # 3MF declares its unit and reloads at the right size through our reader
    from ops import _io
    ld = _io.load_mesh(names["3mf"]["path"])
    assert ld.units == "mm" and ld.assumed is False
    assert np.ptp(ld.mesh.bounds, axis=0)[0] == pytest.approx(20.0, rel=0.01)
    assert names["3mf"]["meta"]["writer"] == "lib3mf"
    assert open(names["stl"]["path"], "rb").read(5) != b"solid"  # binary STL


def test_export_unit_conversion_and_3mf_units(make_req, tmp_path):
    r = call(make_req, tmp_path, "export", cube(0.01), {"formats": ["stl", "3mf"], "units": "m"}, name="exm")
    out = {o["name"]: o["path"] for o in r["outputs"]}
    assert np.ptp(trimesh.load(out["stl"]).bounds, axis=0)[0] == pytest.approx(10.0, rel=1e-5)
    r = call(make_req, tmp_path, "export", cube(10), {"formats": ["3mf"], "units": "mm", "target_units": "cm"}, name="exc")
    from ops import _io
    ld = _io.load_mesh(r["outputs"][0]["path"])
    assert ld.units == "cm" and np.ptp(ld.mesh.bounds, axis=0)[0] == pytest.approx(1.0, rel=1e-5)


def test_export_step_from_cadquery_passthrough_and_small_mesh(make_req, tmp_path):
    req, d = make_req("cadquery", {}, {"script": "result = cq.Workplane('XY').box(10,10,10)"}, "cqx")
    c = run_op(req, d)
    req, d = make_req("export", {"mesh": out_path(c, "mesh"), "step": out_path(c, "step")}, {"formats": ["step", "stl"]}, "ex1")
    r = run_op(req, d)
    assert r["ok"], r
    assert b"ISO-10303" in Path(out_path(r, "step")).read_bytes()[:200]
    r = call(make_req, tmp_path, "export", cube(10), {"formats": ["step"], "units": "mm"}, name="ex2")
    assert r["ok"], r
    import cadquery as cq
    assert cq.importers.importStep(out_path(r, "step")).val().Volume() == pytest.approx(1000, rel=1e-3)


def test_export_bad_format(make_req, tmp_path):
    r = call(make_req, tmp_path, "export", cube(), {"formats": ["dwg"]}, name="exbad")
    assert r["ok"] is False and r["error"]["code"] == "bad_input"


# ----------------------------------------------------------------- preview / thickness map
def test_preview_raster(make_req, tmp_path):
    from PIL import Image
    r = call(make_req, tmp_path, "preview_raster", trimesh.creation.icosphere(3, 10), {"size": 128})
    assert r["ok"], r
    names = [o["name"] for o in r["outputs"]]
    assert names[0] == "contact" and set(names[1:]) == {"front", "back", "left", "right", "top", "iso"}
    im = np.asarray(Image.open(out_path(r, "front")))
    assert im.shape == (128, 128, 3)
    bg = im[2, 2]
    inner = im[64, 64]
    assert not np.array_equal(bg, inner)  # object drawn in the middle, background in the corner
    covered = (im != bg).any(-1).mean()
    assert 0.15 < covered < 0.3  # sphere radius 10 in a frame sized for its bbox diagonal (pi*(0.46*10/17.3)^2 = 0.22)
    assert Image.open(out_path(r, "contact")).size[0] > 128 * 3
    # deterministic
    r2 = call(make_req, tmp_path, "preview_raster", trimesh.creation.icosphere(3, 10), {"size": 128}, name="pr2")
    assert open(out_path(r, "front"), "rb").read() == open(out_path(r2, "front"), "rb").read()


def test_thickness_map(make_req, tmp_path):
    from PIL import Image
    r = call(make_req, tmp_path, "thickness_map", hollow_box(20, 2.0), {"threshold_mm": 3.0, "units": "mm"})
    assert r["ok"], r
    stats = json.loads(Path(out_path(r, "stats")).read_text())
    assert stats["min_mm"] == pytest.approx(2.0, abs=0.15) and stats["below_threshold_pct"] > 60  # samples in the 2 mm rim of each face see a thick corner
    assert Image.open(out_path(r, "heatmap")).size[0] > 100
    c = trimesh.load(out_path(r, "mesh"), process=False)
    assert c.visual.vertex_colors.shape[0] == len(c.vertices)
    r = call(make_req, tmp_path, "thickness_map", open_box(), {"units": "mm"}, name="tm_open")
    assert r["ok"] is False and r["error"]["code"] == "bad_input"


# ----------------------------------------------------------------- adapter plumbing
def test_adapter_health_script_and_unknown_op(make_req, tmp_path):
    req, d = make_req("health", {}, {}, "h")
    r = run_op(req, d)
    assert r["ok"], r
    assert r["versions"]["trimesh"] != "not installed" and r["versions"]["manifold3d"] != "not installed"
    assert r["metrics"]["libs"]["coacd"] == "ok"
    req, d = make_req("frobnicate", {}, {}, "unk")
    r = run_op(req, d)
    assert r["ok"] is False and r["error"]["code"] == "bad_input"
    # script op: runs with hx.inputs/args/out_dir, declared outputs checked
    sc = tmp_path / "s.py"
    sc.write_text("import hx, trimesh\nm = trimesh.creation.box(extents=[hx.args['s']]*3)\n"
                  "m.export(hx.out_dir + '/box.stl')\n")
    req, d = make_req("script", {}, {}, "scr")
    req.update(script=str(sc), args={"s": 7}, declared_outputs=["box.stl"])
    r = run_op(req, d)
    assert r["ok"], r
    assert trimesh.load(r["outputs"][0]["path"]).volume == pytest.approx(343)
    req, d = make_req("script", {}, {}, "scr2")
    req.update(script=str(sc), args={"s": 7}, declared_outputs=["missing.stl"])
    r = run_op(req, d)
    assert r["ok"] is False and r["error"]["code"] == "outputs_missing"
    sc.write_text("raise RuntimeError('boom')\n")
    req, d = make_req("script", {}, {}, "scr3")
    req.update(script=str(sc), args={}, declared_outputs=[])
    r = run_op(req, d)
    assert r["ok"] is False and r["error"]["code"] == "script_error" and "boom" in r["error"]["message"]


def test_missing_input_is_bad_input(make_req):
    req, d = make_req("validate", {}, {}, "noin")
    r = run_op(req, d)
    assert r["ok"] is False and r["error"]["code"] == "bad_input"


def test_progress_lines_are_valid(make_req, tmp_path):
    r = call(make_req, tmp_path, "preview_raster", cube(), {"size": 64}, name="prog")
    lines = [l for l in r["_stdout"].splitlines() if l.startswith("@@hx ")]
    assert lines and all(0 <= json.loads(l[5:])["progress"] <= 1 for l in lines)


def test_engine_json_and_param_schemas():
    eng = json.loads((GEO / "engine.json").read_text())
    schema_ok("engine", eng)
    assert eng["id"] == "geometry"
    for op, spec in eng["ops"].items():
        ps = spec.get("params_schema")
        if ps:
            doc = json.loads((GEO / ps).read_text())
            Draft202012Validator.check_schema(doc)
    for need in ("validate", "repair", "boolean", "transform", "scale_to", "decimate", "lods", "collision", "cadquery",
                 "heightmap_to_solid", "normal_from_height", "export", "preview_raster", "thickness_map"):
        assert need in eng["ops"]
    # every op the adapter dispatches is declared in engine.json
    import adapter
    assert set(adapter.OPS) == set(eng["ops"])


def test_params_validate_against_schema():
    ok = json.loads((GEO / "ops/scale_to.schema.json").read_text())
    Draft202012Validator(ok).validate({"size_mm": 80, "units": "mm"})
    with pytest.raises(Exception):
        Draft202012Validator(ok).validate({"units": "mm"})


def test_wall_thickness_solid_sphere_not_biased_by_voxel_boundary(make_req, tmp_path):
    # regression: the voxel cross-check once reported ~one voxel for every curved surface
    rep = report_of(call(make_req, tmp_path, "validate", trimesh.creation.icosphere(4, 10.0), {"units": "mm"}, name="sph"))
    assert rep["wall_thickness"]["min_mm"] == pytest.approx(20.0, abs=1.0)
    assert rep["geometry"]["volume_mm3"] == pytest.approx(4 / 3 * np.pi * 1000, rel=0.02)


# ----------------------------------------------------------------- WP6: UV-preserving decimation, export gate
def _textured_sphere():
    from PIL import Image
    g = trimesh.creation.uv_sphere(radius=5.0, count=[48, 48])
    uv = np.c_[(np.arctan2(g.vertices[:, 1], g.vertices[:, 0]) / (2 * np.pi)) % 1, g.vertices[:, 2] / 10 + 0.5]
    img = Image.fromarray((np.indices((32, 32)).sum(0) % 2 * 255).astype(np.uint8)).convert("RGB")
    g.visual = trimesh.visual.TextureVisuals(uv=uv, image=img)
    return g, uv


@pytest.mark.parametrize("op", ["decimate", "lods"])
def test_auto_backend_keeps_uvs_and_texture_without_meshopt(make_req, tmp_path, op):
    """The Windows path (no meshoptimizer wheel): UV meshes go through pymeshlab's texture-aware quadric."""
    g, uv = _textured_sphere()
    params = {"ratio": 0.25, "units": "mm"} if op == "decimate" else {"ratios": [1, 0.5, 0.25], "units": "mm"}
    r = call(make_req, tmp_path, op, g, params, fmt="glb", name="tex_" + op)
    assert r["ok"], r["error"]
    last = r["outputs"][-1]
    assert "texture-aware" in last["meta"]["backend"] and not r["warnings"]
    m = trimesh.load(last["path"], process=False, force="mesh")
    assert len(m.faces) <= 0.3 * len(g.faces)
    assert m.visual.uv is not None and len(m.visual.uv) == len(m.vertices)
    assert getattr(m.visual.material, "baseColorTexture", None) is not None      # the texture travelled along
    from scipy.spatial import cKDTree
    _, i = cKDTree(g.vertices).query(m.vertices)
    du = np.abs(m.visual.uv - uv[i])
    du = np.minimum(du, 1 - du)                                                    # seam wrap
    assert np.median(du) < 0.01
    assert m.volume == pytest.approx(g.volume, rel=0.05)


def _report(tmp_path, passed, name="rep"):
    rep = {"schema": "harness.validation/1", "profile": "print.fdm_0.4", "pass": passed,
           "checks": [{"id": "watertight", "pass": True}, {"id": "min_wall", "pass": bool(passed), "detail": "0.6 < 1.2 mm"}]}
    p = tmp_path / ("%s.json" % name)
    p.write_text(json.dumps(rep))
    return p


def test_export_require_pass_refuses_and_writes_nothing(make_req, tmp_path):
    r = call(make_req, tmp_path, "export", cube(10), {"formats": ["stl", "3mf"], "units": "mm", "require_pass": True},
             inputs={"report": _report(tmp_path, False)}, name="gate_no")
    assert r["ok"] is False and r["error"]["code"] == "bad_input"
    assert "export refused" in r["error"]["message"] and "min_wall (0.6 < 1.2 mm)" in r["error"]["message"]
    assert not list((tmp_path / "step_gate_no" / "outputs").glob("*"))
    r = call(make_req, tmp_path, "export", cube(10), {"formats": ["stl"], "units": "mm", "require_pass": True},
             name="gate_none")
    assert r["ok"] is False and "needs input `report`" in r["error"]["message"]


def test_export_gate_passes_or_marks_unvalidated(make_req, tmp_path):
    r = call(make_req, tmp_path, "export", cube(10), {"formats": ["stl"], "units": "mm", "require_pass": True},
             inputs={"report": _report(tmp_path, True, "ok")}, name="gate_ok")
    assert r["ok"], r["error"]
    assert r["outputs"][0]["meta"]["validated"] is True and r["metrics"]["validated"] is True
    r = call(make_req, tmp_path, "export", cube(10), {"formats": ["stl", "3mf"], "units": "mm"},
             inputs={"report": _report(tmp_path, False, "bad")}, name="gate_forced")
    assert r["ok"], r["error"]
    assert all(o["meta"]["validated"] is False for o in r["outputs"]) and r["warnings"]
