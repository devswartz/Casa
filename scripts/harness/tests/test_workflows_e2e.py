"""WP6 end-to-end: every production workflow through a real harnessd with the real geometry and blender engines.

Needs (skipped, not passed, when missing):
- the geometry engine's dev venv: engines/geometry/.venv (``cd engines/geometry && uv sync --frozen --extra meshopt``),
- an unpacked Blender 5.2.1 ($HX_BLENDER, default /home/agent/harness-dev/blender/blender).

One daemon serves the whole module. Blender is installed through a real install job (engines/blender/install.py:
sha256 check, tar unpack, --version, installed.json, then the daemon's health step). The archive is a small
generated tar.xz whose ``blender`` launcher execs the dev Blender (unpacking the real 1.2 GB tarball per run
does not fit CT105's disk); set HX_E2E_REAL_ARCHIVE=<tarball> to install the real one instead, geometry through an installed.json pointing at its dev venv (its install.py belongs to
the bootstrap worker). All fixture inputs are generated here (stdlib only): a noisy subdivided sphere as the
"high-poly" mesh, a thin plate that must fail the FDM wall check, an open mesh to repair, a 16-bit-free grey PNG
heightmap, a CadQuery bracket, and a T-pose mannequin made by a Blender script job.

Run: ``timeout 1800 .venv/bin/python -m pytest -q tests/test_workflows_e2e.py`` (about 10-15 min on CT105).
"""
import hashlib
import json
import math
import os
import struct
import subprocess
import time
import zipfile
import zlib
from pathlib import Path

import pytest

from conftest import Harness, assert_valid

ROOT = Path(__file__).resolve().parent.parent
GEO_PY = ROOT / "engines" / "geometry" / ".venv" / "bin" / "python"
DEV_BLENDER = os.environ.get("HX_BLENDER", "/home/agent/harness-dev/blender/blender")
REAL_ARCHIVE = os.environ.get("HX_E2E_REAL_ARCHIVE")
ARCHIVE_URL = "https://download.blender.org/release/Blender5.2/blender-5.2.1-linux-x64.tar.xz"

pytestmark = pytest.mark.skipif(not GEO_PY.is_file() or not os.path.isfile(DEV_BLENDER),
                                reason="needs engines/geometry/.venv and a Blender 5.2.1 binary")


def blender_archive(d):
    """-> (path, sha256): the real tarball, or a stub tar.xz with blender-5.2.1-linux-x64/blender -> dev Blender."""
    if REAL_ARCHIVE:
        return REAL_ARCHIVE, hashlib.sha256(Path(REAL_ARCHIVE).read_bytes()).hexdigest()
    import io
    import tarfile
    launcher = ("#!/bin/sh\nexec %s \"$@\"\n" % DEV_BLENDER).encode()
    p = Path(d) / "blender-5.2.1-linux-x64.tar.xz"
    with tarfile.open(p, "w:xz") as t:
        ti = tarfile.TarInfo("blender-5.2.1-linux-x64/blender")
        ti.size, ti.mode = len(launcher), 0o755
        t.addfile(ti, io.BytesIO(launcher))
    return str(p), hashlib.sha256(p.read_bytes()).hexdigest()

TIMINGS = {}


# ------------------------------------------------------------------ fixture meshes (stdlib)
def icosphere(subdiv, radius=1.0, noise=0.0):
    t = (1 + 5 ** 0.5) / 2
    v = [(-1, t, 0), (1, t, 0), (-1, -t, 0), (1, -t, 0), (0, -1, t), (0, 1, t), (0, -1, -t), (0, 1, -t),
         (t, 0, -1), (t, 0, 1), (-t, 0, -1), (-t, 0, 1)]
    f = [(0, 11, 5), (0, 5, 1), (0, 1, 7), (0, 7, 10), (0, 10, 11), (1, 5, 9), (5, 11, 4), (11, 10, 2), (10, 7, 6),
         (7, 1, 8), (3, 9, 4), (3, 4, 2), (3, 2, 6), (3, 6, 8), (3, 8, 9), (4, 9, 5), (2, 4, 11), (6, 2, 10),
         (8, 6, 7), (9, 8, 1)]
    norm = lambda p: tuple(c / math.sqrt(sum(x * x for x in p)) for c in p)
    v = [norm(p) for p in v]
    for _ in range(subdiv):
        cache, nf = {}, []

        def mid(a, b):
            k = (min(a, b), max(a, b))
            if k not in cache:
                v.append(norm(tuple((v[a][i] + v[b][i]) / 2 for i in range(3))))
                cache[k] = len(v) - 1
            return cache[k]
        for a, b, c in f:
            ab, bc, ca = mid(a, b), mid(b, c), mid(c, a)
            nf += [(a, ab, ca), (b, bc, ab), (c, ca, bc), (ab, bc, ca)]
        f = nf
    if noise:
        v = [tuple(c * (1 + noise * math.sin(7 * p[0]) * math.sin(9 * p[1]) * math.sin(8 * p[2])) for c in p) for p in v]
    return [tuple(c * radius for c in p) for p in v], f


