"""Shared helpers for the blender engine ops. Runs inside Blender's Python (bpy, numpy available)."""
import json
import math
import os
import sys

import bpy
import mathutils

OPS_DIR = os.path.dirname(os.path.abspath(__file__))


class OpError(Exception):
    """An op failure that maps onto an adapter error code (bad_input, engine_error, ...)."""

    def __init__(self, code, message, detail=None):
        super().__init__(message)
        self.code, self.message, self.detail = code, message, detail


# ---------------------------------------------------------------- params (mini JSON Schema subset)
_TYPES = {"string": str, "boolean": bool, "array": (list, tuple), "object": dict, "null": type(None),
          "integer": int, "number": (int, float)}


def _check(value, schema, path):
    t = schema.get("type")
    if t:
        ok = False
        for tt in (t if isinstance(t, list) else [t]):
            if tt in ("integer", "number") and isinstance(value, bool):
                continue
            if tt == "integer" and isinstance(value, float) and value.is_integer():
                value, ok = int(value), True
            elif isinstance(value, _TYPES[tt]):
                ok = True
        if not ok:
            raise OpError("bad_input", "param %s: expected %s, got %r" % (path, t, value))
    if "enum" in schema and value not in schema["enum"]:
        raise OpError("bad_input", "param %s: %r not one of %s" % (path, value, schema["enum"]))
    if isinstance(value, (int, float)) and not isinstance(value, bool):
        if "minimum" in schema and value < schema["minimum"]:
            raise OpError("bad_input", "param %s: %r < minimum %r" % (path, value, schema["minimum"]))
        if "maximum" in schema and value > schema["maximum"]:
            raise OpError("bad_input", "param %s: %r > maximum %r" % (path, value, schema["maximum"]))
    if isinstance(value, (list, tuple)):
        if "minItems" in schema and len(value) < schema["minItems"]:
            raise OpError("bad_input", "param %s: needs >= %d items" % (path, schema["minItems"]))
        if "items" in schema:
            value = [_check(v, schema["items"], "%s[%d]" % (path, i)) for i, v in enumerate(value)]
    if isinstance(value, dict) and "properties" in schema:
        value = apply_schema(value, schema, path)
    return value


def apply_schema(obj, schema, path="params"):
    """Validate ``obj`` against the supported schema subset, fill defaults, reject unknown keys."""
    props = schema.get("properties", {})
    if schema.get("additionalProperties") is False:
        for k in obj:
            if k not in props:
                raise OpError("bad_input", "unknown parameter %s.%s (known: %s)" % (path, k, ", ".join(sorted(props))))
    out = dict(obj)
    for k in schema.get("required", []):
        if k not in obj:
            raise OpError("bad_input", "missing required parameter %s.%s" % (path, k))
    for k, sub in props.items():
        if k in obj:
            out[k] = _check(obj[k], sub, "%s.%s" % (path, k))
        elif "default" in sub:
            out[k] = sub["default"]
    return out


def load_params(op, params):
    p = os.path.join(OPS_DIR, op + ".schema.json")
    with open(p, "r", encoding="utf-8") as f:
        schema = json.load(f)
    return apply_schema(params or {}, schema)


# ---------------------------------------------------------------- files
KINDS = {".glb": "mesh/glb", ".gltf": "mesh/gltf", ".obj": "mesh/obj", ".stl": "mesh/stl", ".ply": "mesh/ply",
         ".fbx": "mesh/fbx", ".blend": "blend", ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg",
         ".exr": "image/exr", ".json": "data/json", ".mp4": "video/mp4"}


def kind_for(path):
    return KINDS.get(os.path.splitext(path)[1].lower(), "file")


def out_item(name, path, kind=None, meta=None):
    if not os.path.isfile(path):
        raise OpError("outputs_missing", "output %s was not written: %s" % (name, path))
    it = {"name": name, "path": os.path.abspath(path), "kind": kind or kind_for(path)}
    meta = dict(meta or {})
    meta["bytes"] = os.path.getsize(path)
    it["meta"] = meta
    return it


def input_paths(req, key, required=True):
    v = req.get("inputs", {}).get(key)
    if v is None:
        if required:
            raise OpError("bad_input", "missing input %r (inputs given: %s)" % (key, ", ".join(req.get("inputs", {})) or "none"))
        return []
    paths = v if isinstance(v, list) else [v]
    for p in paths:
        if not os.path.isfile(p):
            raise OpError("bad_input", "input %r is not a file: %s" % (key, p))
    return paths


# ---------------------------------------------------------------- scene
def reset_scene():
    bpy.ops.wm.read_factory_settings(use_empty=True)
    if bpy.context.scene.world is None:
        bpy.context.scene.world = bpy.data.worlds.new("World")


