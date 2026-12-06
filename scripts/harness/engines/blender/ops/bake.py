"""bake: high -> low texture bake with Cycles (normal, AO, curvature, base colour, ORM) + PBR low-poly GLB.

Inputs: ``high`` (mesh, may be several files), ``low`` (mesh). The low mesh needs UVs (auto smart-project when
missing). Cage = ``cage_extrusion`` x bbox diagonal. Curvature uses Cycles' Pointiness (mid-grey = flat).
Colour maps of the high mesh come from its Principled materials (missing -> roughness 0.5, metallic 0).
"""
import os

import bpy
import numpy as np

from . import _lib, uv_unwrap
from ._lib import OpError


def _principled(mat):
    if not mat or not mat.use_nodes:
        return None
    for n in mat.node_tree.nodes:
        if n.type == "BSDF_PRINCIPLED":
            return n
    return None


def _proxy_material(src, socket, default):
    """Copy of ``src`` whose surface emits the Principled ``socket`` (so Cycles EMIT bake reads it raw)."""
    m = src.copy() if (src and src.use_nodes) else bpy.data.materials.new("hx_proxy")
    m.use_nodes = True
    nt = m.node_tree
    out = next((n for n in nt.nodes if n.type == "OUTPUT_MATERIAL"), None) or nt.nodes.new("ShaderNodeOutputMaterial")
    em = nt.nodes.new("ShaderNodeEmission")
    bsdf = _principled(m)
    if socket == "curvature":
        g = nt.nodes.new("ShaderNodeNewGeometry")
        ramp = nt.nodes.new("ShaderNodeValToRGB")
        ramp.color_ramp.elements[0].position, ramp.color_ramp.elements[1].position = 0.25, 0.75
        nt.links.new(g.outputs["Pointiness"], ramp.inputs["Fac"])
        nt.links.new(ramp.outputs["Color"], em.inputs["Color"])
    else:
        s = bsdf.inputs[socket] if bsdf else None
        if s is not None and s.is_linked:
            nt.links.new(s.links[0].from_socket, em.inputs["Color"])
        else:
            v = s.default_value if s is not None else default
            em.inputs["Color"].default_value = tuple(v) if hasattr(v, "__len__") else (v, v, v, 1)
    nt.links.new(em.outputs["Emission"], out.inputs["Surface"])
    return m


def _proxies(highs, socket, default):
    ps = []
    for h in highs:
        p = h.copy()
        p.data = h.data.copy()
        mats = [s.material for s in h.material_slots] or [None]
        p.data.materials.clear()
        for m in mats:
            p.data.materials.append(_proxy_material(m, socket, default))
        bpy.context.scene.collection.objects.link(p)
        ps.append(p)
    return ps


def _new_image(name, size, cs):
    img = bpy.data.images.new(name, size, size, alpha=False, float_buffer=False)
    img.colorspace_settings.name = cs
    return img


def _target(low, img):
    mat = bpy.data.materials.new("hx_bake_target")
    mat.use_nodes = True
    nt = mat.node_tree
    node = nt.nodes.new("ShaderNodeTexImage")
    node.image = img
    for n in nt.nodes:
        n.select = False
    node.select = True
    nt.nodes.active = node
    low.data.materials.clear()
    low.data.materials.append(mat)
    return mat


def _bake(low, sources, btype, img, P, extr, ray):
    _target(low, img)
    sc = bpy.context.scene
    b = sc.render.bake
    b.use_selected_to_active = True
    b.cage_extrusion, b.max_ray_distance = extr, ray
    b.margin, b.margin_type = P["margin_px"], "EXTEND"
    b.use_clear = True
    b.target = "IMAGE_TEXTURES"
    b.normal_space = "TANGENT"
    b.normal_r, b.normal_g, b.normal_b = "POS_X", "POS_Y", "POS_Z"
    if P["normal_convention"] == "directx":
        b.normal_g = "NEG_Y"
    _lib.select_only(sources + [low], low)
    low.hide_set(False)
    res = DEV.call(lambda: bpy.ops.object.bake(type=btype))
    if "FINISHED" not in res:
        raise OpError("engine_error", "Cycles bake %s did not finish: %s" % (btype, res))


DEV = None


def _px(img):
    a = np.empty(len(img.pixels), dtype=np.float32)
    img.pixels.foreach_get(a)
    return a.reshape(img.size[1], img.size[0], 4)


def _save(img, path):
    img.filepath_raw = path
    img.file_format = "PNG"
    img.save()
    return path


