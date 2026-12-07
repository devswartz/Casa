"""WP3 tests: the real Blender binary driven through request.json -> response.json (see conftest.py)."""
import json
import os
import struct
import sys
from pathlib import Path

import pytest
from jsonschema import Draft202012Validator
from referencing import Registry, Resource

import conftest as C
from conftest import needs_blender, out_of, png_size, run_op

ENGINE = Path(C.ENGINE)
SCHEMAS = ENGINE.parent.parent / "schemas"


def _registry():
    schemas = {p.name: json.loads(p.read_text()) for p in SCHEMAS.glob("*.schema.json")}
    return Registry().with_resources([(s["$id"], Resource.from_contents(s)) for s in schemas.values()]
                                     + [(n, Resource.from_contents(s)) for n, s in schemas.items()]), schemas


def _validate(doc, schema_name):
    reg, schemas = _registry()
    Draft202012Validator(schemas[schema_name], registry=reg).validate(doc)


# ------------------------------------------------------------------ static (no Blender)
def test_engine_json_validates_and_param_schemas_exist():
    eng = json.loads((ENGINE / "engine.json").read_text())
    _validate(eng, "engine.schema.json")
    assert eng["source"]["sha256"] == "0e631dad7d0cad6d5d18abdd2e2550f6c0213215334eda00ddbd3d22b96ecb2c"
    assert eng["entry"]["argv"][:5] == ["{blender}", "-b", "--factory-startup", "--python-exit-code", "1"]
    for name, op in eng["ops"].items():
        if "params_schema" in op:
            doc = json.loads((ENGINE / op["params_schema"]).read_text())
            Draft202012Validator.check_schema(doc)
            assert (ENGINE / "ops" / (name + ".py")).is_file()


@needs_blender
def test_blender_version_is_pinned():
    import subprocess
    out = subprocess.run([C.BLENDER, "--version"], capture_output=True, text=True).stdout
    assert "Blender 5.2" in out


def _check_response(resp):
    _validate(resp, "step-response.schema.json")


# ------------------------------------------------------------------ render_previews
@needs_blender
def test_render_previews_default_counts_sizes_and_renderer(tmp_path, sphere_obj):
    resp, req, _ = run_op(tmp_path, "render_previews", inputs={"mesh": sphere_obj})
    _check_response(resp)
    assert resp["ok"], resp["error"]
    names = [o["name"] for o in resp["outputs"]]
    for v in ("front", "back", "left", "right", "top", "iso"):
        assert png_size(out_of(resp, v)["path"]) == (768, 768)
        assert os.path.isfile(out_of(resp, v)["path"][:-4] + ".camera.json")
    assert png_size(out_of(resp, "contact")["path"]) == (1024, 768)
    assert names.count("front") == 1 and "cameras" in names
    pngs = [o for o in resp["outputs"] if o["kind"] == "image/png"]
    assert len(pngs) == 7
    rend = resp["metrics"]["renderer"]
    assert rend["used"] in ("eevee", "cycles", "workbench") and rend["device"]
    cams = json.loads(Path(out_of(resp, "cameras")["path"]).read_text())
    assert cams["front"]["type"] == "ORTHO" and cams["iso"]["type"] == "PERSP" and len(cams["turntable"]) == 12


@needs_blender
@pytest.mark.parametrize("renderer", ["cycles", "workbench"])
def test_render_previews_fallback_renderers(tmp_path, sphere_obj, renderer):
    resp, _, _ = run_op(tmp_path, "render_previews", {"renderer": renderer, "views": ["front", "iso"], "size": 128,
                        "contact_tile": 64, "turntable_frames": 4, "cycles_device": "cpu", "samples": 4},
                        {"mesh": sphere_obj}, name="rp_" + renderer)
    assert resp["ok"], resp["error"]
    assert resp["metrics"]["renderer"]["used"] == renderer
    assert png_size(out_of(resp, "front")["path"]) == (128, 128)
    assert png_size(out_of(resp, "contact")["path"]) == (256, 64)


@needs_blender
def test_render_previews_auto_falls_back_when_eevee_forced_off(tmp_path, sphere_obj):
    resp, _, _ = run_op(tmp_path, "render_previews", {"views": ["front"], "size": 96, "contact": False,
                        "cycles_device": "cpu", "samples": 4}, {"mesh": sphere_obj},
                        env={"HX_BLENDER_EEVEE": "0"})
    assert resp["ok"], resp["error"]
    r = resp["metrics"]["renderer"]
    assert r["used"] == "cycles" and r["device"] == "CPU"
    assert any("eevee" in w for w in resp["warnings"])