def deselect_all():
    for o in list(bpy.context.view_layer.objects):
        if o is not None:  # a just-removed object can linger as None until the next update
            o.select_set(False)


def select_only(objs, active=None):
    deselect_all()
    for o in objs:
        o.select_set(True)
    bpy.context.view_layer.objects.active = active or (objs[0] if objs else None)


def set_mode(mode):
    if bpy.context.object is not None and bpy.context.object.mode != mode:
        bpy.ops.object.mode_set(mode=mode)


def _import_one(path):
    ext = os.path.splitext(path)[1].lower()
    try:
        if ext in (".glb", ".gltf"):
            bpy.ops.import_scene.gltf(filepath=path)
        elif ext == ".obj":
            bpy.ops.wm.obj_import(filepath=path)
        elif ext == ".stl":
            bpy.ops.wm.stl_import(filepath=path)
        elif ext == ".ply":
            bpy.ops.wm.ply_import(filepath=path)
        elif ext == ".fbx":
            bpy.ops.import_scene.fbx(filepath=path)
        elif ext == ".blend":
            with bpy.data.libraries.load(path, link=False) as (src, dst):
                dst.objects = list(src.objects)
            for o in dst.objects:
                if o is not None:
                    bpy.context.scene.collection.objects.link(o)
        else:
            raise OpError("bad_input", "unsupported mesh format %r (glb/gltf/obj/stl/ply/fbx/blend)" % ext)
    except OpError:
        raise
    except Exception as e:  # importer failure on a corrupt/odd file
        raise OpError("bad_input", "could not import %s: %s" % (os.path.basename(path), e))


def import_file(path):
    """Import any supported file; returns the list of new objects."""
    before = set(bpy.data.objects.keys())
    _import_one(path)
    return [o for o in bpy.data.objects if o.name not in before]


def import_meshes(paths):
    """Import files, return (all new objects, mesh objects). Fails bad_input if no mesh results."""
    objs = []
    for p in paths:
        objs += import_file(p)
    meshes = [o for o in objs if o.type == "MESH"]
    if not meshes:
        raise OpError("bad_input", "no mesh objects found in %s" % ", ".join(os.path.basename(p) for p in paths))
    return objs, meshes


def load_mesh_input(req, key="mesh"):
    return import_meshes(input_paths(req, key))


def apply_modifiers_and_transforms(objs):
    """Bake modifiers + world transform into mesh data (parents are cleared, keeping the pose)."""
    dg = bpy.context.evaluated_depsgraph_get()
    for o in objs:
        if o.type != "MESH":
            continue
        ev = o.evaluated_get(dg)
        me = bpy.data.meshes.new_from_object(ev, depsgraph=dg)
        mw = o.matrix_world.copy()
        o.modifiers.clear()
        o.parent = None
        o.data = me
        o.data.transform(mw)
        o.matrix_world = mathutils.Matrix.Identity(4)


def join_meshes(objs, name="mesh"):
    """Apply transforms and join into one object. Returns it."""
    meshes = [o for o in objs if o.type == "MESH"]
    apply_modifiers_and_transforms(meshes)
    if len(meshes) > 1:
        select_only(meshes, meshes[0])
        bpy.ops.object.join()
    o = bpy.context.view_layer.objects.active if len(meshes) > 1 else meshes[0]
    o.name = name
    o.data.name = name
    return o


def delete_objects(objs):
    for o in list(objs):
        try:
            bpy.data.objects.remove(o, do_unlink=True)
        except ReferenceError:
            pass
    bpy.context.view_layer.update()


def bbox(objs):
    """World-space AABB over mesh objects: (min Vector, max Vector)."""
    import numpy as np
    lo = np.full(3, np.inf)
    hi = np.full(3, -np.inf)
    for o in objs:
        if o.type != "MESH" or not o.data.vertices:
            continue
        n = len(o.data.vertices)
        co = np.empty(n * 3, dtype=np.float32)
        o.data.vertices.foreach_get("co", co)
        co = co.reshape(-1, 3).astype(np.float64)
        m = np.array(o.matrix_world)
        w = co @ m[:3, :3].T + m[:3, 3]
        lo = np.minimum(lo, w.min(0))
        hi = np.maximum(hi, w.max(0))
    if not np.isfinite(lo).all():
        raise OpError("bad_input", "mesh has no vertices")
    return mathutils.Vector(lo.tolist()), mathutils.Vector(hi.tolist())


def diag(objs):
    lo, hi = bbox(objs)
    return (hi - lo).length