def box(sx, sy, sz):
    v = [(x * sx, y * sy, z * sz) for x in (0, 1) for y in (0, 1) for z in (0, 1)]
    f = [(0, 1, 3), (0, 3, 2), (4, 6, 7), (4, 7, 5), (0, 4, 5), (0, 5, 1), (2, 3, 7), (2, 7, 6), (0, 2, 6), (0, 6, 4),
         (1, 5, 7), (1, 7, 3)]
    return v, f


def obj_bytes(verts, faces):
    lines = ["v %.6f %.6f %.6f" % p for p in verts] + ["f %d %d %d" % (a + 1, b + 1, c + 1) for a, b, c in faces]
    return ("\n".join(lines) + "\n").encode()


def png_gray(w, h, fn):
    rows = b"".join(b"\x00" + bytes(max(0, min(255, int(fn(x, y)))) for x in range(w)) for y in range(h))

    def chunk(t, d):
        return struct.pack(">I", len(d)) + t + d + struct.pack(">I", zlib.crc32(t + d) & 0xFFFFFFFF)
    return (b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", w, h, 8, 0, 0, 0, 0))
            + chunk(b"IDAT", zlib.compress(rows)) + chunk(b"IEND", b""))


BRACKET = """
import cadquery as cq
p = PARAMS
base = cq.Workplane("XY").box(p["L"], p["W"], p["T"], centered=(True, True, False))
wall = cq.Workplane("XY").box(p["T"], p["W"], p["H"], centered=(False, True, False)).translate((p["L"] / 2 - p["T"], 0, 0))
result = base.union(wall).faces(">Z[-2]").workplane().pushPoints([(-p["L"] / 4, 0)]).hole(p["hole"])
result = result.edges("|Y and <X").fillet(1.0)
"""
BRACKET_VARS = {"L": 60.0, "W": 30.0, "T": 4.0, "H": 40.0, "hole": 6.0}

MANNEQUIN = '''
import bpy, hx
def box(loc, size): bpy.ops.mesh.primitive_cube_add(location=loc, scale=size)
box((0,0,1.1),(0.22,0.12,0.35)); box((0,0,1.65),(0.1,0.1,0.12))
box((-0.12,0,0.45),(0.08,0.08,0.45)); box((0.12,0,0.45),(0.08,0.08,0.45))
box((-0.65,0,1.35),(0.45,0.06,0.06)); box((0.65,0,1.35),(0.45,0.06,0.06))
bpy.ops.object.select_all(action="SELECT"); bpy.ops.object.join()
bpy.context.object.data.remesh_voxel_size = 0.02; bpy.ops.object.voxel_remesh()
bpy.ops.object.modifier_add(type="SUBSURF"); bpy.context.object.modifiers[-1].levels = 1
bpy.ops.export_scene.gltf(filepath=hx.out_dir + "/man.glb", export_format="GLB")
'''


# ------------------------------------------------------------------ readers (stdlib)
def stl_bbox(path):
    data = Path(path).read_bytes()
    n = struct.unpack("<I", data[80:84])[0]
    assert len(data) == 84 + 50 * n, "not a binary STL"
    lo, hi = [1e30] * 3, [-1e30] * 3
    for i in range(n):
        vals = struct.unpack("<12f", data[84 + 50 * i: 84 + 50 * i + 48])
        for k in range(3):
            pts = vals[3 + k::3]
            lo[k], hi[k] = min(lo[k], *pts), max(hi[k], *pts)
    return n, [hi[k] - lo[k] for k in range(3)]


