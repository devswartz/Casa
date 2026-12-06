"""WP0 contract tests: every example validates, deliberate bad cases fail, hx.py round-trips."""
import copy
import json
import subprocess
import sys
from pathlib import Path

import pytest
from jsonschema import Draft202012Validator
from referencing import Registry, Resource

ROOT = Path(__file__).resolve().parent.parent
SCHEMAS = ROOT / "schemas"
EXAMPLES = SCHEMAS / "examples"
sys.path.insert(0, str(ROOT / "engines" / "_common"))
import hx  # noqa: E402


def _load(p):
    return json.loads(p.read_text(encoding="utf-8"))


_schemas = {p.name: _load(p) for p in SCHEMAS.glob("*.schema.json")}
REGISTRY = Registry().with_resources(
    [(s["$id"], Resource.from_contents(s)) for s in _schemas.values()]
    + [(n, Resource.from_contents(s)) for n, s in _schemas.items()])


def validator(example_name):
    """examples/<name>.json -> schema <name>.schema.json; api.<def>.json -> api.schema.json#/$defs/<def>;
    <name>.<variant>.json -> <name>.schema.json."""
    stem = example_name
    if stem.startswith("api."):
        schema = {"$ref": "api.schema.json#/$defs/" + stem[4:]}
        return Draft202012Validator(schema, registry=REGISTRY)
    base = stem.split(".")[0]
    return Draft202012Validator(_schemas[base + ".schema.json"], registry=REGISTRY)


def ex(name):
    return _load(EXAMPLES / (name + ".json"))


EXAMPLE_NAMES = sorted(p.stem for p in EXAMPLES.glob("*.json"))


def test_every_schema_is_valid_draft_2020_12():
    assert len(_schemas) >= 11
    for name, s in _schemas.items():
        Draft202012Validator.check_schema(s)


@pytest.mark.parametrize("name", EXAMPLE_NAMES)
def test_example_validates(name):
    validator(name).validate(ex(name))


def test_every_schema_has_an_example():
    for name in _schemas:
        base = name.replace(".schema.json", "")
        if base == "common":
            continue
        assert any(n == base or n.startswith(base + ".") for n in EXAMPLE_NAMES), base


def test_every_api_def_with_a_body_has_an_example():
    defs = set(_schemas["api.schema.json"]["$defs"]) - {"sid", "save_policy", "input_spec", "step_spec", "job_summary"}
    missing = defs - {n[4:] for n in EXAMPLE_NAMES if n.startswith("api.")}
    assert not missing, missing


def test_models_json_validates_and_has_nulls_until_installed():
    doc = _load(ROOT / "models.json")
    validator("models").validate(doc)
    assert any(m["gated"] for m in doc["models"])
    assert all(f["sha256"] is None for m in doc["models"] for f in m["files"])


def test_hx_codes_match_schema_enum():
    enum = set(_schemas["common.schema.json"]["$defs"]["error_code"]["enum"])
    assert enum == set(hx.ADAPTER_ERROR_CODES) | set(hx.DAEMON_ERROR_CODES) | {"gpu_busy_devon"}


def _bad(name, mutate):
    doc = copy.deepcopy(ex(name))
    mutate(doc)
    errs = list(validator(name).iter_errors(doc))
    assert errs, "mutation should have been rejected"


@pytest.mark.parametrize("name,mutate", [
    ("engine", lambda d: d.update(schema="harness.engine/2")),
    ("engine", lambda d: d["ops"]["shape"].pop("vram_mb")),            # gpu op needs vram
    ("engine", lambda d: d["runtime"].update(kind="docker")),
    ("engine", lambda d: d["ops"]["shape"].update(timeout_s=99999)),
    ("step-request", lambda d: d.pop("dirs")),
    ("step-request", lambda d: d.update(job_id="job-1")),
    ("step-request", lambda d: d.update(device="gpu0")),
    ("step-response", lambda d: d.update(error={"code": "cuda_oom", "message": "x"})),  # ok:true + error
    ("step-response", lambda d: d.pop("outputs")),                       # ok:true needs outputs
    ("step-response", lambda d: d.update(ok=False)),                     # ok:false needs error object
    ("step-response.failed", lambda d: d["error"].update(code="exploded")),
    ("job", lambda d: d.update(state="paused")),
    ("job", lambda d: d.update(owner="someone")),
    ("job", lambda d: d["steps"][0]["outputs"][0].update(sha256="short")),
    ("job", lambda d: d.update(id="hj_1_2_3")),
    ("job", lambda d: d["outputs"][0].update(path="../escape.glb")),
    ("job", lambda d: d.update(state="failed")),                         # failed needs an error
    ("manifest", lambda d: d["steps"][0].update(lock_class="tpu")),
    ("manifest", lambda d: d["harness"].pop("dirty")),
    ("validation", lambda d: (d["units"].update(assumed=True), d.update(**{"pass": True}))),
    ("validation", lambda d: d["geometry"].update(bbox_mm=[1, 2])),
    ("validation", lambda d: d["checks"][0].pop("pass")),
    ("capabilities", lambda d: d["limits"].pop("gpu_slots")),
    ("capabilities", lambda d: d["workflows"][0].update(available=False, missing=[])),
    ("workflow", lambda d: d["steps"][0].pop("engine")),
    ("workflow", lambda d: d.update(finals=["export"])),
    ("workflow", lambda d: d.update(version="1.2")),
    ("models", lambda d: d["models"][0]["files"][0].update(sha256="nothex")),
    ("models", lambda d: d["models"][0].pop("gated")),
    ("models", lambda d: d["models"][0]["files"][0].update(file="../x.bin")),
    ("asset", lambda d: d.update(id="as_widget_x_a1b2c3")),
    ("asset", lambda d: d.update(files=[])),
    ("api.run_request", lambda d: d.pop("sid")),
    ("api.run_request", lambda d: d.pop("workflow")),                    # one of workflow|steps|reproduce
    ("api.run_request", lambda d: d.update(save="sometimes")),
    ("api.run_request", lambda d: d.update(wait_for_gpu_s=99999)),
    ("api.script_request", lambda d: d.pop("code")),
    ("api.script_request", lambda d: d.update(timeout_s=99999)),
    ("api.job_request", lambda d: d.update(action="delete")),
    ("api.file_request", lambda d: d.update(path="C:\\Windows\\win.ini")),
    ("api.file_request", lambda d: d.update(path="a/../../b")),
    ("api.file_request", lambda d: d.update(path="job.json:stream")),
    ("api.file_request", lambda d: d.update(length=64 * 1024 * 1024)),
    ("api.save_request", lambda d: d.update(outputs=[])),
    ("api.assets_request", lambda d: d.update(action="get")),  # get needs id
    ("api.error_response", lambda d: d.update(error="whoops")),
    ("api.lock_acquire_request", lambda d: d.update(holder="someone")),
])
def test_deliberate_invalid_is_rejected(name, mutate):
    _bad(name, mutate)


