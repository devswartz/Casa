"""retopo: quad remesh (QuadriFlow, or Instant Meshes CLI when installed) then shrinkwrap onto the source;
or ``method:"decimate"`` = Blender's collapse decimation (keeps the source's topology flow and UVs; for meshes
QuadriFlow cannot handle, or when a triangle budget matters more than quads).

``target_tris`` (when > 0) sets the budget in triangles: quad methods aim for target_tris/2 quads, decimate
collapses to target_tris. Otherwise ``target_faces`` is used as given.

Instant Meshes is optional: $HX_INSTANT_MESHES, params.instant_meshes_path, or ``Instant Meshes*`` /
``instant-meshes*`` in <engine install>/../tools (homepc: C:\\harness\\engines\\blender\\tools) or
<this engine dir>/tools.
"""
import glob
import os
import subprocess

import bmesh
import bpy
from mathutils.bvhtree import BVHTree

from . import _lib
from ._lib import OpError


def find_instant_meshes(explicit=""):
    cands = [explicit, os.environ.get("HX_INSTANT_MESHES", "")]
    exe_dir = os.path.dirname(bpy.app.binary_path)
    for d in (os.path.join(exe_dir, "..", "tools"), os.path.join(_lib.OPS_DIR, "..", "tools")):
        for pat in ("Instant Meshes*", "instant-meshes*", "InstantMeshes*"):
            cands += sorted(glob.glob(os.path.join(d, pat)))
    for c in cands:
        if c and os.path.isfile(c) and os.access(c, os.X_OK):
            return os.path.abspath(c)
    return None


def _quadriflow(obj, P, seed):
    _lib.select_only([obj])
    try:
        r = bpy.ops.object.quadriflow_remesh(
            use_mesh_symmetry=False, use_preserve_sharp=P["preserve_sharp"],
            use_preserve_boundary=P["preserve_boundary"], preserve_attributes=False,
            smooth_normals=P["smooth_normals"], mode="FACES", target_faces=P["target_faces"], seed=seed or 0)
    except RuntimeError as e:
        raise OpError("engine_error", "QuadriFlow failed: %s" % str(e).strip()[:200])
    if "FINISHED" not in r:
        raise OpError("engine_error", "QuadriFlow did not finish (non-manifold or degenerate input?)")


def _instant_meshes(exe, obj, P, work):
    src, dst = os.path.join(work, "im_in.obj"), os.path.join(work, "im_out.obj")
    _lib.select_only([obj])
    bpy.ops.wm.obj_export(filepath=src, export_selected_objects=True, export_materials=False)
    cmd = [exe, src, "-o", dst, "-f", str(P["target_faces"]), "-d", "-S", "2", "-r", "4", "-p", "4"]
    if P["preserve_boundary"]:
        cmd.append("-b")
    p = subprocess.run(cmd, capture_output=True, text=True, timeout=1800)
    if p.returncode != 0 or not os.path.isfile(dst):
        raise OpError("engine_error", "Instant Meshes failed (exit %s)" % p.returncode, (p.stderr or p.stdout)[-600:])
    before = set(bpy.data.objects.keys())
    bpy.ops.wm.obj_import(filepath=dst)
    new = [o for o in bpy.data.objects if o.name not in before and o.type == "MESH"]
    if not new:
        raise OpError("engine_error", "Instant Meshes wrote no mesh")
    return _lib.join_meshes(new, "retopo")


def _decimate(obj, target_tris):
    tris = _lib.stats([obj])["tris"]
    ratio = min(1.0, max(1e-4, float(target_tris) / max(1, tris)))
    md = obj.modifiers.new("hx_decimate", "DECIMATE")
    md.decimate_type = "COLLAPSE"
    md.ratio = ratio
    md.use_collapse_triangulate = True
    _lib.select_only([obj])
    bpy.ops.object.modifier_apply(modifier=md.name)
    return ratio