def threemf_info(path):
    import re
    with zipfile.ZipFile(path) as z:
        name = next(n for n in z.namelist() if n.endswith(".model"))
        xml = z.read(name).decode()
    unit = re.search(r'<model[^>]*\sunit="([a-z]+)"', xml).group(1)
    xs = [tuple(float(m.group(i)) for i in (1, 2, 3))
          for m in re.finditer(r'<vertex x="([-0-9.e+]+)" y="([-0-9.e+]+)" z="([-0-9.e+]+)"', xml)]
    return unit, [max(p[k] for p in xs) - min(p[k] for p in xs) for k in range(3)]


def glb_json(path):
    with open(path, "rb") as f:
        assert f.read(4) == b"glTF"
        f.read(8)
        n, _ = struct.unpack("<II", f.read(8))
        return json.loads(f.read(n))


TRIMESH_PROBE = r'''
import json, sys, trimesh
s = trimesh.load(sys.argv[1])
out = {}
for node in s.graph.nodes_geometry:
    _, g = s.graph[node]
    m = s.geometry[g]
    mat = getattr(m.visual, "material", None)
    out[node] = {"tris": int(len(m.faces)), "uv": getattr(m.visual, "uv", None) is not None,
                 "base_tex": getattr(mat, "baseColorTexture", None) is not None,
                 "normal_tex": getattr(mat, "normalTexture", None) is not None}
print(json.dumps(out))
'''


def trimesh_nodes(path):
    r = subprocess.run([str(GEO_PY), "-c", TRIMESH_PROBE, str(path)], capture_output=True, text=True, timeout=300)
    assert r.returncode == 0, r.stderr[-2000:]
    return json.loads(r.stdout.strip().splitlines()[-1])


# ------------------------------------------------------------------ the daemon
class E2E:
    def __init__(self, root):
        self.h = Harness(root, {"cpu_slots": 2, "health_at_startup": False})
        self.c = self.h.c
        self.jobs = {}

    @property
    def jobs_dir(self):
        return Path(self.h.d.cfg.jobs_dir)

    def upload(self, name, payload):
        s, u = self.c.post("/v1/uploads", {"name": name, "bytes": len(payload)})
        assert s == 201, u
        s, r = self.c.req("PUT", "/v1/uploads/%s?offset=0" % u["upload"], raw=payload,
                          headers={"Content-Type": "application/octet-stream"})
        assert s == 200, r
        s, r = self.c.post("/v1/uploads/%s/finish" % u["upload"], {"sha256": hashlib.sha256(payload).hexdigest()})
        assert s == 200, r
        return {"upload": u["upload"]}

    def submit(self, key, workflow, params, inputs=None):
        t0 = time.time()
        s, j = self.c.submit(workflow=workflow, params=params, inputs=inputs or {}, title=key, project="WP6 e2e")
        assert s == 201, j
        self.jobs[key] = (j["id"], t0)
        return j["id"]

    def wait(self, key, timeout=1500):
        jid, t0 = self.jobs[key]
        j = self.c.wait(jid, states=("done", "failed", "cancelled", "interrupted"), timeout=timeout)
        TIMINGS.setdefault(key, round(sum(
            (json.loads((self.jobs_dir / jid / "manifest.json").read_text()).get("steps") and
             [s["timings_s"]["run"] for s in json.loads((self.jobs_dir / jid / "manifest.json").read_text())["steps"]]) or [0]), 1))
        assert_valid("job", j)
        s, man = self.c.get("/v1/jobs/%s/manifest" % jid)
        assert s == 200
        assert_valid("manifest", man)
        return j, man

    def path(self, jid, rel):
        return self.jobs_dir / jid / rel

    def final(self, j, name):
        o = next((o for o in j["outputs"] if o["name"] == name), None)
        assert o, "no final %s in %s" % (name, [o["name"] for o in j["outputs"]])
        p = self.path(j["id"], o["path"])
        assert p.is_file() and p.stat().st_size > 0
        return p, o

    def step(self, j, name):
        st = next(s for s in j["steps"] if s["name"] == name)
        resp = self.path(j["id"], "steps/%03d-%s/response.json" % (st["n"], st["name"]))
        return st, (json.loads(resp.read_text()) if resp.is_file() else None)


