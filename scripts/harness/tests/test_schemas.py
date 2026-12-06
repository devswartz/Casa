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


def test_models_json_validates_and_has_null_or_valid_sha256():
    doc = _load(ROOT / "models.json")
    validator("models").validate(doc)
    assert any(m["gated"] for m in doc["models"])
    import re
    assert all(f["sha256"] is None or re.fullmatch(r"[0-9a-f]{64}", f["sha256"])
               for m in doc["models"] for f in m["files"])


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


# ---- engines and workflows in the repo (WP6 reconcile) --------------------------------------------

ENGINE_FILES = sorted((ROOT / "engines").glob("**/engine.json"))
# raw ComfyUI API graphs (graph.json, graph.<variant>.json) sit beside the definitions; only <version>.json are workflows
WORKFLOW_FILES = sorted(p for p in (ROOT / "workflows").glob("*/*.json") if not p.name.startswith("graph"))
KNOWN_KINDS = set(_schemas["common.schema.json"]["$defs"]["known_kinds"]["enum"])


def _kind_of(v):
    k = v["kind"] if isinstance(v, dict) else v
    return k[:-2] if k.endswith("[]") else k


@pytest.mark.parametrize("path", ENGINE_FILES, ids=lambda p: p.parent.name)
def test_repo_engine_json_validates_and_uses_known_kinds(path):
    doc = _load(path)
    Draft202012Validator(_schemas["engine.schema.json"], registry=REGISTRY).validate(doc)
    for op, od in doc["ops"].items():
        for io in ("inputs", "outputs"):
            for name, v in od[io].items():
                assert _kind_of(v) in KNOWN_KINDS, "%s %s.%s %s: unknown kind %r" % (path.parent.name, op, io, name, v)


def test_engine_schema_accepts_optional_and_list_inputs():
    d = ex("engine")
    d["ops"]["texture"]["inputs"] = {"mesh": "mesh", "mask": {"kind": "image", "optional": True},
                                     "views": {"kind": "image/png", "list": True}}
    validator("engine").validate(d)
    d["ops"]["texture"]["inputs"]["mask"] = {"optional": True}            # kind is required
    assert list(validator("engine").iter_errors(d))
    d["ops"]["texture"]["inputs"]["mask"] = {"kind": "image", "maybe": 1}  # closed object
    assert list(validator("engine").iter_errors(d))


def test_step_response_may_list_preview_outputs():
    d = ex("step-response")
    d["outputs"].append({"name": "front", "path": "C:\\harness\\jobs\\x\\steps\\003-preview\\previews\\front.png",
                         "kind": "image/png"})
    validator("step-response").validate(d)


def _engines():
    return {(_load(p))["id"]: _load(p) for p in ENGINE_FILES}


@pytest.mark.parametrize("path", WORKFLOW_FILES, ids=lambda p: p.parent.name)
def test_repo_workflow_validates_and_is_consistent(path):
    """Schema + static wiring: engines/ops exist, step refs point at earlier steps' declared outputs, every
    {{param}} has a default or is required, finals exist, the file name is the version."""
    import re
    wf = _load(path)
    Draft202012Validator(_schemas["workflow.schema.json"], registry=REGISTRY).validate(wf)
    assert path.parent.name == wf["id"] and path.stem == wf["version"]
    Draft202012Validator.check_schema(wf["params_schema"])
    props = wf["params_schema"].get("properties", {})
    required = set(wf["params_schema"].get("required", []))
    for name, p in props.items():
        # seed is intentionally optional: random when omitted
        assert "default" in p or name in required or name == "seed", \
            "param %s needs a default or must be required" % name
        if "default" in p:
            Draft202012Validator(p).validate(p["default"])
    for name, d in wf["inputs"].items():
        assert _kind_of(d) in KNOWN_KINDS
    engines = _engines()
    outputs = {}
    used = set()
    for s in wf["steps"]:
        eng = engines.get(s["engine"])
        assert eng, "unknown engine %s" % s["engine"]
        od = eng["ops"].get(s["op"])
        assert od, "engine %s has no op %s" % (s["engine"], s["op"])
        for iname, ref in (s.get("inputs") or {}).items():
            assert iname in od["inputs"] or "*" in od["inputs"] or s["op"] in ("assemble", "script"), "%s: %s.%s has no input %s" % (s["name"], s["engine"], s["op"], iname)
            if ref.startswith("step:"):
                sn, on = ref[5:].split("/", 1)
                assert sn in outputs, "%s refers to %s before it runs" % (s["name"], sn)
                assert on in outputs[sn] or "*" in outputs[sn], "%s: step %s has no output %s (has %s)" % (s["name"], sn, on, sorted(outputs[sn]))
            elif ref.startswith("input:"):
                assert ref[6:] in wf["inputs"], "%s: workflow has no input %s" % (s["name"], ref[6:])
        for iname, iv in od["inputs"].items():
            if iname != "*" and isinstance(iv, str) and s["op"] not in ("script",):  # "*" = any named input
                assert iname in (s.get("inputs") or {}), "%s: required input %s not wired" % (s["name"], iname)
        outs = set(od["outputs"])
        if s["engine"] == "geometry" and s["op"] == "lods":
            outs = {"lod%d" % i for i in range(len(props.get("lod_ratios", {}).get("default", [1, .5, .25, .125])))}
        outputs[s["name"]] = outs
        for m in re.finditer(r"\{\{!?([A-Za-z0-9_]+)\}\}", json.dumps(s)):
            used.add(m.group(1))
            assert m.group(1) in props or m.group(1) == "seed", "%s uses undeclared param %s" % (s["name"], m.group(1))
    assert set(props) <= used, "declared but unused params: %s" % sorted(set(props) - used)
    for f in wf["finals"]:
        sn, on = f.split("/", 1)
        assert sn in outputs and (on in outputs[sn] or "*" in outputs[sn]), "final %s does not exist" % f


def test_registry_has_the_wp6_workflows():
    ids = {p.parent.name for p in WORKFLOW_FILES}
    assert {"print.prepare", "print.from_cad", "3d.relief_from_image", "3d.repair_validate", "game.asset",
            "game.character", "cad.part"} <= ids


@pytest.mark.parametrize("wid", ["game.asset", "game.character"])
def test_game_workflows_expose_collision_runtime_bounds(wid):
    wf = _load(ROOT / "workflows" / wid / "1.0.0.json")
    props = wf["params_schema"]["properties"]
    step = next(s for s in wf["steps"] if s["name"] == "collision")["params"]
    for param, op_key in (("coacd_threshold", "threshold"), ("max_convex_hulls", "max_convex_hull"),
                          ("coacd_proxy_tris", "proxy_tris"), ("coacd_resolution", "resolution"),
                          ("coacd_timeout_s", "timeout_s")):
        assert param in props and step[op_key] == "{{%s}}" % param
    assert props["coacd_timeout_s"]["default"] == 60 and props["coacd_proxy_tris"]["default"] == 2000
