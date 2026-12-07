"""WP5 (3D generators) contract tests, CT105/Linux, no GPU, no torch:

    cd scripts/harness && timeout 600 .venv/bin/python -m pytest -q engines/hunyuan3d21/tests

engine.json / weights.json / workflow.json against the WP0 schemas, workflow wiring against every engine's
ops, params schemas and defaults, the install helper (sha-verified download, gated preconditions, uv.lock
wheel pins), and the adapter contract (response.json on every failure path)."""
import hashlib
import json
import os
import subprocess
import sys
from pathlib import Path

import pytest
from jsonschema import Draft202012Validator
from referencing import Registry, Resource

H = Path(__file__).resolve().parents[3]          # scripts/harness
ENG = H / "engines"
WF = H / "workflows"
LIB = ENG / "candidates" / "_lib"
sys.path.insert(0, str(LIB))
sys.path.insert(0, str(ENG / "_common"))

_schemas = {p.name: json.loads(p.read_text()) for p in (H / "schemas").glob("*.schema.json")}
REG = Registry().with_resources([(s["$id"], Resource.from_contents(s)) for s in _schemas.values()]
                                + [(n, Resource.from_contents(s)) for n, s in _schemas.items()])


def V(name):
    return Draft202012Validator(_schemas[name + ".schema.json"], registry=REG)


WP5_ENGINES = ["hunyuan3d21", "sf3d", "spar3d", "candidates/triposg", "candidates/hunyuan3d2mini"]
WP5_WORKFLOWS = ["3d.image_to_mesh.hunyuan21", "3d.texture.hunyuan21", "3d.image_to_mesh.triposg", "3d.image_to_asset",
                 "3d.image_to_asset.sf3d", "3d.image_to_asset.spar3d"]


def all_engines():
    out = {}
    for p in ENG.rglob("engine.json"):
        d = json.loads(p.read_text())
        out[d["id"]] = (d, p.parent)
    return out


@pytest.mark.parametrize("eid", WP5_ENGINES)
def test_engine_json_valid_and_complete(eid):
    d, edir = all_engines()[eid]
    errs = list(V("engine").iter_errors(d))
    assert not errs, [e.message for e in errs]
    assert (edir / d["runtime"]["lock"]).is_file()
    if not d["runtime"]["lock"].startswith(".."):   # 2mini runs in hunyuan3d21's venv
        assert d["runtime"]["path"].endswith(eid.replace("/", "\\") + "\\venv")
        assert (edir / "pyproject.toml").is_file()
    assert (edir / "install.py").is_file() and (edir / "adapter.py").is_file()
    assert "health" in d["ops"] and d["health"]["op"] == "health"
    for op, spec in d["ops"].items():
        if "params_schema" in spec:
            sch = json.loads((edir / spec["params_schema"]).read_text())
            Draft202012Validator.check_schema(sch)
            for k, v in sch["properties"].items():
                assert "default" in v, "%s %s.%s has no default" % (eid, op, k)
            if "low_vram" in spec:
                for k, v in spec["low_vram"]["params"].items():
                    assert k in sch["properties"], "%s %s low_vram param %s unknown" % (eid, op, k)


@pytest.mark.parametrize("eid", WP5_ENGINES)
def test_weights_json_is_models_json_shaped(eid):
    d, edir = all_engines()[eid]
    w = json.loads((edir / "weights.json").read_text())
    stripped = json.loads(json.dumps(w))
    for m in stripped["models"]:
        for f in m["files"]:
            f.pop("git_sha1", None)
    errs = list(V("models").iter_errors(stripped))
    assert not errs, [e.message for e in errs]
    ids = {m["id"] for m in w["models"]}
    assert set(d.get("models", [])) <= ids, set(d.get("models", [])) - ids
    for m in w["models"]:
        for f in m["files"]:
            assert f["sha256"] or f.get("git_sha1") or f["url"].startswith("https://"), f


@pytest.mark.parametrize("wid", WP5_WORKFLOWS)
def test_workflow_valid_and_wired(wid):
    files = list((WF / wid).glob("*.json"))
    assert files, wid
    engines = all_engines()
    for p in files:
        wf = json.loads(p.read_text())
        errs = list(V("workflow").iter_errors(wf))
        assert not errs, [e.message for e in errs]
        assert wf["id"] == wid and p.stem == wf["version"]
        props = wf["params_schema"]["properties"]
        names = set()
        for s in wf["steps"]:
            assert s["engine"] in engines, s["engine"]
            eng = engines[s["engine"]][0]
            assert s["op"] in eng["ops"], (s["engine"], s["op"])
            op = eng["ops"][s["op"]]
            for k, ref in s.get("inputs", {}).items():
                assert k in op["inputs"], "%s/%s has no input %s" % (s["engine"], s["op"], k)
                if ref.startswith("input:"):
                    assert ref[6:] in wf["inputs"]
                elif ref.startswith("step:"):
                    sname, out = ref[5:].split("/")
                    assert sname in names, "step %s used before it runs" % sname
                    prev = next(x for x in wf["steps"] if x["name"] == sname)
                    assert out in engines[prev["engine"]][0]["ops"][prev["op"]]["outputs"], ref
            for v in s.get("params", {}).values():
                if isinstance(v, str) and v.startswith("{{"):
                    name = v.strip("{}!")
                    assert name == "seed" or "default" in props.get(name, {}), "param %s needs a default" % name
            names.add(s["name"])
        for f in wf["finals"]:
            sname, out = f.split("/")
            st = next(x for x in wf["steps"] if x["name"] == sname)
            assert out in engines[st["engine"]][0]["ops"][st["op"]]["outputs"], f


