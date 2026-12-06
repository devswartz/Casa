import json
import os
import subprocess
import sys
from pathlib import Path

import numpy as np
import pytest
import trimesh

GEO = Path(__file__).resolve().parent.parent
HARNESS = GEO.parent.parent
sys.path.insert(0, str(GEO))
sys.path.insert(0, str(HARNESS / "engines" / "_common"))


# ----------------------------------------------------------------- fixture meshes (generated in-test)
def cube(size=10.0):
    return trimesh.creation.box(extents=[size] * 3)


def hollow_box(outer=20.0, wall=2.0):
    """Outer cube + inward-facing inner cube shell (a closed cavity): wall thickness is exactly `wall`."""
    o = trimesh.creation.box(extents=[outer] * 3)
    i = trimesh.creation.box(extents=[outer - 2 * wall] * 3)
    i.invert()
    return trimesh.util.concatenate([o, i])


def open_box():
    m = cube()
    m.update_faces(np.arange(len(m.faces)) != 3)  # drop one triangle -> a hole
    return m


def nonmanifold():
    """Three triangles sharing one edge (a 'book' with 3 pages)."""
    v = [[0, 0, 0], [1, 0, 0], [0.5, 1, 0], [0.5, -1, 0], [0.5, 0, 1]]
    return trimesh.Trimesh(v, [[0, 1, 2], [0, 1, 3], [0, 1, 4]], process=False)


def two_spheres(overlap=1.0):
    a = trimesh.creation.icosphere(3, 5.0)
    b = a.copy()
    b.apply_translation([overlap * 5.0, 0, 0])
    return trimesh.util.concatenate([a, b])


def uv_plane(overlapping=False):
    """Two quads side by side; with overlapping=True both map onto the same UV square."""
    v = np.array([[0, 0, 0], [1, 0, 0], [1, 1, 0], [0, 1, 0], [2, 0, 0], [3, 0, 0], [3, 1, 0], [2, 1, 0]], float) * 10
    f = [[0, 1, 2], [0, 2, 3], [4, 5, 6], [4, 6, 7]]
    q1 = np.array([[0, 0], [0.5, 0], [0.5, 0.5], [0, 0.5]])
    q2 = q1 if overlapping else q1 + [0.5, 0.5]
    m = trimesh.Trimesh(v, f, process=False)
    m.visual = trimesh.visual.TextureVisuals(uv=np.vstack([q1, q2]))
    return m


@pytest.fixture
def make_req(tmp_path):
    """Build a step-request dict + directories for an op."""
    def _mk(op, inputs=None, params=None, name="t"):
        d = tmp_path / ("step_" + name)
        out, prev, work = d / "outputs", d / "previews", tmp_path / "work"
        for x in (out, prev, work):
            x.mkdir(parents=True, exist_ok=True)
        req = {"schema": "harness.step-request/1", "job_id": "hj_20261206_143210_a3f9c1", "step": 1, "name": name,
               "engine": "geometry", "op": op, "params": params or {}, "seed": 1,
               "inputs": {k: str(v) for k, v in (inputs or {}).items()},
               "models": {}, "dirs": {"work": str(work), "out": str(out), "previews": str(prev)},
               "device": "cpu", "timeout_s": 300}
        return req, d
    return _mk


def run_op(req, d):
    """Run the adapter as a subprocess exactly like the daemon would; return the parsed response."""
    rp = d / "request.json"
    rp.write_text(json.dumps(req))
    env = {k: v for k, v in os.environ.items() if k != "PYTHONPATH"}
    env["PYTHONNOUSERSITE"] = "1"
    r = subprocess.run([sys.executable, "-I", str(GEO / "adapter.py"), str(rp)], cwd=req["dirs"]["work"], env=env,
                       capture_output=True, text=True, timeout=600)
    resp_path = d / "response.json"
    assert resp_path.exists(), "no response.json; rc=%s stderr=%s" % (r.returncode, r.stderr[-2000:])
    resp = json.loads(resp_path.read_text())
    resp["_rc"] = r.returncode
    resp["_stdout"] = r.stdout
    return resp


@pytest.fixture
def run(make_req):
    def _run(op, meshes=None, params=None, inputs=None, name="t"):
        ins = dict(inputs or {})
        req, d = make_req(op, ins, params, name)
        return req, d
    return _run


def save(mesh, path, fmt=None):
    from ops import _io
    _io.save_mesh(mesh, str(path), "mm")
    return path


def out_path(resp, name):
    return next(o["path"] for o in resp["outputs"] if o["name"] == name)
