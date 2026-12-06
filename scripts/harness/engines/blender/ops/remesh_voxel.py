"""remesh_voxel: uniform voxel remesh (watertight, manifold output). No unit conversion."""
import bpy

from . import _lib
from ._lib import OpError


def voxel_remesh(obj, size, adaptivity=0.0, fix_poles=False, preserve_volume=True):
    me = obj.data
    me.remesh_voxel_size = size
    me.remesh_voxel_adaptivity = adaptivity
    me.use_remesh_fix_poles = fix_poles
    me.use_remesh_preserve_volume = preserve_volume
    _lib.select_only([obj])
    r = bpy.ops.object.voxel_remesh()
    if "FINISHED" not in r:
        raise OpError("engine_error", "voxel remesh did not finish")


def run(req, P):
    _lib.reset_scene()
    _, meshes = _lib.load_mesh_input(req)
    obj = _lib.join_meshes(meshes)
    lo, hi = _lib.bbox([obj])
    diag = (hi - lo).length
    size = P["voxel_size"] or diag * P["voxel_size_rel"]
    d = hi - lo
    est = (d.x / size) * (d.y / size) * (d.z / size)
    if est > P["max_voxels"]:
        raise OpError("bad_input", "voxel size %.6g would need ~%.3g voxels (> max_voxels %d)" % (size, est, P["max_voxels"]))
    before = _lib.stats([obj])
    voxel_remesh(obj, size, P["adaptivity"], P["fix_poles"], P["preserve_volume"])
    if P["smooth_shading"]:
        for p in obj.data.polygons:
            p.use_smooth = True
    after = _lib.stats([obj])
    if after["faces"] == 0:
        raise OpError("engine_error", "voxel remesh produced an empty mesh (voxel size %.6g too large?)" % size)
    info = {"voxel_size": size, "faces_before": before["faces"], "faces_after": after["faces"]}
    return {"outputs": _lib.mesh_outputs(req, [obj], P, extra_meta={"remesh": info}), "metrics": {"remesh": info}}