def stats(objs):
    dg = bpy.context.evaluated_depsgraph_get()
    v = f = t = 0
    uv = False
    mats = set()
    for o in objs:
        if o.type != "MESH":
            continue
        me = o.evaluated_get(dg).to_mesh()
        me.calc_loop_triangles()
        v += len(me.vertices)
        f += len(me.polygons)
        t += len(me.loop_triangles)
        uv = uv or len(me.uv_layers) > 0
        o.evaluated_get(dg).to_mesh_clear()
        mats.update(m.name for m in o.data.materials if m)
    lo, hi = bbox(objs)
    return {"verts": v, "faces": f, "tris": t, "uv": uv, "materials": len(mats),
            "bbox_min": [round(x, 6) for x in lo], "bbox_max": [round(x, 6) for x in hi],
            "size": [round(x, 6) for x in (hi - lo)]}


def clean_mesh(obj, merge_dist=1e-6):
    """Merge-by-distance and recalc normals; returns removed vertex count."""
    import bmesh
    bm = bmesh.new()
    bm.from_mesh(obj.data)
    n0 = len(bm.verts)
    bmesh.ops.remove_doubles(bm, verts=bm.verts, dist=merge_dist)
    bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
    bm.to_mesh(obj.data)
    bm.free()
    return n0 - len(obj.data.vertices)


# ---------------------------------------------------------------- export
def export_glb(path, objs=None, draco=False, draco_level=6, y_up=True, apply_modifiers=True, fmt="GLB", extra=None):
    objs = objs if objs is not None else [o for o in bpy.data.objects if o.type in ("MESH", "ARMATURE", "EMPTY")]
    select_only(objs, objs[0] if objs else None)
    kw = dict(filepath=path, export_format=fmt, use_selection=True, export_apply=apply_modifiers,
              export_yup=y_up, export_materials="EXPORT",
              export_draco_mesh_compression_enable=bool(draco))
    if draco:
        kw["export_draco_mesh_compression_level"] = int(draco_level)
    kw.update(extra or {})
    try:
        r = bpy.ops.export_scene.gltf(**kw)
    except Exception as e:
        raise OpError("engine_error", "glTF export failed: %s" % e)
    if "FINISHED" not in r or not os.path.isfile(path):
        raise OpError("engine_error", "glTF export did not finish (%s)" % (r,))
    return path


def save_blend(path):
    bpy.ops.wm.save_as_mainfile(filepath=path, compress=True)
    return path


def mesh_outputs(req, objs, P, blend_default=False, name="mesh", extra_meta=None):
    """Standard output of a mesh-producing op: <name>.glb (+ scene.blend when P['blend'])."""
    out_dir = req["dirs"]["out"]
    os.makedirs(out_dir, exist_ok=True)
    meta = stats([o for o in objs if o.type == "MESH"])
    meta.update(extra_meta or {})
    glb = export_glb(os.path.join(out_dir, name + ".glb"), objs)
    res = [out_item("mesh", glb, "mesh/glb", meta)]
    if P.get("blend", blend_default):
        res.append(out_item("blend", save_blend(os.path.join(out_dir, "scene.blend")), "blend"))
    return res


# ---------------------------------------------------------------- materials
def ensure_materials(objs):
    """Give material-less meshes a neutral material (using a colour attribute when present)."""
    default = None
    for o in objs:
        if o.type != "MESH" or any(s.material for s in o.material_slots):
            continue
        me = o.data
        m = bpy.data.materials.new("hx_default")
        m.use_nodes = True
        bsdf = m.node_tree.nodes.get("Principled BSDF")
        if len(me.color_attributes):
            n = m.node_tree.nodes.new("ShaderNodeAttribute")
            n.attribute_name = me.color_attributes[0].name
            m.node_tree.links.new(n.outputs["Color"], bsdf.inputs["Base Color"])
        else:
            bsdf.inputs["Base Color"].default_value = (0.75, 0.75, 0.75, 1)
            bsdf.inputs["Roughness"].default_value = 0.6
        me.materials.append(m)
        default = m
    return default


def load_image(path, colorspace="sRGB"):
    img = bpy.data.images.load(path, check_existing=False)
    img.colorspace_settings.name = colorspace
    return img


def _glb_output_group():
    name = "glTF Material Output"
    ng = bpy.data.node_groups.get(name)
    if ng is None:
        ng = bpy.data.node_groups.new(name, "ShaderNodeTree")
        ng.interface.new_socket("Occlusion", in_out="INPUT", socket_type="NodeSocketFloat")
    return ng