BACKENDS_OK = {"pymeshlab": {"status": "ok", "reason": None, "missing_filters": [],
                             "runtime_plugins": ["filter_clean", "filter_meshing", "filter_select", "io_base"]},
               "fast_simplification": {"status": "ok", "reason": None}}
BACKENDS_BLOCKED = {"pymeshlab": {"status": "blocked", "reason": "PyMeshLab plugins blocked by Windows App Control (test)",
                                  "missing_filters": [], "safe_plugins": []},
                    "fast_simplification": {"status": "ok", "reason": None}}


@pytest.fixture(scope="module")
def e2e(tmp_path_factory):
    old = os.environ.get("HX_BLENDER_EEVEE")
    os.environ["HX_BLENDER_EEVEE"] = "0"     # CT105 has no /dev/dri: software Eevee is 2x slower than Cycles here
    root = tmp_path_factory.mktemp("wp6") / "root"
    os.makedirs(root / "engines" / "geometry", exist_ok=True)
    lock = hashlib.sha256((ROOT / "engines" / "geometry" / "uv.lock").read_bytes()).hexdigest()
    # the probe record install.py writes on a PC where PyMeshLab works: the main runs cover the PyMeshLab path
    # (the degraded path is test_repair_validate_degraded_without_pymeshlab, below)
    (root / "engines" / "geometry" / "installed.json").write_text(json.dumps(
        {"engine": "geometry", "python": str(GEO_PY), "lock_sha256": lock, "backends": BACKENDS_OK}))
    E = E2E(root)
    # Blender: a real install job (install.py + the daemon's health step) from the local archive
    t0 = time.time()
    archive, sha = blender_archive(root.parent)
    E.archive_sha = sha
    s, j = E.c.post("/v1/jobs", {"owner": "admin", "saved_by": "test", "project": "Tests", "kind": "install",
                                 "params": {"engine": "blender", "archive": archive, "sha256": sha, "url": ARCHIVE_URL}})
    assert s == 201, j
    E.install_job = E.c.wait(j["id"], states=("done", "failed"), timeout=900)
    TIMINGS["install blender"] = round(time.time() - t0, 1)
    if E.install_job["state"] == "done":
        submit_all(E)
    yield E
    E.h.stop()
    import shutil
    shutil.rmtree(Path(E.h.d.cfg.engines_dir) / "blender", ignore_errors=True)   # the unpacked build (real archive: 1.2 GB)
    if old is None:
        os.environ.pop("HX_BLENDER_EEVEE", None)
    else:
        os.environ["HX_BLENDER_EEVEE"] = old
    print("\nWP6 e2e step-run seconds per job:", json.dumps(TIMINGS, indent=1))


def submit_all(E):
    """Everything is queued at once: CPU steps run 2 at a time, GPU (Blender render/bake) steps one at a time."""
    hv, hf = icosphere(4, 1.0, noise=0.06)                       # 5120 tris, closed: prints fine at 40 mm
    E.submit("print_ok", "print.prepare", {"size_mm": 40.0, "units": "mm"}, {"mesh": E.upload("blob.obj", obj_bytes(hv, hf))})
    pv, pf = box(30.0, 20.0, 0.6)                                 # 0.6 mm plate: fails FDM min wall 1.2 mm
    plate = E.upload("plate.obj", obj_bytes(pv, pf))
    E.submit("print_refused", "print.prepare", {"size_mm": 30.0}, {"mesh": plate})
    E.submit("print_forced", "print.prepare", {"size_mm": 30.0, "allow_invalid": True},
             {"mesh": E.upload("plate.obj", obj_bytes(pv, pf))})
    rv, rf = box(30.0, 20.0, 1.0)                                 # 1.0 mm plate: fails FDM, passes resin (0.6 mm)
    E.submit("print_resin", "print.prepare", {"size_mm": 30.0, "profile": "print.resin"},
             {"mesh": E.upload("plate1.obj", obj_bytes(rv, rf))})
    E.submit("from_cad", "print.from_cad", {"script": BRACKET, "vars": BRACKET_VARS})
    E.submit("cad_part", "cad.part", {"script": BRACKET, "vars": BRACKET_VARS})
    img = png_gray(128, 96, lambda x, y: 127 + 120 * math.sin(x / 9.0) * math.cos(y / 7.0))
    E.submit("relief", "3d.relief_from_image", {"width_mm": 80.0, "relief_mm": 2.0, "base_mm": 1.6, "max_res": 128},
             {"image": E.upload("height.png", img)})
    ov, of = icosphere(3, 10.0)
    of = of[:-6]                                                  # punch a hole: repair must close it
    E.submit("repair", "3d.repair_validate", {"units": "mm"}, {"mesh": E.upload("open.obj", obj_bytes(ov, of))})
    gv, gf = icosphere(5, 0.5, noise=0.08)                        # 20480-tri "high poly"
    E.submit("game_asset", "game.asset", {"target_tris": 2000, "texture_px": 512, "bake_samples": 4},
             {"mesh": E.upload("high.obj", obj_bytes(gv, gf))})
    s, j = E.c.submit([{"name": "mannequin", "engine": "blender", "op": "script", "code": MANNEQUIN,
                        "outputs": ["man.glb"], "gpu": False}], title="mannequin fixture")
    assert s == 201, j
    E.jobs["mannequin"] = (j["id"], time.time())