@needs_blender
def test_render_previews_wire_clay_variants(tmp_path, sphere_obj):
    resp, _, _ = run_op(tmp_path, "render_previews", {"views": ["iso"], "size": 128, "contact": False, "wire": True,
                        "shading": "clay", "variants": ["thickness", "uv_checker"], "renderer": "workbench"},
                        {"mesh": sphere_obj})
    assert resp["ok"], resp["error"]
    assert png_size(out_of(resp, "thickness_iso")["path"]) == (128, 128)
    th = resp["metrics"]["variants"]["thickness"]
    assert th["min"] == pytest.approx(1.0, abs=0.02)      # sphere of radius 0.5 -> wall = diameter
    assert resp["metrics"]["variants"]["uv_checker"]["skipped"] == "no UVs"
    assert any("uv_checker" in w for w in resp["warnings"])


# ------------------------------------------------------------------ uv_unwrap
@needs_blender
@pytest.mark.parametrize("method", ["smart_project", "lightmap_pack", "angle_based"])
def test_uv_unwrap_yields_uvs(tmp_path, sphere_obj, method):
    resp, _, _ = run_op(tmp_path, "uv_unwrap", {"method": method}, {"mesh": sphere_obj}, name="uv_" + method)
    _check_response(resp)
    assert resp["ok"], resp["error"]
    rep = resp["metrics"]["uv"]
    assert rep["present"] and rep["islands"] >= 1 and rep["triangles"] == 1280
    assert rep["stretch_median"] >= 1.0 and rep["utilisation_pct"] > 5
    j = json.loads(_glb_json(out_of(resp, "mesh")["path"]))
    assert "TEXCOORD_0" in j["meshes"][0]["primitives"][0]["attributes"]


def _glb_json(path):
    with open(path, "rb") as f:
        f.read(12)
        n, _ = struct.unpack("<II", f.read(8))
        return f.read(n).decode()


# ------------------------------------------------------------------ bake
@needs_blender
def test_bake_normal_ao_orm_and_pbr_glb(tmp_path, high_low):
    high, low = high_low
    resp, _, _ = run_op(tmp_path, "bake", {"maps": ["normal", "ao", "orm", "base_color"], "size": 256, "samples": 4},
                        {"high": [high], "low": low})
    _check_response(resp)
    assert resp["ok"], resp["error"]
    for n in ("normal", "ao", "orm", "base_color"):
        assert png_size(out_of(resp, n)["path"]) == (256, 256)
    nm = resp["metrics"]["bake"]["normal"]
    assert nm["relief_pct"] > 5, "normal map is flat: bake did not pick up the high-poly detail"
    assert nm["std"] > 0.05
    assert resp["metrics"]["device"]
    j = json.loads(_glb_json(out_of(resp, "mesh")["path"]))
    mat = j["materials"][0]
    assert "normalTexture" in mat and "occlusionTexture" in mat
    assert "baseColorTexture" in mat["pbrMetallicRoughness"] and "metallicRoughnessTexture" in mat["pbrMetallicRoughness"]
    assert resp["outputs"][-1]["meta"]["tris"] == 80


@needs_blender
def test_bake_curvature_and_directx(tmp_path, high_low):
    high, low = high_low
    resp, _, _ = run_op(tmp_path, "bake", {"maps": ["curvature", "normal"], "size": 128, "samples": 2,
                        "normal_convention": "directx", "cycles_device": "cpu"}, {"high": high, "low": low})
    assert resp["ok"], resp["error"]
    assert out_of(resp, "normal")["meta"]["convention"] == "directx"
    assert out_of(resp, "curvature")["meta"]["std"] > 0.0


# ------------------------------------------------------------------ retopo / remesh / sculpt
@needs_blender
def test_retopo_reduces_faces(tmp_path, dense_obj):
    path, n = dense_obj
    resp, _, _ = run_op(tmp_path, "retopo", {"target_faces": 600}, {"mesh": path})
    _check_response(resp)
    assert resp["ok"], resp["error"]
    r = resp["metrics"]["retopo"]
    assert r["method"] == "quadriflow" and r["tris_before"] == n
    assert r["faces_after"] < r["faces_before"] / 10 and r["quad_pct"] > 80
    assert r["surface_error"]["max"] < 0.05


