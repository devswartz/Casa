"""sculpt_ops: scripted sculpt-style operations applied in order.

steps: {"op":"voxel_remesh","voxel_size_rel":0.01}, {"op":"smooth","iterations":10,"factor":0.5},
{"op":"subsurf","levels":2,"simple":false}, {"op":"multires","levels":2,"apply":true},
{"op":"decimate","ratio":0.5}, {"op":"displace_noise","strength":0.02,"scale":0.2}.
"""
import bpy

from . import _lib, remesh_voxel
from ._lib import OpError


def _apply(obj, md):
    _lib.select_only([obj])
    bpy.ops.object.modifier_apply(modifier=md.name)


def run(req, P):
    _lib.reset_scene()
    _, meshes = _lib.load_mesh_input(req)
    obj = _lib.join_meshes(meshes)
    diag = _lib.diag([obj])
    log = []
    for i, st in enumerate(P["steps"]):
        op = st.get("op")
        f0 = len(obj.data.polygons)
        if op == "voxel_remesh":
            size = st.get("voxel_size") or diag * st.get("voxel_size_rel", 0.01)
            remesh_voxel.voxel_remesh(obj, size, st.get("adaptivity", 0), st.get("fix_poles", False))
        elif op == "smooth":
            md = obj.modifiers.new("hx_smooth", "SMOOTH")
            md.factor, md.iterations = st.get("factor", 0.5), st.get("iterations", 5)
            _apply(obj, md)
        elif op == "subsurf":
            md = obj.modifiers.new("hx_sub", "SUBSURF")
            md.levels = md.render_levels = int(st.get("levels", 1))
            md.subdivision_type = "SIMPLE" if st.get("simple") else "CATMULL_CLARK"
            _apply(obj, md)
        elif op == "multires":
            md = obj.modifiers.new("hx_mr", "MULTIRES")
            _lib.select_only([obj])
            for _ in range(int(st.get("levels", 1))):
                bpy.ops.object.multires_subdivide(modifier=md.name, mode="SIMPLE" if st.get("simple") else "CATMULL_CLARK")
            if st.get("apply", True):
                _apply(obj, md)
        elif op == "decimate":
            md = obj.modifiers.new("hx_dec", "DECIMATE")
            md.ratio = float(st.get("ratio", 0.5))
            _apply(obj, md)
        elif op == "displace_noise":
            tex = bpy.data.textures.new("hx_noise", "CLOUDS")
            tex.noise_scale = st.get("scale", 0.2) * diag
            md = obj.modifiers.new("hx_disp", "DISPLACE")
            md.texture, md.strength = tex, st.get("strength", 0.02) * diag
            _apply(obj, md)
        else:
            raise OpError("bad_input", "sculpt step %d: unknown op %r" % (i, op))
        if not len(obj.data.polygons):
            raise OpError("engine_error", "sculpt step %d (%s) left an empty mesh" % (i, op))
        log.append({"op": op, "faces_before": f0, "faces_after": len(obj.data.polygons)})
    return {"outputs": _lib.mesh_outputs(req, [obj], P, extra_meta={"sculpt_steps": log}), "metrics": {"steps": log}}