# ------------------------------------------------------------------ tests
def test_blender_installs_through_an_install_job(e2e):
    j = e2e.install_job
    assert j["state"] == "done", j.get("error")
    info = json.loads((Path(e2e.h.d.cfg.engines_dir) / "blender" / "installed.json").read_text())
    assert info["blender"].endswith("blender-5.2.1-linux-x64/blender") and info["lock_sha256"] == e2e.archive_sha
    assert info["source"]["from"] == "local file"
    assert info["blender_version"].startswith("Blender 5.2.1") and info["health"]["ok"] is True
    assert [s["name"] for s in j["steps"]] == ["install", "health"]


def test_print_prepare_passes_and_exports_stl_3mf_in_mm(e2e):
    j, man = e2e.wait("print_ok")
    assert j["state"] == "done", j["error"]
    rep = json.loads(e2e.final(j, "report")[0].read_text())
    assert_valid("validation", rep)
    assert rep["profile"] == "print.fdm_0.4" and rep["pass"] is True and rep["units"]["assumed"] is False
    assert j["validation"] == "validation/validate.json"            # daemon recognises validation/json now
    n, dims = stl_bbox(e2e.final(j, "stl")[0])
    assert n >= 5000 and max(dims) == pytest.approx(40.0, abs=0.05)
    unit, dims3 = threemf_info(e2e.final(j, "3mf")[0])
    assert unit == "millimeter" and max(dims3) == pytest.approx(40.0, abs=0.05)
    _, exp = e2e.step(j, "export")
    assert all(o["meta"]["validated"] is True for o in exp["outputs"])
    stats = json.loads(e2e.final(j, "stats")[0].read_text())
    assert stats["min_mm"] > 1.2
    assert "previews/contact.png" in j["previews"] and "previews/thickness_iso.png" in j["previews"]
    assert {s["name"]: s["state"] for s in j["steps"]} == {n: "done" for n in
                                                            ("repair", "scale", "validate", "thickness", "preview", "export")}


def test_print_prepare_refuses_a_failed_profile(e2e):
    j, man = e2e.wait("print_refused")
    assert j["state"] == "failed" and j["error"]["code"] == "bad_input" and j["error"]["step"] == 6
    assert "export refused" in j["error"]["message"] and "min_wall" in j["error"]["message"]
    rep = json.loads(e2e.final(j, "report")[0].read_text())
    assert rep["pass"] is False
    assert not any(o["name"] in ("stl", "3mf") for o in j["outputs"])
    assert not list(e2e.path(j["id"], "steps/006-export/outputs").glob("*"))   # nothing written
    assert "previews/contact.png" in j["previews"]                                 # previews still made


def test_print_prepare_allow_invalid_marks_outputs_unvalidated(e2e):
    j, _ = e2e.wait("print_forced")
    assert j["state"] == "done", j["error"]
    _, exp = e2e.step(j, "export")
    assert all(o["meta"]["validated"] is False for o in exp["outputs"]) and exp["warnings"]
    n, dims = stl_bbox(e2e.final(j, "stl")[0])
    assert sorted(round(d, 2) for d in dims) == [0.6, 20.0, 30.0]