def test_locked_url_wheels_found_with_sha():
    import geninstall
    w = {x["package"]: x for x in geninstall.Installer.locked_url_wheels(str(ENG / "hunyuan3d21" / "uv.lock"))}
    assert w["custom-rasterizer"]["sha256"] == "010da6317113676b9010e8b8872056a576af984965e8b3259c8b3acfac01d225"
    assert "visualbruno" in w["custom-rasterizer"]["url"]   # sm_86 build (kijai's is sm_89-only)
    assert w["mesh-inpaint-processor"]["sha256"] == "944ca6b7c7693c3c2cbdec17e3386e6ddcd41f51e5f640207663b87b75e11d91"
    for e in ("sf3d", "spar3d"):
        w = {x["package"]: x for x in geninstall.Installer.locked_url_wheels(str(ENG / e / "uv.lock"))}
        assert w["texture-baker"]["sha256"] == "e5fe916b25281ec0ef9f8016339bfa32358772253c7b17344b8f38f193afece8"
        assert w["uv-unwrapper"]["sha256"] == "36135e16d051ec44efb1be39f60e1b767faf4550c98848513635410790292519"


def _request(tmp, engine, op, params=None, inputs=None):
    out = tmp / "out"
    out.mkdir(exist_ok=True)
    req = {"schema": "harness.step-request/1", "job_id": "hj_20261206_120000_abcdef", "step": 1, "name": op,
           "engine": engine, "op": op, "params": params or {}, "seed": 7, "inputs": inputs or {}, "models": {},
           "dirs": {"work": str(tmp), "out": str(out), "previews": str(out)}, "device": "cpu",
           "vram_budget_mb": None, "timeout_s": 60}
    p = tmp / "request.json"
    p.write_text(json.dumps(req))
    return p


def _run(script, req, env_extra=None):
    env = dict(os.environ, HARNESS_ROOT=str(req.parent / "root"), PYTHONNOUSERSITE="1")
    env.pop("HF_TOKEN", None)
    env.update(env_extra or {})
    p = subprocess.run([sys.executable, "-I", str(script), str(req)], capture_output=True, text=True, env=env, timeout=120)
    resp = json.loads((req.parent / "response.json").read_text())
    errs = list(V("step-response").iter_errors(resp))
    assert not errs, [e.message for e in errs]
    return p, resp


@pytest.mark.parametrize("eid", ["sf3d", "spar3d"])
def test_gated_install_fails_visibly_without_token(tmp_path, eid):
    root = tmp_path / "root"
    (root / "secrets").mkdir(parents=True)
    req = _request(tmp_path, eid, "install", {"root": str(root), "install_dir": str(root / "engines" / eid),
                                              "engine_dir": str(ENG / eid), "models_dir": str(root / "models")})
    p, resp = _run(ENG / eid / "install.py", req)
    assert p.returncode != 0 and resp["ok"] is False
    assert resp["error"]["code"] == "model_missing"
    msg = resp["error"]["message"]
    assert "hf_token" in msg and "Nothing was installed" in msg
    assert not (root / "engines" / eid / "installed.json").exists()
    assert not (root / "engines" / eid / "venv").exists()


def test_download_verifies_sha_and_renames(tmp_path):
    import geninstall
    src = tmp_path / "w.bin"
    src.write_bytes(b"weights" * 1000)
    sha = hashlib.sha256(src.read_bytes()).hexdigest()
    req = _request(tmp_path, "hunyuan3d21", "install", {"root": str(tmp_path / "root"), "install_dir": str(tmp_path / "i"),
                                                        "engine_dir": str(ENG / "hunyuan3d21"), "models_dir": str(tmp_path / "m")})
    import hx
    hx.read_request(str(req))
    inst = geninstall.Installer("hunyuan3d21", hx.request)
    dest = tmp_path / "m" / "x" / "w.bin"
    inst.download(src.as_uri(), str(dest), sha, src.stat().st_size)
    assert dest.read_bytes() == src.read_bytes() and not Path(str(dest) + ".part").exists()
    bad = tmp_path / "m" / "x" / "bad.bin"
    with pytest.raises(geninstall.InstallError) as ei:
        inst.download(src.as_uri(), str(bad), "0" * 64, src.stat().st_size)
    assert ei.value.code == "model_missing" and "checksum" in ei.value.msg and not bad.exists()
    blob = tmp_path / "blob.txt"
    blob.write_bytes(b"hello\n")
    assert geninstall.git_blob_sha1(str(blob)) == "ce013625030ba8dba906f756967f9e9ca394464a"


