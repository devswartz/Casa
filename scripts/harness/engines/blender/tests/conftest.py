"""Test helpers: drive the real Blender binary with a request.json, like harnessd does.

Blender location: $HX_BLENDER, else /home/agent/harness-dev/blender/blender (CT105 dev install), else PATH.
Tests are skipped (not passed) when no binary is found.
"""
import json
import math
import os
import shutil
import subprocess
import sys

import pytest

HERE = os.path.dirname(os.path.abspath(__file__))
ENGINE = os.path.dirname(HERE)
sys.path.insert(0, os.path.join(ENGINE, "..", "_common"))


def find_blender():
    for c in (os.environ.get("HX_BLENDER"), "/home/agent/harness-dev/blender/blender", shutil.which("blender")):
        if c and os.path.isfile(c):
            return c
    return None


BLENDER = find_blender()
needs_blender = pytest.mark.skipif(BLENDER is None, reason="no Blender binary (set HX_BLENDER)")


def run_op(tmp_path, op, params=None, inputs=None, extra=None, name=None, env=None, timeout=600):
    """Run one op; returns (response dict, request dict, CompletedProcess)."""
    step = tmp_path / (name or op)
    for d in ("work", "out", "previews"):
        (step / d).mkdir(parents=True, exist_ok=True)
    req = {"schema": "harness.step-request/1", "job_id": "hj_20261206_143210_a3f9c1", "step": 1,
           "name": name or op, "engine": "blender", "op": op, "params": params or {}, "seed": 7,
           "inputs": {k: str(v) if not isinstance(v, list) else [str(x) for x in v] for k, v in (inputs or {}).items()},
           "models": {}, "dirs": {"work": str(step / "work"), "out": str(step / "out"),
                                  "previews": str(step / "previews")},
           "timeout_s": 600}
    req.update(extra or {})
    rp = step / "request.json"
    rp.write_text(json.dumps(req))
    e = dict(os.environ, HOME=str(step / "work"), PYTHONNOUSERSITE="1")
    e.update(env or {})
    argv = [BLENDER, "-b", "--factory-startup", "--python-exit-code", "1", "--python",
            os.path.join(ENGINE, "adapter.py"), "--", str(rp)]
    p = subprocess.run(argv, capture_output=True, text=True, timeout=timeout, cwd=str(step / "work"), env=e)
    resp_path = step / "response.json"
    assert resp_path.is_file(), "no response.json (exit %s)\nSTDOUT:\n%s\nSTDERR:\n%s" % (p.returncode, p.stdout[-3000:], p.stderr[-3000:])
    return json.loads(resp_path.read_text()), req, p


def out_of(resp, name):
    for o in resp["outputs"]:
        if o["name"] == name:
            return o
    raise AssertionError("no output %r in %s" % (name, [o["name"] for o in resp["outputs"]]))


def png_size(path):
    with open(path, "rb") as f:
        head = f.read(24)
    assert head[:8] == b"\x89PNG\r\n\x1a\n", "not a PNG: %s" % path
    return int.from_bytes(head[16:20], "big"), int.from_bytes(head[20:24], "big")


# ---------------------------------------------------------------- fixture meshes (pure Python OBJ writers)
def icosphere(subdiv=0, radius=1.0, noise=0.0):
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
                m = norm(tuple((v[a][i] + v[b][i]) / 2 for i in range(3)))
                v.append(m)
                cache[k] = len(v) - 1
            return cache[k]
        for a, b, c in f:
            ab, bc, ca = mid(a, b), mid(b, c), mid(c, a)
            nf += [(a, ab, ca), (b, bc, ab), (c, ca, bc), (ab, bc, ca)]
        f = nf
    if noise:
        v = [tuple(c * (1 + noise * math.sin(7 * p[0]) * math.sin(9 * p[1]) * math.sin(8 * p[2])) for c in p) for p in v]
    return [tuple(c * radius for c in p) for p in v], f


def write_obj(path, verts, faces, uvs=None):
    with open(path, "w") as fh:
        for p in verts:
            fh.write("v %.6f %.6f %.6f\n" % p)
        for a, b, c in faces:
            fh.write("f %d %d %d\n" % (a + 1, b + 1, c + 1))
    return str(path)


@pytest.fixture(scope="session")
def sphere_obj(tmp_path_factory):
    d = tmp_path_factory.mktemp("fix")
    v, f = icosphere(3, 0.5)
    return write_obj(d / "sphere.obj", v, f)


@pytest.fixture(scope="session")
def high_low(tmp_path_factory):
    """High: lumpy sphere, 5120 tris. Low: plain sphere, 80 tris. Same size."""
    d = tmp_path_factory.mktemp("pair")
    hv, hf = icosphere(4, 0.5, noise=0.12)
    lv, lf = icosphere(1, 0.5)
    return write_obj(d / "high.obj", hv, hf), write_obj(d / "low.obj", lv, lf)


@pytest.fixture(scope="session")
def dense_obj(tmp_path_factory):
    d = tmp_path_factory.mktemp("dense")
    v, f = icosphere(5, 0.5, noise=0.05)
    return write_obj(d / "dense.obj", v, f), len(f)


def pytest_sessionstart(session):
    pass