def test_ok_true_with_error_is_rejected_explicitly():
    d = ex("step-response")
    d["error"] = {"code": "engine_error", "message": "boom"}
    assert list(validator("step-response").iter_errors(d))


# ---- hx.py ---------------------------------------------------------------

def _request_file(tmp_path):
    d = ex("step-request")
    d["dirs"] = {k: str(tmp_path / k) for k in ("work", "out", "previews")}
    p = tmp_path / "request.json"
    p.write_text(json.dumps(d))
    return p, d


def test_hx_read_request_and_blender_style_argv(tmp_path, monkeypatch):
    p, d = _request_file(tmp_path)
    monkeypatch.setattr(sys, "argv", ["blender", "-b", "--", str(p)])
    req = hx.read_request()
    assert req["job_id"] == d["job_id"] and hx.seed == d["seed"] and hx.out_dir == d["dirs"]["out"]
    monkeypatch.setattr(sys, "argv", ["adapter.py", str(p)])
    assert hx.read_request()["step"] == 3


def test_hx_write_response_is_atomic_and_valid(tmp_path):
    p, _ = _request_file(tmp_path)
    hx.read_request(str(p))
    out = hx.write_response(outputs=[{"name": "mesh", "path": str(tmp_path / "m.glb"), "kind": "mesh/glb"}],
                            metrics={"seconds": {"run": 1.5}}, versions=hx.versions(["pytest", "no-such-pkg-xyz"]))
    assert Path(out) == tmp_path / "response.json"
    assert not (tmp_path / "response.json.part").exists()          # renamed away
    doc = json.loads(Path(out).read_text())
    validator("step-response").validate(doc)
    assert doc["ok"] is True and doc["error"] is None
    assert doc["versions"]["no-such-pkg-xyz"] == "not installed" and doc["versions"]["pytest"] != "not installed"


def test_hx_write_response_leaves_old_file_if_write_fails(tmp_path, monkeypatch):
    p, _ = _request_file(tmp_path)
    hx.read_request(str(p))
    hx.write_response(outputs=[])
    before = (tmp_path / "response.json").read_text()
    monkeypatch.setattr(hx.json, "dump", lambda *a, **k: (_ for _ in ()).throw(OSError("disk full")))
    with pytest.raises(OSError):
        hx.write_response(outputs=[{"name": "x", "path": "y", "kind": "image/png"}])
    assert (tmp_path / "response.json").read_text() == before     # never half-written


def test_hx_fail_writes_ok_false_and_exits(tmp_path):
    p, _ = _request_file(tmp_path)
    hx.read_request(str(p))
    with pytest.raises(SystemExit) as e:
        hx.fail("cuda_oom", "out of memory", detail={"peak_mb": 11890})
    assert e.value.code == 1
    doc = json.loads((tmp_path / "response.json").read_text())
    validator("step-response").validate(doc)
    assert doc["ok"] is False and doc["error"] == {"code": "cuda_oom", "message": "out of memory", "detail": {"peak_mb": 11890}}


def test_hx_fail_rejects_daemon_only_codes(tmp_path):
    p, _ = _request_file(tmp_path)
    hx.read_request(str(p))
    with pytest.raises(ValueError):
        hx.fail("timeout", "the daemon sets this one")


def test_hx_progress_line(capsys):
    hx.progress(0.42, "denoising 21/50")
    hx.progress(7)          # clamped
    lines = capsys.readouterr().out.splitlines()
    assert lines[0] == '@@hx {"progress": 0.42, "msg": "denoising 21/50"}'
    assert json.loads(lines[1][5:]) == {"progress": 1.0}


def test_hx_runs_as_a_real_adapter_subprocess(tmp_path):
    p, _ = _request_file(tmp_path)
    adapter = tmp_path / "adapter.py"
    adapter.write_text(
        "import sys\nsys.path.insert(0, %r)\nimport hx\nreq = hx.read_request()\nhx.progress(0.5, 'half')\n"
        "hx.fail('bad_input', 'no image') if req['op'] == 'shape' else hx.write_response()\n" % str(ROOT / "engines" / "_common"))
    r = subprocess.run([sys.executable, "-I", str(adapter), str(p)], capture_output=True, text=True, cwd=tmp_path)
    assert r.returncode == 1 and r.stdout.startswith("@@hx ")
    assert json.loads((tmp_path / "response.json").read_text())["error"]["code"] == "bad_input"