def run(req, P):
    out = req["dirs"]["out"]
    os.makedirs(out, exist_ok=True)
    _lib.reset_scene()
    _, highs = _lib.import_meshes(_lib.input_paths(req, "high"))
    _, lows = _lib.import_meshes(_lib.input_paths(req, "low"))
    warnings = []
    _lib.apply_modifiers_and_transforms(highs)
    low = _lib.join_meshes(lows, "low")
    diag = _lib.diag(highs)
    sc = bpy.context.scene
    dev = _lib.CyclesDevice(sc, P["cycles_device"])
    global DEV
    DEV = dev
    sc.cycles.samples = P["samples"]
    sc.cycles.use_denoising = False
    sc.world.light_settings.distance = diag * P["ao_distance"]
    if not len(low.data.uv_layers):
        if not P["unwrap_if_missing"]:
            raise OpError("bad_input", "low mesh has no UVs (unwrap_if_missing is false)")
        uv_unwrap.unwrap(low, {"method": "smart_project", "angle_limit_deg": 66, "island_margin": 0.01,
                               "unwrap_method": "ANGLE_BASED", "replace_existing": True, "pack": True})
        warnings.append("low mesh had no UVs: smart-projected automatically")
    if len(highs) > 1:
        high_src = [_lib.join_meshes(highs, "high")]
    else:
        high_src = highs
    extr, ray = diag * P["cage_extrusion"], diag * P["max_ray_distance"]
    S = P["size"]
    maps = list(dict.fromkeys(P["maps"]))
    need = set(maps)
    if "orm" in need:
        need.add("ao")
    imgs, paths, meta = {}, {}, {}
    import time
    secs = {}

    def do(name, btype, sources, cs):
        t = time.time()
        img = _new_image("hx_" + name, S, cs)
        _bake(low, sources, btype, img, P, extr, ray)
        imgs[name] = img
        secs[name] = round(time.time() - t, 2)

    if "normal" in need:
        do("normal", "NORMAL", high_src, "Non-Color")
    if "ao" in need:
        do("ao", "AO", high_src, "Non-Color")
    proxies = []
    try:
        if "curvature" in need:
            px = _proxies(high_src, "curvature", 0.5)
            proxies += px
            do("curvature", "EMIT", px, "Non-Color")
        if "base_color" in need:
            px = _proxies(high_src, "Base Color", (0.8, 0.8, 0.8, 1))
            proxies += px
            do("base_color", "EMIT", px, "sRGB")
        if "orm" in need:
            px = _proxies(high_src, "Roughness", 0.5)
            proxies += px
            do("roughness", "EMIT", px, "Non-Color")
            px = _proxies(high_src, "Metallic", 0.0)
            proxies += px
            do("metallic", "EMIT", px, "Non-Color")
    finally:
        _lib.delete_objects(proxies)

    if "orm" in need:
        o, r, m = _px(imgs["ao"]), _px(imgs["roughness"]), _px(imgs["metallic"])
        orm = _new_image("hx_orm", S, "Non-Color")
        a = np.ones_like(o)
        a[..., 0], a[..., 1], a[..., 2] = o[..., 0], r[..., 0], m[..., 0]
        orm.pixels.foreach_set(a.ravel())
        imgs["orm"] = orm

    outputs = []
    for name in maps:
        img = imgs[name]
        p = _save(img, os.path.join(out, name + ".png"))
        a = _px(img)[..., :3]
        info = {"size": [S, S], "colorspace": img.colorspace_settings.name, "mean": [round(float(x), 4) for x in a.reshape(-1, 3).mean(0)],
                "std": round(float(a.std()), 5)}
        if name == "normal":
            flat_dev = np.abs(a - np.array([0.5, 0.5, 1.0]))
            info["relief_pct"] = round(100.0 * float((flat_dev.max(-1) > 0.02).mean()), 3)
            info["convention"] = P["normal_convention"]
            if info["relief_pct"] < 0.1:
                warnings.append("normal map is flat: high and low meshes may not overlap, or the cage is too small")
        outputs.append(_lib.out_item(name, p, "texture", info))
        meta[name] = info
    # PBR low-poly mesh using the baked maps
    if P["build_material"]:
        tex = {k: os.path.join(out, k + ".png") for k in ("base_color", "normal", "orm") if k in maps}
        if tex:
            mat = _lib.build_pbr_material("baked", **tex)
            _lib.assign_material([low], mat)
    outputs += _lib.mesh_outputs(req, [low], P, name="low", extra_meta={"bake": meta})
    warnings += ["bake device: " + n for n in dev.notes]
    return {"outputs": outputs, "warnings": warnings,
            "metrics": {"bake": meta, "device": dev.label, "seconds_per_map": secs, "samples": P["samples"],
                        "cage_extrusion_abs": extr}}