def test_adapter_unknown_op_and_health_failures_write_responses(tmp_path):
    req = _request(tmp_path, "hunyuan3d21", "bogus")
    p, resp = _run(ENG / "hunyuan3d21" / "adapter.py", req)
    assert resp["ok"] is False and resp["error"]["code"] == "bad_input"
    (tmp_path / "response.json").unlink()
    req = _request(tmp_path, "hunyuan3d21", "shape", {"steps": 0})
    p, resp = _run(ENG / "hunyuan3d21" / "adapter.py", req)
    assert resp["error"]["code"] == "bad_input" and "steps" in resp["error"]["message"]
    (tmp_path / "response.json").unlink()
    req = _request(tmp_path, "hunyuan3d21", "shape", {"nonsense": 1})
    p, resp = _run(ENG / "hunyuan3d21" / "adapter.py", req)
    assert resp["error"]["code"] == "bad_input" and "unknown params" in resp["error"]["message"]


@pytest.mark.parametrize("eid", WP5_ENGINES)
def test_health_without_install_is_a_visible_failure(tmp_path, eid):
    req = _request(tmp_path, eid, "health")
    p, resp = _run(ENG / eid / "adapter.py", req)
    assert resp["ok"] is False
    assert resp["error"]["code"] in ("engine_error", "model_missing")
    assert resp["error"]["message"]


def test_load_params_defaults_and_ranges():
    import genlib
    sch = str(ENG / "hunyuan3d21" / "ops" / "texture.schema.json")
    p = genlib.load_params(sch, {"views": 8})
    assert p["views"] == 8 and p["view_resolution"] == 512 and p["offload"] == "none" and p["max_faces"] == 40000
    p = genlib.load_params(sch, {"max_faces": None})
    assert p["max_faces"] == 40000
    with pytest.raises(genlib.OpError):
        genlib.load_params(sch, {"views": 12})
    with pytest.raises(genlib.OpError):
        genlib.load_params(sch, {"offload": "cpu"})


def test_pbr_glb_writer_merges_corners(tmp_path):
    np = pytest.importorskip("numpy")
    pytest.importorskip("trimesh")
    Image = pytest.importorskip("PIL.Image")
    sys.path.insert(0, str(ENG / "hunyuan3d21"))
    from ops.texture import write_pbr_glb
    pos = np.array([[0, 0, 0], [1, 0, 0], [0, 1, 0], [1, 1, 0]], dtype=np.float32)
    pidx = np.array([[0, 1, 2], [1, 3, 2]], dtype=np.int32)
    uv = np.array([[0, 0], [1, 0], [0, 1], [1, 1], [0.5, 0.5]], dtype=np.float32)
    uidx = np.array([[0, 1, 2], [4, 3, 2]], dtype=np.int32)
    im = Image.new("RGB", (8, 8), (200, 100, 50))
    p = tmp_path / "m.glb"
    write_pbr_glb(str(p), pos, pidx, uv, uidx, im, im)
    import trimesh
    m = trimesh.load(str(p), force="mesh")
    assert len(m.faces) == 2 and len(m.vertices) == 5


def test_generator_engines_never_load_pymeshlab():
    """homepc's App Control blocks PyMeshLab's plugin DLLs and pops a warning at Devon on every load: the
    generator venvs must not ship it, and genlib installs a stub that fails loudly if anything calls it."""
    import sys
    import genlib
    m = sys.modules["pymeshlab"]
    assert getattr(m, "__harness_stub__", False)
    with pytest.raises(RuntimeError, match="App Control"):
        m.MeshSet()
    for eng in ("hunyuan3d21", "candidates/triposg"):
        lock = (ENG / eng / "uv.lock").read_text()
        assert 'name = "pymeshlab"' not in lock, eng
        assert 'name = "fast-simplification"' in lock, eng
    mine = [p for d in ("hunyuan3d21", "candidates", "sf3d", "spar3d") for p in (ENG / d).glob("**/*.py")]
    for f in mine:
        if "tests" in f.parts or f.name == "genlib.py":
            continue
        src = f.read_text()
        assert "import pymeshlab" not in src and "from hy3dshape.postprocessors" not in src, f
