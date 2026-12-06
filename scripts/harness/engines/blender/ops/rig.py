"""rig: armature + automatic weights.

humanoid: Rigify human metarig fitted to the mesh bbox (feet on the lowest point, height matched, optional X
stretch for a T-pose), optionally generated into the full Rigify rig, then bound with automatic weights.
template: input ``template`` (.blend/.glb with an ARMATURE) scaled to the mesh height and bound the same way.
Skinning quality needs a clean, closed, single-component mesh in a T/A pose; coverage is reported.
"""
import bpy
import numpy as np
from mathutils import Vector

from . import _lib
from ._lib import OpError


def _arm_bbox(arm):
    pts = []
    for b in arm.data.bones:
        pts += [arm.matrix_world @ b.head_local, arm.matrix_world @ b.tail_local]
    lo = Vector((min(p[i] for p in pts) for i in range(3)))
    hi = Vector((max(p[i] for p in pts) for i in range(3)))
    return lo, hi


def _fit(arm, mesh_lo, mesh_hi, fit_width):
    lo, hi = _arm_bbox(arm)
    sz, msz = hi - lo, mesh_hi - mesh_lo
    s = msz.z / sz.z if sz.z > 0 else 1.0
    arm.scale = (s, s, s)
    bpy.context.view_layer.update()
    _lib.select_only([arm])
    bpy.ops.object.transform_apply(location=False, rotation=False, scale=True)
    lo, hi = _arm_bbox(arm)
    if fit_width and (hi - lo).x > 0:
        k = min(2.0, max(0.5, msz.x / (hi - lo).x))
        arm.scale = (k, 1, 1)
        bpy.context.view_layer.update()
        bpy.ops.object.transform_apply(location=False, rotation=False, scale=True)
        lo, hi = _arm_bbox(arm)
    arm.location += Vector(((mesh_lo.x + mesh_hi.x) / 2 - (lo.x + hi.x) / 2,
                            (mesh_lo.y + mesh_hi.y) / 2 - (lo.y + hi.y) / 2, mesh_lo.z - lo.z))
    bpy.context.view_layer.update()
    return s


def _coverage(mesh):
    n = len(mesh.data.vertices)
    if not n or not len(mesh.vertex_groups):
        return 0.0
    ok = sum(1 for v in mesh.data.vertices if any(g.weight > 1e-4 for g in v.groups))
    return 100.0 * ok / n


def run(req, P):
    _lib.reset_scene()
    warnings = []
    _, meshes = _lib.load_mesh_input(req)
    mesh = _lib.join_meshes(meshes, "body")
    _lib.clean_mesh(mesh)
    st = _lib.stats([mesh])
    if st["tris"] > 300000:
        warnings.append("%d tris: automatic weights will be slow, retopo first" % st["tris"])
    lo, hi = _lib.bbox([mesh])
    if P["mode"] == "humanoid":
        try:
            bpy.ops.preferences.addon_enable(module="rigify")
            bpy.ops.object.armature_human_metarig_add()
        except Exception as e:
            raise OpError("engine_error", "Rigify metarig unavailable: %s" % e)
        meta_arm = bpy.context.view_layer.objects.active
        scale = _fit(meta_arm, lo, hi, P["fit_width"])
        arm = meta_arm
        if P["generate"]:
            _lib.select_only([meta_arm])
            try:
                bpy.ops.pose.rigify_generate()
            except Exception as e:
                raise OpError("engine_error", "Rigify generate failed: %s" % str(e)[:200])
            arm = bpy.data.objects.get("rig") or next((o for o in bpy.data.objects if o.type == "ARMATURE" and o is not meta_arm), None)
            if arm is None:
                raise OpError("engine_error", "Rigify produced no rig object")
            meta_arm.hide_set(True)
    else:
        tpl = _lib.input_paths(req, "template")[0]
        new = _lib.import_file(tpl)
        arms = [o for o in new if o.type == "ARMATURE"]
        if not arms:
            raise OpError("bad_input", "template has no armature")
        for o in new:
            if o.type == "MESH":
                _lib.delete_objects([o])
        arm = arms[0]
        arm.parent = None
        scale = _fit(arm, lo, hi, False)
    bind = "ARMATURE_AUTO" if P["weights"] == "auto" else "ARMATURE_ENVELOPE"
    _lib.select_only([mesh, arm], arm)
    bpy.ops.object.parent_set(type=bind)
    cov = _coverage(mesh)
    if cov < P["min_weight_coverage_pct"] and bind == "ARMATURE_AUTO":
        warnings.append("automatic weights covered %.1f%% of vertices: retrying with envelope weights" % cov)
        mesh.vertex_groups.clear()
        _lib.select_only([mesh, arm], arm)
        bpy.ops.object.parent_set(type="ARMATURE_ENVELOPE")
        cov = _coverage(mesh)
    if cov < 1.0:
        raise OpError("engine_error", "skinning produced no usable weights (%.1f%% covered)" % cov,
                      "mesh may be non-manifold, multi-part, or not overlapping the armature")
    if cov < P["min_weight_coverage_pct"]:
        warnings.append("weight coverage only %.1f%%" % cov)
    deform = [b for b in arm.data.bones if b.use_deform]
    out = req["dirs"]["out"]
    import os
    os.makedirs(out, exist_ok=True)
    path = os.path.join(out, "rigged.glb")
    objs = [mesh, arm]
    _lib.export_glb(path, objs, extra={"export_def_bones": bool(P["deform_only"])})
    meta = {"armature": arm.name, "bones": len(arm.data.bones), "deform_bones": len(deform),
            "vertex_groups": len(mesh.vertex_groups), "weight_coverage_pct": round(cov, 2), "fit_scale": round(scale, 5),
            "mode": P["mode"], "generated": P["mode"] == "humanoid" and P["generate"]}
    outs = [_lib.out_item("mesh", path, "mesh/glb", dict(st, rig=meta))]
    if P["blend"]:
        outs.append(_lib.out_item("blend", _lib.save_blend(os.path.join(out, "scene.blend")), "blend"))
    return {"outputs": outs, "warnings": warnings, "metrics": {"rig": meta}}