@needs_blender
def test_retopo_instant_meshes_plumbing_with_stub(tmp_path, sphere_obj):
    stub = tmp_path / "Instant Meshes"
    stub.write_text("#!/bin/sh\n# stub: copy input to the -o target\nin=$1; shift; while [ $# -gt 0 ]; do "
                    "[ \"$1\" = -o ] && out=$2; shift; done; cp \"$in\" \"$out\"\n")
    stub.chmod(0o755)
    resp, _, _ = run_op(tmp_path, "retopo", {"method": "instant_meshes", "instant_meshes_path": str(stub), "target_faces": 100},
                        {"mesh": sphere_obj}, name="retopo_im")
    assert resp["ok"], resp["error"]
    assert resp["metrics"]["retopo"]["method"] == "instant_meshes"


@needs_blender
def test_retopo_missing_instant_meshes_is_visible(tmp_path, sphere_obj):
    resp, _, _ = run_op(tmp_path, "retopo", {"method": "instant_meshes"}, {"mesh": sphere_obj}, name="retopo_nim")
    assert not resp["ok"] and resp["error"]["code"] == "model_missing"


@needs_blender
def test_remesh_voxel_and_sculpt_ops(tmp_path, sphere_obj):
    resp, _, _ = run_op(tmp_path, "remesh_voxel", {"voxel_size_rel": 0.05}, {"mesh": sphere_obj})
    assert resp["ok"], resp["error"]
    assert resp["metrics"]["remesh"]["faces_after"] > 100
    steps = [{"op": "smooth", "iterations": 2}, {"op": "decimate", "ratio": 0.25}, {"op": "multires", "levels": 1}]
    resp, _, _ = run_op(tmp_path, "sculpt_ops", {"steps": steps}, {"mesh": sphere_obj})
    assert resp["ok"], resp["error"]
    log = resp["metrics"]["steps"]
    assert log[1]["faces_after"] < log[1]["faces_before"] and log[2]["faces_after"] > log[2]["faces_before"]
    resp, _, _ = run_op(tmp_path, "sculpt_ops", {"steps": [{"op": "nope"}]}, {"mesh": sphere_obj}, name="sc_bad")
    assert resp["error"]["code"] == "bad_input"


# ------------------------------------------------------------------ assemble / export / rig
@needs_blender
def test_assemble_places_and_joins(tmp_path, sphere_obj):
    parts = [{"name": "a", "input": "mesh"},
             {"name": "b", "input": "mesh", "scale": 0.5, "place": {"relative_to": "a", "side": "+z"}}]
    resp, _, _ = run_op(tmp_path, "assemble", {"parts": parts, "join": True, "ground": True}, {"mesh": sphere_obj})
    _check_response(resp)
    assert resp["ok"], resp["error"]
    pm = resp["metrics"]["parts"]
    assert pm["a"]["bbox_min"][2] == pytest.approx(0, abs=1e-5)
    assert pm["b"]["bbox_min"][2] == pytest.approx(pm["a"]["bbox_max"][2], abs=1e-5)
    assert out_of(resp, "mesh")["meta"]["tris"] == 2 * 1280
    assert any(o["name"] == "blend" for o in resp["outputs"])


@needs_blender
def test_export_gltf_reloads_with_textures(tmp_path, high_low):
    high, low = high_low
    b, _, _ = run_op(tmp_path, "bake", {"maps": ["normal", "orm", "base_color"], "size": 64, "samples": 1,
                     "build_material": False, "cycles_device": "cpu"}, {"high": high, "low": low})
    assert b["ok"], b["error"]
    inputs = {"mesh": out_of(b, "mesh")["path"], "normal": out_of(b, "normal")["path"],
              "orm": out_of(b, "orm")["path"], "base_color": out_of(b, "base_color")["path"]}
    resp, _, _ = run_op(tmp_path, "export_gltf", {}, inputs)
    _check_response(resp)
    assert resp["ok"], resp["error"]
    m = out_of(resp, "mesh")["meta"]
    assert m["verify"]["ok"] and m["draco"] is False and m["gltf"]["textures"] == 3
    assert "KHR_draco_mesh_compression" not in m["gltf"]["extensions_used"]
    assert open(out_of(resp, "mesh")["path"], "rb").read(4) == b"glTF"


@needs_blender
def test_export_gltf_draco_opt_in(tmp_path, sphere_obj):
    resp, _, _ = run_op(tmp_path, "export_gltf", {"draco": True, "verify": False}, {"mesh": sphere_obj})
    assert resp["ok"], resp["error"]
    assert "KHR_draco_mesh_compression" in out_of(resp, "mesh")["meta"]["gltf"]["extensions_used"]