def build_pbr_material(name, base_color=None, normal=None, orm=None, emissive=None):
    """Principled material from image files. ``orm`` = occlusion(R) roughness(G) metallic(B)."""
    m = bpy.data.materials.new(name)
    m.use_nodes = True
    nt = m.node_tree
    bsdf = nt.nodes["Principled BSDF"]
    L = nt.links

    def tex(path, cs, y):
        n = nt.nodes.new("ShaderNodeTexImage")
        n.image = load_image(path, cs)
        n.location = (-700, y)
        return n

    if base_color:
        L.new(tex(base_color, "sRGB", 300).outputs["Color"], bsdf.inputs["Base Color"])
    if normal:
        nm = nt.nodes.new("ShaderNodeNormalMap")
        nm.location = (-300, -300)
        L.new(tex(normal, "Non-Color", -300).outputs["Color"], nm.inputs["Color"])
        L.new(nm.outputs["Normal"], bsdf.inputs["Normal"])
    if orm:
        sep = nt.nodes.new("ShaderNodeSeparateColor")
        sep.location = (-300, 0)
        L.new(tex(orm, "Non-Color", 0).outputs["Color"], sep.inputs["Color"])
        L.new(sep.outputs["Green"], bsdf.inputs["Roughness"])
        L.new(sep.outputs["Blue"], bsdf.inputs["Metallic"])
        g = nt.nodes.new("ShaderNodeGroup")
        g.node_tree = _glb_output_group()
        g.location = (0, -500)
        L.new(sep.outputs["Red"], g.inputs["Occlusion"])
    if emissive:
        L.new(tex(emissive, "sRGB", -600).outputs["Color"], bsdf.inputs["Emission Color"])
        bsdf.inputs["Emission Strength"].default_value = 1.0
    return m


def assign_material(objs, mat):
    for o in objs:
        if o.type == "MESH":
            o.data.materials.clear()
            o.data.materials.append(mat)


# ---------------------------------------------------------------- Cycles device
class CyclesDevice:
    """Cycles device ladder. OptiX is listed on cards without RT cores (e.g. T1000) and then fails at the first
    render, so every Cycles call goes through ``call()`` which steps OPTIX -> CUDA -> CPU on a RuntimeError."""

    def __init__(self, scene, want="auto"):
        self.scene, self.notes, self.i = scene, [], 0
        scene.render.engine = "CYCLES"
        self.ladder = []
        if want != "cpu" and os.environ.get("CUDA_VISIBLE_DEVICES") != "":
            prefs = bpy.context.preferences.addons["cycles"].preferences
            order = {"auto": ["OPTIX", "CUDA", "HIP", "ONEAPI", "METAL"], "optix": ["OPTIX", "CUDA"], "cuda": ["CUDA"]}[want]
            for t in order:
                try:
                    prefs.compute_device_type = t
                    prefs.get_devices()
                except Exception as e:
                    pass  # type not compiled in (METAL on Linux ...)
                    continue
                gpus = [d.name for d in prefs.devices if d.type == t]
                if gpus:
                    self.ladder.append((t, gpus[0]))
        elif want != "cpu":
            self.notes.append("CUDA_VISIBLE_DEVICES is empty: CPU op")
        if want != "cpu" and not self.ladder:
            self.notes.append("no Cycles GPU device found")
        self.ladder.append(("CPU", None))
        self.apply()

    @property
    def label(self):
        t, n = self.ladder[self.i]
        return "%s:%s" % (t, n) if n else "CPU"

    def apply(self):
        t, _ = self.ladder[self.i]
        sc = self.scene
        if t == "CPU":
            sc.cycles.device = "CPU"
            sc.cycles.denoiser = "OPENIMAGEDENOISE"
            return
        prefs = bpy.context.preferences.addons["cycles"].preferences
        prefs.compute_device_type = t
        prefs.get_devices()
        for d in prefs.devices:
            d.use = d.type == t
        sc.cycles.device = "GPU"

    def call(self, fn):
        while True:
            try:
                return fn()
            except RuntimeError as e:
                if self.i >= len(self.ladder) - 1:
                    raise
                self.notes.append("%s failed (%s): next device" % (self.label, str(e).strip().splitlines()[0][:110]))
                self.i += 1
                self.apply()


def setup_cycles_device(scene, want="auto"):
    """Back-compat: returns (CyclesDevice, notes)."""
    d = CyclesDevice(scene, want)
    return d, d.notes


def glb_json(path):
    """Parsed JSON chunk of a .glb (stdlib only)."""
    import struct
    with open(path, "rb") as f:
        magic, ver, total = struct.unpack("<4sII", f.read(12))
        if magic != b"glTF":
            raise OpError("engine_error", "not a GLB: %s" % path)
        n, typ = struct.unpack("<II", f.read(8))
        return json.loads(f.read(n))
