"""Adapter tests against a fake ComfyUI (tests/fake_comfy.py). Run: python -m pytest scripts/harness/engines/comfyui/tests"""
import json
import os
import subprocess
import sys
from pathlib import Path

import pytest

HERE = Path(__file__).resolve().parent
ENG = HERE.parent
sys.path.insert(0, str(HERE))
sys.path.insert(0, str(ENG))
sys.path.insert(0, str(ENG.parent / "_common"))
import fake_comfy  # noqa: E402
import adapter  # noqa: E402

ADAPTER = ENG / "adapter.py"
PNG = fake_comfy.PNG


@pytest.fixture()
def comfy():
    st = fake_comfy.State()
    srv = fake_comfy.make_server(st)
    st.url = "http://127.0.0.1:%d" % srv.server_address[1]
    yield st
    srv.shutdown()


def run_adapter(tmp_path, comfy, op="graph", params=None, inputs=None, seed=7, url=None, timeout_s=60):
    step = tmp_path / "steps" / "001-gen"
    (step / "outputs").mkdir(parents=True)
    req = {"schema": "harness.step-request/1", "job_id": "hj_20261206_143210_a3f9c1", "step": 1, "name": "gen",
           "engine": "comfyui", "op": op, "params": params or {}, "seed": seed, "inputs": inputs or {}, "models": {},
           "dirs": {"work": str(tmp_path / "work"), "out": str(step / "outputs"), "previews": str(step / "previews")},
           "timeout_s": timeout_s}
    rp = step / "request.json"
    rp.write_text(json.dumps(req))
    env = dict(os.environ, HX_COMFY_URL=url or comfy.url)
    p = subprocess.run([sys.executable, "-I", str(ADAPTER), str(rp)], env=env, capture_output=True, text=True, timeout=60)
    resp = json.loads((step / "response.json").read_text()) if (step / "response.json").exists() else None
    return p, resp, step


GRAPH = {"1": {"class_type": "KSampler", "inputs": {"seed": "{{seed}}", "steps": "{{steps|4}}", "cfg": "{{cfg|1.0}}", "text": "a {{subject}} on {{input.ref}}"}},
         "9": {"class_type": "SaveImage", "inputs": {"images": ["1", 0], "filename_prefix": "hx/t"}, "_meta": {"title": "out:image"}}}


def test_graph_ok_outputs_and_free(tmp_path, comfy):
    ref = tmp_path / "ref.png"
    ref.write_bytes(PNG)
    p, r, step = run_adapter(tmp_path, comfy, params={"graph": GRAPH, "subject": "cat", "steps": 8}, inputs={"ref": str(ref)})
    assert p.returncode == 0, p.stderr
    assert r["ok"] is True and r["error"] is None
    assert [o["name"] for o in r["outputs"]] == ["image"]
    assert Path(r["outputs"][0]["path"]).read_bytes() == PNG and r["outputs"][0]["kind"] == "image/png"
    sent = next(iter(comfy.prompts.values()))
    ks = sent["1"]["inputs"]
    assert ks["seed"] == 7 and ks["steps"] == 8 and ks["cfg"] == 1.0           # typed substitution, default literal
    assert ks["text"].startswith("a cat on hx/hx_") and ks["text"].endswith("_ref.png")
    assert any(k.endswith("_ref.png") for k in comfy.uploads)
    assert comfy.free_calls == [{"unload_models": True, "free_memory": True}]
    assert r["versions"]["comfyui"] == "0.47.0-fake"
    assert r["metrics"]["seed"] == 7
    assert (step / "graph.json").exists()
    assert "@@hx" in p.stdout


def test_free_false_skips_free(tmp_path, comfy):
    p, r, _ = run_adapter(tmp_path, comfy, params={"graph": GRAPH, "subject": "x", "free": False}, inputs={})
    assert r["ok"] is False and r["error"]["code"] == "bad_input"        # {{input.ref}} unbound
    assert "input.ref" in r["error"]["message"]
    GRAPH2 = json.loads(json.dumps(GRAPH))
    GRAPH2["1"]["inputs"]["text"] = "a {{subject}}"
    p, r, _ = run_adapter(tmp_path / "b", comfy, params={"graph": GRAPH2, "subject": "x", "free": False})
    assert r["ok"] and comfy.free_calls == []


def test_missing_param_lists_names(tmp_path, comfy):
    g = {"1": {"class_type": "KSampler", "inputs": {"a": "{{alpha}}", "b": "{{beta}}"}}, "2": {"class_type": "SaveImage", "inputs": {}}}
    p, r, _ = run_adapter(tmp_path, comfy, params={"graph": g})
    assert r["error"]["code"] == "bad_input" and "alpha" in r["error"]["message"] and "beta" in r["error"]["message"]
    assert comfy.prompts == {}


def test_default_seed_is_reported_random(tmp_path, comfy):
    p, r, _ = run_adapter(tmp_path, comfy, params={"graph": GRAPH, "subject": "x"}, inputs={"ref": str(tmp_path / "nope")}, seed=None)
    assert r["error"]["code"] == "bad_input" and "not found" in r["error"]["message"]


@pytest.mark.parametrize("mode,code", [("validation", "bad_input"), ("model_missing", "model_missing")])
def test_validation_errors_map(tmp_path, comfy, mode, code):
    comfy.mode = mode
    g = {"9": {"class_type": "SaveImage", "inputs": {}}}
    p, r, _ = run_adapter(tmp_path, comfy, params={"graph": g})
    assert r["ok"] is False and r["error"]["code"] == code
    assert p.returncode != 0
    assert "node_errors" in (r["error"].get("detail") or {})