MANNEQUIN = '''
import bpy, hx
def box(loc, size): bpy.ops.mesh.primitive_cube_add(location=loc, scale=size)
box((0,0,1.1),(0.22,0.12,0.35)); box((0,0,1.65),(0.1,0.1,0.12))
box((-0.12,0,0.45),(0.08,0.08,0.45)); box((0.12,0,0.45),(0.08,0.08,0.45))
box((-0.65,0,1.35),(0.45,0.06,0.06)); box((0.65,0,1.35),(0.45,0.06,0.06))
bpy.ops.object.select_all(action="SELECT"); bpy.ops.object.join()
bpy.context.object.data.remesh_voxel_size = 0.03; bpy.ops.object.voxel_remesh()
bpy.ops.export_scene.gltf(filepath=hx.out_dir + "/man.glb", export_format="GLB")
'''


@needs_blender
def test_rig_humanoid_and_template(tmp_path):
    s, _, _ = run_op(tmp_path, "script", {"code": MANNEQUIN}, extra={"declared_outputs": ["man.glb"]}, name="mk_man")
    assert s["ok"], s["error"]
    man = out_of(s, "man")["path"]
    resp, _, _ = run_op(tmp_path, "rig", {}, {"mesh": man})
    _check_response(resp)
    assert resp["ok"], resp["error"]
    rg = resp["metrics"]["rig"]
    assert rg["generated"] and rg["deform_bones"] > 20 and rg["weight_coverage_pct"] > 95
    j = json.loads(_glb_json(out_of(resp, "mesh")["path"]))
    assert len(j["skins"]) == 1 and len(j["skins"][0]["joints"]) == rg["deform_bones"]
    resp2, _, _ = run_op(tmp_path, "rig", {"mode": "template", "blend": False}, {"mesh": man, "template": out_of(resp, "mesh")["path"]},
                         name="rig_tpl")
    assert resp2["ok"], resp2["error"]
    assert resp2["metrics"]["rig"]["weight_coverage_pct"] > 95


# ------------------------------------------------------------------ script + failure paths
@needs_blender
def test_script_op_runs_user_script(tmp_path):
    code = ("import bpy, hx\n"
            "n = hx.args['n']\n"
            "bpy.ops.mesh.primitive_uv_sphere_add(segments=n, ring_count=n)\n"
            "hx.progress(0.5, 'half')\n"
            "bpy.ops.export_scene.gltf(filepath=hx.out_dir + '/ball.glb', export_format='GLB')\n"
            "open(hx.out_dir + '/note.json', 'w').write('{\"seed\": %r}' % hx.seed)\n")
    resp, _, p = run_op(tmp_path, "script", {"code": code}, extra={"args": {"n": 12}, "declared_outputs": ["ball.glb", "note.json"]})
    _check_response(resp)
    assert resp["ok"], resp["error"]
    assert [o["name"] for o in resp["outputs"]] == ["ball", "note"]
    assert resp["outputs"][0]["kind"] == "mesh/glb"
    assert '@@hx {"progress": 0.5, "msg": "half"}' in p.stdout


@needs_blender
def test_script_file_from_request_and_error_codes(tmp_path):
    f = tmp_path / "s.py"
    f.write_text("import hx\nraise ValueError('boom from user script')\n")
    resp, _, _ = run_op(tmp_path, "script", extra={"script": str(f)}, name="s_err")
    _check_response(resp)
    assert not resp["ok"] and resp["error"]["code"] == "script_error" and "boom" in resp["error"]["message"]
    g = tmp_path / "g.py"
    g.write_text("x = 1\n")
    resp, _, _ = run_op(tmp_path, "script", extra={"script": str(g), "declared_outputs": ["nope.glb"]}, name="s_miss")
    assert resp["error"]["code"] == "outputs_missing"


@needs_blender
def test_failure_paths_return_schema_error_codes(tmp_path, sphere_obj):
    cases = [
        ("render_previews", {}, {}, "bad_input"),                                  # missing input
        ("render_previews", {"views": ["sideways"]}, {"mesh": sphere_obj}, "bad_input"),
        ("render_previews", {"bogus": 1}, {"mesh": sphere_obj}, "bad_input"),     # unknown param
        ("uv_unwrap", {"angle_limit_deg": "x"}, {"mesh": sphere_obj}, "bad_input"),
        ("uv_unwrap", {}, {"mesh": str(tmp_path / "missing.glb")}, "bad_input"),
        ("nope_op", {}, {"mesh": sphere_obj}, "bad_input"),
    ]
    garbage = tmp_path / "garbage.obj"
    garbage.write_text("this is not a mesh\n")
    cases.append(("export_gltf", {}, {"mesh": str(garbage)}, "bad_input"))
    for i, (op, params, inputs, code) in enumerate(cases):
        resp, _, p = run_op(tmp_path, op, params, inputs, name="fail%d" % i)
        _check_response(resp)
        assert resp["ok"] is False and resp["outputs"] == [], (op, resp)
        assert resp["error"]["code"] == code and resp["error"]["message"], (op, resp["error"])
        assert p.returncode == 1


