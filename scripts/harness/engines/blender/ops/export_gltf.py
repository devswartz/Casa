"""export_gltf: GLB with PBR materials (Draco OFF by default). Optional texture inputs (base_color, normal, orm,
emissive: image files) are wired into one Principled material on every mesh. The file is re-imported to verify.

Game packaging (game.asset): optional mesh inputs ``lod1`` .. ``lod3``, ``collision_hull`` and
``collision_parts`` put LODs and collision into the same file, as nodes under one root Empty ``<name>``:

- ``<name>_LOD0`` (the ``mesh`` input) .. ``<name>_LOD3``: render meshes, all with LOD0's material (or the texture
  inputs). Node extras: ``{"hx_role": "lod", "hx_lod": i}``. The ``_LOD<n>`` suffix is what Unity's and Godot's
  importers group into LODs.
- ``UCX_<name>_NN``: convex collision parts (CoACD), and ``UCX_<name>_hull`` the single convex hull; no
  material. Extras ``{"hx_role": "collision", "hx_collision": "convex_part"|"hull"}``. ``UCX_`` is Unreal's
  convex-collision prefix; other engines read the extras or the name.
The root's extras list the LOD and collision node names. Collision meshes must be in the same coordinate frame
as the render mesh (geometry ``lods``/``collision`` with ``format:"glb"`` keep it).
"""
import os

import bpy

from . import _lib
from ._lib import OpError

LODS = ("lod1", "lod2", "lod3")
WARN = []


def _import_joined(req, key, name):
    _, ms = _lib.import_meshes(_lib.input_paths(req, key))
    leftovers = [o for o in bpy.data.objects if o.type == "EMPTY" and not o.children]
    o = _lib.join_meshes(ms, name)
    _lib.delete_objects(leftovers)
    return o


def _package(req, P, objs, meshes, tex_mat):
    name = P["name"]
    root = bpy.data.objects.new(name, None)
    bpy.context.scene.collection.objects.link(root)
    lod0 = _lib.join_meshes(meshes, name + "_LOD0")
    _lib.delete_objects([o for o in bpy.data.objects if o.type == "EMPTY" and o is not root])
    mats = [s.material for s in lod0.material_slots if s.material]
    lod0["hx_role"], lod0["hx_lod"] = "lod", 0
    lod0.parent = root
    lods, cols = [lod0.name], []
    for i, key in enumerate(LODS, start=1):
        if key not in req.get("inputs", {}):
            continue
        o = _import_joined(req, key, "%s_LOD%d" % (name, i))
        o.data.materials.clear()
        for m in ([tex_mat] if tex_mat else mats):
            o.data.materials.append(m)
        o["hx_role"], o["hx_lod"] = "lod", i
        o.parent = root
        if (tex_mat or mats) and not len(o.data.uv_layers):
            WARN.append("%s has no UVs: its textures cannot map (decimate LODs with a UV-preserving backend)" % o.name)
        lods.append(o.name)
    for key, kind in (("collision_hull", "hull"), ("collision_parts", "convex_part")):
        if key not in req.get("inputs", {}):
            continue
        _, ms = _lib.import_meshes(_lib.input_paths(req, key))
        _lib.apply_modifiers_and_transforms(ms)
        _lib.delete_objects([o for o in bpy.data.objects if o.type == "EMPTY" and o is not root])
        for j, o in enumerate(sorted(ms, key=lambda o: o.name)):
            o.name = "UCX_%s_hull" % name if kind == "hull" else "UCX_%s_%02d" % (name, j)
            o.data.name = o.name
            o.data.materials.clear()
            o["hx_role"], o["hx_collision"] = "collision", kind
            o.parent = root
            cols.append(o.name)
    root["hx_lods"] = lods
    root["hx_collision"] = cols
    return [root] + [o for o in bpy.data.objects if o.parent is root], lods, cols


def run(req, P):
    _lib.reset_scene()
    objs, meshes = _lib.load_mesh_input(req)
    warnings = WARN
    del WARN[:]
    tex = {k: _lib.input_paths(req, k)[0] for k in ("base_color", "normal", "orm", "emissive")
           if k in req.get("inputs", {})}
    tex_mat = None
    if tex:
        tex_mat = _lib.build_pbr_material("pbr", **tex)
        _lib.assign_material(meshes, tex_mat)
    packaged = any(k in req.get("inputs", {}) for k in LODS + ("collision_hull", "collision_parts"))
    lods, cols = [], []
    if packaged:
        export_objs, lods, cols = _package(req, P, objs, meshes, tex_mat)
        meshes = [o for o in export_objs if o.type == "MESH"]
    else:
        export_objs = [o for o in objs if o.type in ("MESH", "ARMATURE", "EMPTY")]
    out = req["dirs"]["out"]
    os.makedirs(out, exist_ok=True)
    ext = ".glb" if P["format"] == "glb" else ".gltf"
    path = os.path.join(out, P["name"] + ext)
    _lib.export_glb(path, export_objs, P["draco"], P["draco_level"], P["y_up"], P["apply_modifiers"],
                    "GLB" if P["format"] == "glb" else "GLTF_SEPARATE", extra={"export_extras": True})
    before = _lib.stats(meshes)
    meta = {"draco": P["draco"], "tris": before["tris"], "verts": before["verts"]}
    if packaged:
        lod_tris = {o.name: _lib.stats([o])["tris"] for o in meshes if o.get("hx_role") == "lod"}
        meta["lods"] = [{"node": n, "tris": lod_tris[n]} for n in lods]
        meta["collision"] = {"nodes": cols, "count": len(cols)}
        if len(lods) > 1 and any(lod_tris[lods[i]] > lod_tris[lods[i - 1]] for i in range(1, len(lods))):
            warnings.append("LOD triangle counts are not decreasing: %s" % [lod_tris[n] for n in lods])
    if P["format"] == "glb":
        j = _lib.glb_json(path)
        meta["gltf"] = {"meshes": len(j.get("meshes", [])), "materials": len(j.get("materials", [])),
                        "textures": len(j.get("textures", [])), "images": len(j.get("images", [])),
                        "animations": len(j.get("animations", [])), "skins": len(j.get("skins", [])),
                        "nodes": len(j.get("nodes", [])), "extensions_used": j.get("extensionsUsed", [])}
        if tex and not meta["gltf"]["textures"]:
            warnings.append("textures were given but none were exported")
    if P["verify"]:
        _lib.reset_scene()
        _, re_meshes = _lib.import_meshes([path])
        after = _lib.stats(re_meshes)
        meta["verify"] = {"tris": after["tris"], "verts": after["verts"], "ok": after["tris"] == before["tris"]}
        if packaged:
            meta["verify"]["lod_nodes"] = sorted(o.name for o in re_meshes if "_LOD" in o.name)
            meta["verify"]["ok"] = meta["verify"]["ok"] and len(meta["verify"]["lod_nodes"]) == len(lods)
        if not meta["verify"]["ok"]:
            raise OpError("engine_error", "re-import mismatch: %d tris exported, %d read back (%s)"
                          % (before["tris"], after["tris"], meta["verify"]))
    outs = [_lib.out_item("mesh", path, "mesh/glb" if ext == ".glb" else "mesh/gltf", meta)]
    return {"outputs": outs, "warnings": warnings, "metrics": {"export": meta}}
