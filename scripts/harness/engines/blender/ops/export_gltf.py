"""export_gltf: GLB with PBR materials (Draco OFF by default). Optional texture inputs (base_color, normal, orm,
emissive: image files) are wired into one Principled material on every mesh. The file is re-imported to verify."""
import os

import bpy

from . import _lib
from ._lib import OpError


def run(req, P):
    _lib.reset_scene()
    objs, meshes = _lib.load_mesh_input(req)
    warnings = []
    tex = {k: _lib.input_paths(req, k)[0] for k in ("base_color", "normal", "orm", "emissive")
           if k in req.get("inputs", {})}
    if tex:
        _lib.assign_material(meshes, _lib.build_pbr_material("pbr", **tex))
    out = req["dirs"]["out"]
    os.makedirs(out, exist_ok=True)
    ext = ".glb" if P["format"] == "glb" else ".gltf"
    path = os.path.join(out, P["name"] + ext)
    export_objs = [o for o in objs if o.type in ("MESH", "ARMATURE", "EMPTY")]
    _lib.export_glb(path, export_objs, P["draco"], P["draco_level"], P["y_up"], P["apply_modifiers"],
                    "GLB" if P["format"] == "glb" else "GLTF_SEPARATE")
    before = _lib.stats(meshes)
    meta = {"draco": P["draco"], "tris": before["tris"], "verts": before["verts"]}
    if P["format"] == "glb":
        j = _lib.glb_json(path)
        meta["gltf"] = {"meshes": len(j.get("meshes", [])), "materials": len(j.get("materials", [])),
                        "textures": len(j.get("textures", [])), "images": len(j.get("images", [])),
                        "animations": len(j.get("animations", [])), "skins": len(j.get("skins", [])),
                        "extensions_used": j.get("extensionsUsed", [])}
        if tex and not meta["gltf"]["textures"]:
            warnings.append("textures were given but none were exported")
    if P["verify"]:
        _lib.reset_scene()
        _, re_meshes = _lib.import_meshes([path])
        after = _lib.stats(re_meshes)
        meta["verify"] = {"tris": after["tris"], "verts": after["verts"], "ok": after["tris"] == before["tris"]}
        if not meta["verify"]["ok"]:
            raise OpError("engine_error", "re-import mismatch: %d tris exported, %d read back" % (before["tris"], after["tris"]))
    outs = [_lib.out_item("mesh", path, "mesh/glb" if ext == ".glb" else "mesh/gltf", meta)]
    return {"outputs": outs, "warnings": warnings, "metrics": {"export": meta}}