@needs_blender
def test_health_op(tmp_path):
    resp, _, _ = run_op(tmp_path, "health")
    assert resp["ok"], resp["error"]
    m = resp["metrics"]
    assert m["blender"].startswith("5.2") and m["numpy"]
    assert m["addons"]["rigify"] is True


# ------------------------------------------------------------------ WP6 additions
@needs_blender
@pytest.mark.parametrize("method", ["quadriflow", "decimate"])
def test_retopo_target_tris_budget(tmp_path, dense_obj, method):
    path, n = dense_obj
    resp, _, _ = run_op(tmp_path, "retopo", {"method": method, "target_tris": 2000}, {"mesh": path}, name="rt_" + method)
    _check_response(resp)
    assert resp["ok"], resp["error"]
    r = resp["metrics"]["retopo"]
    assert r["method"] == method and 2000 * 0.6 <= r["tris_after"] <= 2000      # a budget is a ceiling
    assert r["surface_error"]["max"] < 0.05


@needs_blender
def test_export_gltf_packages_lods_and_collision(tmp_path, high_low, sphere_obj):
    high, low = high_low
    b, _, _ = run_op(tmp_path, "bake", {"maps": ["normal", "orm", "base_color"], "size": 64, "samples": 1,
                     "cycles_device": "cpu"}, {"high": high, "low": low})
    assert b["ok"], b["error"]
    lod = out_of(b, "mesh")["path"]
    inputs = {"mesh": lod, "normal": out_of(b, "normal")["path"], "orm": out_of(b, "orm")["path"],
              "base_color": out_of(b, "base_color")["path"], "lod1": lod, "lod2": low,
              "collision_hull": low, "collision_parts": sphere_obj}
    resp, _, _ = run_op(tmp_path, "export_gltf", {"name": "crate"}, inputs, name="pkg")
    _check_response(resp)
    assert resp["ok"], resp["error"]
    m = out_of(resp, "mesh")["meta"]
    assert [l["node"] for l in m["lods"]] == ["crate_LOD0", "crate_LOD1", "crate_LOD2"]
    assert m["collision"]["nodes"] == ["UCX_crate_hull", "UCX_crate_00"] and m["verify"]["ok"]
    assert m["gltf"]["textures"] == 3
    assert any("crate_LOD2 has no UVs" in w for w in resp["warnings"])          # low.obj has no UVs
    j = json.loads(open(out_of(resp, "mesh")["path"], "rb").read()[20:20 + struct.unpack(
        "<I", open(out_of(resp, "mesh")["path"], "rb").read()[12:16])[0]])
    nodes = {n["name"]: n for n in j["nodes"]}
    assert nodes["crate"]["extras"]["hx_lods"] == ["crate_LOD0", "crate_LOD1", "crate_LOD2"]
    assert nodes["crate_LOD2"]["extras"] == {"hx_role": "lod", "hx_lod": 2}
    assert nodes["UCX_crate_00"]["extras"]["hx_collision"] == "convex_part"
    assert "material" not in j["meshes"][nodes["UCX_crate_hull"]["mesh"]]["primitives"][0]
    lod_mats = [j["meshes"][nodes[n]["mesh"]]["primitives"][0]["material"] for n in ("crate_LOD0", "crate_LOD1")]
    assert lod_mats[0] == lod_mats[1]                                              # one shared PBR material


@needs_blender
def test_render_previews_uv_checker_on_a_uv_mesh(tmp_path, high_low):
    high, low = high_low
    u, _, _ = run_op(tmp_path, "uv_unwrap", {}, {"mesh": low}, name="uvc_unwrap")
    assert u["ok"], u["error"]
    resp, _, _ = run_op(tmp_path, "render_previews", {"views": ["iso"], "size": 128, "contact": False,
                        "variants": ["uv_checker"], "renderer": "workbench"}, {"mesh": out_of(u, "mesh")["path"]},
                        name="uvc")
    _check_response(resp)
    assert resp["ok"], resp["error"]
    assert png_size(out_of(resp, "uv_checker_iso")["path"]) == (128, 128)