def test_print_prepare_resin_profile_passes_a_1mm_plate(e2e):
    j, _ = e2e.wait("print_resin")
    rep = json.loads(e2e.final(j, "report")[0].read_text())
    assert rep["profile"] == "print.resin" and rep["wall_thickness"]["threshold_mm"] == 0.6
    assert j["state"] == "done", (j["error"], [c for c in rep["checks"] if not c["pass"]])


def test_print_from_cad_bracket(e2e):
    j, _ = e2e.wait("from_cad")
    assert j["state"] == "done", j["error"]
    step_p, _ = e2e.final(j, "step")
    assert step_p.read_bytes().startswith(b"ISO-10303-21")
    n, dims = stl_bbox(e2e.final(j, "stl")[0])
    assert [round(d, 1) for d in dims] == [60.0, 30.0, 40.0]
    unit, dims3 = threemf_info(e2e.final(j, "3mf")[0])
    assert unit == "millimeter" and [round(d, 1) for d in dims3] == [60.0, 30.0, 40.0]
    rep = json.loads(e2e.final(j, "report")[0].read_text())
    assert rep["pass"] is True and rep["topology"]["watertight"] and rep["counts"]["components"] == 1


def test_cad_part_bracket(e2e):
    j, _ = e2e.wait("cad_part")
    assert j["state"] == "done", j["error"]
    names = {o["name"] for o in j["outputs"]}
    assert {"step", "stl", "3mf", "report", "contact"} <= names
    rep = json.loads(e2e.final(j, "report")[0].read_text())
    assert_valid("validation", rep)
    assert rep["geometry"]["bbox_mm"] == pytest.approx([60, 30, 40], abs=0.05)
    # volume: base 60x30x4 + wall 4x30x36 - hole pi*3^2*4 - fillet corner ~ (1-pi/4)*1*30
    assert rep["geometry"]["volume_mm3"] == pytest.approx(7200 + 4320 - math.pi * 9 * 4 - (1 - math.pi / 4) * 30, rel=0.01)


def test_relief_from_image(e2e):
    j, _ = e2e.wait("relief")
    assert j["state"] == "done", j["error"]
    n, dims = stl_bbox(e2e.final(j, "stl")[0])
    assert dims[0] == pytest.approx(80.0, abs=0.01) and dims[1] == pytest.approx(80.0 * 95 / 127, abs=0.01)
    assert 1.6 < dims[2] <= 3.6 + 1e-6
    rep = json.loads(e2e.final(j, "report")[0].read_text())
    assert rep["pass"] is True and rep["topology"]["watertight"]


def test_repair_validate_closes_a_hole(e2e):
    j, _ = e2e.wait("repair")
    assert j["state"] == "done", j["error"]
    rep = json.loads(e2e.final(j, "report")[0].read_text())
    assert rep["profile"] == "generic" and rep["pass"] is None
    assert rep["topology"]["watertight"] and rep["topology"]["boundary_edges"] == 0
    _, rr = e2e.step(j, "repair")
    assert rr["ok"]
    assert "pymeshlab" in rr["metrics"]["backend"], rr["metrics"]["backend"]     # installed.json says ok: the PyMeshLab path
    assert "previews/contact.png" in j["previews"]