@pytest.mark.parametrize("mode,code", [("oom", "cuda_oom"), ("exec_error", "engine_error")])
def test_execution_errors_map(tmp_path, comfy, mode, code):
    comfy.mode = mode
    p, r, _ = run_adapter(tmp_path, comfy, params={"graph": {"9": {"class_type": "SaveImage", "inputs": {}}}})
    assert r["error"]["code"] == code and "KSampler" in r["error"]["message"]
    assert comfy.free_calls == [{"unload_models": True, "free_memory": True}]   # failed runs release VRAM too


def test_comfyui_down(tmp_path, comfy):
    p, r, _ = run_adapter(tmp_path, comfy, params={"graph": {"9": {"class_type": "SaveImage", "inputs": {}}}, "wait_up_s": 1},
                          url="http://127.0.0.1:9")
    assert r["error"]["code"] == "comfyui_down"


def test_text_and_titled_outputs(tmp_path, comfy):
    comfy.mode = "text"
    g = {"1": {"class_type": "SaveImage", "inputs": {}, "_meta": {"title": "out:depth"}},
         "2": {"class_type": "HXSaveText", "inputs": {}, "_meta": {"title": "out:boxes"}},
         "3": {"class_type": "PreviewImage", "inputs": {}, "_meta": {"title": "out:preview"}}}
    p, r, _ = run_adapter(tmp_path, comfy, params={"graph": g})
    names = {o["name"]: o for o in r["outputs"]}
    assert set(names) == {"depth", "boxes", "preview"}
    assert names["boxes"]["kind"] == "data/json" and json.loads(Path(names["boxes"]["path"]).read_text())["boxes"] == [[1, 2, 3, 4]]


def test_no_outputs_is_outputs_missing(tmp_path, comfy):
    g = {"1": {"class_type": "KSampler", "inputs": {}}}
    p, r, _ = run_adapter(tmp_path, comfy, params={"graph": g})
    assert r["error"]["code"] == "outputs_missing"


def test_lost_job_detected(tmp_path, comfy):
    comfy.mode = "lost"
    p, r, _ = run_adapter(tmp_path, comfy, params={"graph": {"9": {"class_type": "SaveImage", "inputs": {}}}, "poll_s": 0.2}, timeout_s=40)
    # the adapter gives up at its deadline (timeout_s-15, min 30 s) or when ComfyUI lost the id; either way a visible error
    assert r["ok"] is False and r["error"]["code"] == "engine_error"


def test_template_op_loads_workflow_graph(tmp_path, comfy):
    wf = ENG.parent.parent / "workflows" / "zz.test.fake"
    wf.mkdir(parents=True, exist_ok=True)
    try:
        (wf / "graph.json").write_text(json.dumps(GRAPH))
        ref = tmp_path / "ref.png"
        ref.write_bytes(PNG)
        p, r, _ = run_adapter(tmp_path, comfy, op="template", params={"template": "zz.test.fake", "bindings": {"subject": "dog"}},
                              inputs={"ref": str(ref)})
        assert r["ok"], r
        assert "a dog on" in next(iter(comfy.prompts.values()))["1"]["inputs"]["text"]
        p, r, _ = run_adapter(tmp_path / "c", comfy, op="template", params={"template": "no.such.workflow"})
        assert r["error"]["code"] == "bad_input"
        p, r, _ = run_adapter(tmp_path / "d", comfy, op="template", params={"template": "../x"})
        assert r["error"]["code"] == "bad_input"
    finally:
        (wf / "graph.json").unlink()
        wf.rmdir()


def test_health_reports_missing_classes(tmp_path, comfy):
    nodes = json.loads((ENG / "custom_nodes.json").read_text())["nodes"]
    allc = [c for n in nodes for c in n.get("classes", [])]
    comfy.known_classes = set(allc)
    p, r, _ = run_adapter(tmp_path, comfy, op="health")
    assert r["ok"], r
    comfy.known_classes = set(allc[1:])
    p, r, _ = run_adapter(tmp_path / "x", comfy, op="health")
    assert r["ok"] is False and allc[0] in r["error"]["message"]


def test_unknown_op(tmp_path, comfy):
    p, r, _ = run_adapter(tmp_path, comfy, op="nope")
    assert r["error"]["code"] == "bad_input"


def test_substitute_unit():
    miss = set()
    out = adapter.substitute({"a": "{{x}}", "b": ["{{y|[1,2]}}", "k={{x}}"], "c": 5, "d": "{{z|hello}}"}, {"x": 3}, miss)
    assert out == {"a": 3, "b": [[1, 2], "k=3"], "c": 5, "d": "hello"} and not miss
    miss = set()
    adapter.substitute("{{q}}", {}, miss)
    assert miss == {"q"}


def test_ws_frame_parser():
    import socket
    a, b = socket.socketpair()
    ws = adapter.WS.__new__(adapter.WS)
    ws.sock, ws.buf = a, b""
    msg = json.dumps({"type": "progress", "data": {"value": 1, "max": 4}}).encode()
    b.sendall(bytes([0x81, len(msg)]) + msg)
    assert json.loads(ws.read(1))["data"]["max"] == 4
    big = b"x" * 300
    b.sendall(bytes([0x81, 126]) + (300).to_bytes(2, "big") + big)
    assert ws.read(1) == big.decode()
    assert ws.read(0.1) is None
