"""Static checks of the image workflows (no ComfyUI): schema, graph files, variants, inputs, finals, template variables."""
import json
import re
import sys
from pathlib import Path

import pytest
from jsonschema import Draft202012Validator
from referencing import Registry, Resource

ROOT = Path(__file__).resolve().parents[2].parent       # scripts/harness
WF = ROOT / "workflows"
sys.path.insert(0, str(ROOT / "engines" / "comfyui"))
import adapter  # noqa: E402

_schemas = {p.name: json.loads(p.read_text()) for p in (ROOT / "schemas").glob("*.schema.json")}
REG = Registry().with_resources([(s["$id"], Resource.from_contents(s)) for s in _schemas.values()]
                                + [(n, Resource.from_contents(s)) for n, s in _schemas.items()])
VALID = Draft202012Validator(_schemas["workflow.schema.json"], registry=REG)
FILES = sorted(p for p in WF.glob("*/[0-9]*.json") if p.parent.name.startswith(("image.", "3d.texture."))
         and all(s["engine"] == "comfyui" for s in json.loads(p.read_text())["steps"]))  # 3d.texture.hunyuan21 is WP5's (hunyuan3d21 engine)
VAR = re.compile(r"\{\{\s*([A-Za-z0-9_.]+)\s*(?:\|([^}]*))?\}\}")


def variants(step, wf_dir, params):
    """All graph files a step can load: expand {{param}} in graph_name over the enum values of that param."""
    name = step["params"].get("graph_name", "graph.json")
    m = re.search(r"\{\{(\w+)\}\}", name)
    if not m:
        return [name]
    return [name.replace(m.group(0), v) for v in params[m.group(1)]["enum"]]


def test_there_are_workflows():
    assert len(FILES) >= 13


@pytest.mark.parametrize("path", FILES, ids=lambda p: p.parent.name)
def test_workflow(path):
    wf = json.loads(path.read_text())
    VALID.validate(wf)
    assert wf["id"] == path.parent.name and path.name == wf["version"] + ".json"
    props = wf["params_schema"]["properties"]
    for k, v in props.items():
        assert "description" in v, k
    finals = set(wf["finals"])
    step_names = [s["name"] for s in wf["steps"]]
    assert len(set(step_names)) == len(step_names)
    produced = {}
    for s in wf["steps"]:
        assert s["engine"] == "comfyui" and s["op"] == "template" and s["params"]["template"] == wf["id"]
        # every {{param}} the daemon will resolve must exist in params_schema (defaults) or be 'seed'
        for name in re.findall(r"\{\{(\w+)\}\}", json.dumps(s).replace("{{!", "{{")):
            assert name in props or name == "seed", "%s: unknown param %s" % (s["name"], name)
        for ref in (s.get("inputs") or {}).values():
            if ref.startswith("input:"):
                assert ref[6:] in wf["inputs"]
            else:
                assert ref.startswith("step:") and ref[5:].split("/")[0] in produced, ref
        names = set()
        for gname in variants(s, path.parent, props):
            gp = path.parent / gname
            assert gp.exists(), gp
            g = json.loads(gp.read_text())
            outs = {n["_meta"]["title"][4:] for n in g.values() if n.get("_meta", {}).get("title", "").startswith("out:")}
            assert outs, gname
            names |= outs
            # every variable without a default must be passed by the step (or be seed / a step input)
            for node in g.values():
                for var, default in VAR.findall(json.dumps(node["inputs"])):
                    if var.startswith("input."):
                        assert var.split(".")[1] in (s.get("inputs") or {}), "%s uses %s" % (gname, var)
                    elif var != "seed" and "|" not in json.dumps(node["inputs"]).split("{{" + var)[1].split("}}")[0]:
                        assert var in s["params"], "%s: variable %s has no default and the step does not pass it" % (gname, var)
        produced[s["name"]] = names
    for f in finals:
        step, out = f.split("/")
        assert out in produced[step], "final %s is not produced by any graph variant (%s)" % (f, produced[step])


def test_custom_nodes_json_matches_hx_nodes():
    cn = json.loads((ROOT / "engines" / "comfyui" / "custom_nodes.json").read_text())
    hx = next(n for n in cn["nodes"] if n["id"] == "hx_nodes")
    src = (ROOT / "engines" / "comfyui" / "nodes" / "hx_nodes" / "__init__.py").read_text()
    for c in hx["classes"]:
        assert '"%s"' % c in src, c
    for n in cn["nodes"]:
        if "commit" in n:
            assert re.fullmatch(r"[0-9a-f]{40}", n["commit"]), n["id"]


def test_models_json_covers_engine_models():
    eng = json.loads((ROOT / "engines" / "comfyui" / "engine.json").read_text())
    models = {m["id"]: m for m in json.loads((ROOT / "models.json").read_text())["models"]}
    for mid in eng["models"]:
        assert mid in models, mid
        if not models[mid]["gated"]:
            assert all(f["sha256"] and f["size"] for f in models[mid]["files"] if not f["file"].endswith("9b.safetensors")), mid