def test_game_asset_glb_with_textures_lods_and_collision(e2e):
    j, man = e2e.wait("game_asset", timeout=1800)
    assert j["state"] == "done", j["error"]
    glb, _ = e2e.final(j, "mesh")
    g = glb_json(glb)
    names = [n.get("name") for n in g["nodes"]]
    lods = ["asset_LOD%d" % i for i in range(4)]
    assert all(n in names for n in lods), names
    assert any(n.startswith("UCX_asset_") and n != "UCX_asset_hull" for n in names) and "UCX_asset_hull" in names
    assert len(g["images"]) >= 3 and g["materials"]
    root = next(n for n in g["nodes"] if n.get("name") == "asset")
    assert root["extras"]["hx_lods"] == lods
    # reload with trimesh (an independent reader): textures on every LOD, triangles go down, collision untextured
    nodes = trimesh_nodes(glb)
    tris = [nodes[n]["tris"] for n in lods]
    assert tris[0] <= 2000 * 1.1 and tris == sorted(tris, reverse=True) and tris[3] < tris[0] / 4
    assert all(nodes[n]["uv"] and nodes[n]["base_tex"] and nodes[n]["normal_tex"] for n in lods)
    assert all(not v["base_tex"] for k, v in nodes.items() if k.startswith("UCX_"))
    # separate LOD files from geometry keep UVs (texture-aware decimation)
    lod3 = trimesh_nodes(e2e.final(j, "lod3")[0])
    assert all(v["uv"] for v in lod3.values())
    rep = json.loads(e2e.final(j, "report")[0].read_text())
    assert_valid("validation", rep)
    assert rep["profile"] == "game.prop" and rep["uv"]["present"] and rep["pass"] is True, \
        [c for c in rep["checks"] if not c["pass"]]
    _, bake = e2e.step(j, "bake")
    assert bake["metrics"]["bake"]["normal"]["relief_pct"] > 1        # the noise was baked into the normal map
    _, rt = e2e.step(j, "retopo")
    assert rt["metrics"]["retopo"]["method"] == "quadriflow"
    assert {"contact", "base_color", "normal", "orm"} <= {o["name"] for o in j["outputs"]}
    assert any(p.startswith("previews/uv_checker") for p in j["previews"])


def test_game_character_rigged_glb(e2e):
    mj, _ = e2e.wait("mannequin")
    assert mj["state"] == "done", mj["error"]
    man_glb = e2e.path(mj["id"], next(o["path"] for o in mj["outputs"] if o["path"].endswith("man.glb")))
    e2e.submit("game_character", "game.character", {"target_tris": 6000, "texture_px": 512, "bake_samples": 4},
               {"mesh": e2e.upload("man.glb", man_glb.read_bytes())})
    j, _ = e2e.wait("game_character", timeout=1800)
    assert j["state"] == "done", j["error"]
    g = glb_json(e2e.final(j, "mesh")[0])
    assert g["skins"] and len(g["skins"][0]["joints"]) > 20 and g["images"]
    _, rig = e2e.step(j, "rig")
    assert rig["metrics"]["rig"]["weight_coverage_pct"] > 90 and rig["metrics"]["rig"]["generated"]
    assert e2e.final(j, "blend")[0].stat().st_size > 0
    names = [n.get("name") for n in glb_json(e2e.final(j, "export_mesh")[0])["nodes"]]
    assert "character_LOD3" in names and any(n.startswith("UCX_character") for n in names)
    rep = json.loads(e2e.final(j, "report")[0].read_text())
    assert rep["profile"] == "game.character"


def test_repair_degraded_without_pymeshlab(tmp_path):
    """The fallback path: an installed.json whose probe says PyMeshLab is blocked (Windows App Control). The repair
    step must still finish and say which backend it used, instead of loading PyMeshLab. (Geometry only: no Blender.)"""
    root = tmp_path / "root"
    os.makedirs(root / "engines" / "geometry", exist_ok=True)
    lock = hashlib.sha256((ROOT / "engines" / "geometry" / "uv.lock").read_bytes()).hexdigest()
    (root / "engines" / "geometry" / "installed.json").write_text(json.dumps(
        {"engine": "geometry", "python": str(GEO_PY), "lock_sha256": lock, "backends": BACKENDS_BLOCKED}))
    E = E2E(root)
    try:
        ov, of = icosphere(3, 10.0)
        s, j = E.c.submit([{"name": "repair", "engine": "geometry", "op": "repair", "inputs": {"mesh": "input:mesh"},
                            "params": {"units": "mm", "close_holes": True}}],
                          inputs={"mesh": E.upload("open.obj", obj_bytes(ov, of[:-6]))}, title="degraded", project="WP6 e2e")
        assert s == 201, j
        j = E.c.wait(j["id"], states=("done", "failed", "cancelled", "interrupted"), timeout=300)
        assert j["state"] == "done", j.get("error")
        _, rr = E.step(j, "repair")
        assert rr["ok"], rr
        assert rr["metrics"]["backend"] == "trimesh+manifold3d", rr["metrics"]["backend"]
        assert any("pymeshlab unavailable" in w for w in rr["warnings"]), rr["warnings"]
    finally:
        E.h.stop()