def _error_to(src_obj, obj):
    bvh = BVHTree.FromObject(src_obj, bpy.context.evaluated_depsgraph_get())
    ds = []
    for v in obj.data.vertices:
        hit = bvh.find_nearest(v.co)
        ds.append(hit[3] if hit[0] is not None else 0.0)
    ds.sort()
    return {"mean": sum(ds) / len(ds), "p95": ds[int(0.95 * (len(ds) - 1))], "max": ds[-1]}


def run(req, P):
    _lib.reset_scene()
    _, meshes = _lib.load_mesh_input(req)
    src = _lib.join_meshes(meshes, "source")
    removed = _lib.clean_mesh(src)
    before = _lib.stats([src])
    warnings = []
    work = req["dirs"]["work"]
    os.makedirs(work, exist_ok=True)
    ref = src.copy()
    ref.data = src.data.copy()
    ref.name = "hx_ref"
    bpy.context.scene.collection.objects.link(ref)
    ref.hide_render = True
    exe = find_instant_meshes(P["instant_meshes_path"])
    method = P["method"]
    if method == "auto":
        method = "instant_meshes" if exe else "quadriflow"
    P = dict(P)
    if P.get("target_tris"):
        P["target_faces"] = max(8, int(P["target_tris"]) // (1 if method == "decimate" else 2))
    if method == "instant_meshes" and not exe:
        raise OpError("model_missing", "Instant Meshes binary not found (set HX_INSTANT_MESHES or install into engines\\blender\\tools)")
    if method == "decimate":
        _decimate(src, P["target_faces"])
        obj = src
    elif method == "instant_meshes":
        obj = _instant_meshes(exe, src, P, work)
        _lib.delete_objects([src])
    else:
        budget = int(P.get("target_tris") or 0)
        keep = src.data.copy() if budget else None
        _quadriflow(src, P, req.get("seed"))
        # QuadriFlow lands within ~10-15% of its target, either side. A triangle budget is a ceiling: re-run
        # from the original with a corrected target (at most twice) until it fits.
        for _ in range(2):
            tris = _lib.stats([src])["tris"] if budget else 0
            if not budget or tris <= budget:
                break
            P["target_faces"] = max(8, int(P["target_faces"] * budget / tris * 0.97))
            old_me = src.data
            src.data = keep.copy()
            bpy.data.meshes.remove(old_me)
            _quadriflow(src, P, req.get("seed"))
        if budget and _lib.stats([src])["tris"] > budget:
            warnings.append("QuadriFlow stayed above target_tris=%d after 2 corrections" % budget)
        obj = src
    obj.name = "mesh"
    if P["shrinkwrap"] and method != "decimate":
        _lib.select_only([obj])
        md = obj.modifiers.new("hx_shrink", "SHRINKWRAP")
        md.target = ref
        md.wrap_method = "NEAREST_SURFACEPOINT"
        bpy.ops.object.modifier_apply(modifier=md.name)
    if P["triangulate"]:
        md = obj.modifiers.new("hx_tri", "TRIANGULATE")
        _lib.select_only([obj])
        bpy.ops.object.modifier_apply(modifier=md.name)
    err = _error_to(ref, obj)
    _lib.delete_objects([ref])
    after = _lib.stats([obj])
    if after["faces"] >= before["faces"]:
        warnings.append("retopo did not reduce the face count (%d -> %d)" % (before["faces"], after["faces"]))
    quads = sum(1 for p in obj.data.polygons if len(p.vertices) == 4)
    info = {"method": method, "faces_before": before["faces"], "faces_after": after["faces"],
            "tris_before": before["tris"], "tris_after": after["tris"], "quad_pct": round(100.0 * quads / max(1, after["faces"]), 1),
            "doubles_merged": removed, "surface_error": err}
    outs = _lib.mesh_outputs(req, [obj], P, extra_meta={"retopo": info})
    return {"outputs": outs, "warnings": warnings, "metrics": {"retopo": info}}
