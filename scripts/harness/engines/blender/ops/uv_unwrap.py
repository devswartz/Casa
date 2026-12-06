"""uv_unwrap: smart project / lightmap pack / seams-from-angle unwrap, with an island + stretch report."""
import math

import bmesh
import bpy
import numpy as np

from . import _lib
from ._lib import OpError

UV_NAME = "UVMap"


def uv_report(obj):
    """Islands, area stretch, utilisation of the active UV layer. Stretch = max(q, 1/q) with
    q = (uv_area/total_uv_area)/(area/total_area) per triangle (1.0 = no distortion)."""
    bm = bmesh.new()
    bm.from_mesh(obj.data)
    uvl = bm.loops.layers.uv.active
    if uvl is None:
        bm.free()
        return {"present": False}
    bm.faces.ensure_lookup_table()
    nf = len(bm.faces)
    parent = list(range(nf))

    def find(a):
        while parent[a] != a:
            parent[a] = parent[parent[a]]
            a = parent[a]
        return a

    eps = 1e-6
    for e in bm.edges:
        ls = e.link_loops
        if len(ls) != 2:
            continue
        a, b = ls
        ua = {a.vert.index: a[uvl].uv, a.link_loop_next.vert.index: a.link_loop_next[uvl].uv}
        ub = {b.vert.index: b[uvl].uv, b.link_loop_next.vert.index: b.link_loop_next[uvl].uv}
        if all((ua[k] - ub[k]).length < eps for k in ua):
            ra, rb = find(a.face.index), find(b.face.index)
            if ra != rb:
                parent[ra] = rb
    islands = len({find(i) for i in range(nf)})
    area3, areauv, oob = [], [], 0.0
    for f in bm.faces:
        ls = f.loops
        uv0 = ls[0][uvl].uv
        for i in range(1, len(ls) - 1):
            p0, p1, p2 = ls[0].vert.co, ls[i].vert.co, ls[i + 1].vert.co
            a3 = ((p1 - p0).cross(p2 - p0)).length / 2
            u1, u2 = ls[i][uvl].uv, ls[i + 1][uvl].uv
            auv = abs((u1 - uv0).x * (u2 - uv0).y - (u1 - uv0).y * (u2 - uv0).x) / 2
            area3.append(a3)
            areauv.append(auv)
            if not all(0 <= c <= 1 for c in (uv0.x, uv0.y, u1.x, u1.y, u2.x, u2.y)):
                oob += auv
    bm.free()
    a3, au = np.array(area3), np.array(areauv)
    tot3, totu = a3.sum(), au.sum()
    ok = (a3 > 1e-14) & (au > 1e-14)
    q = (au[ok] / totu) / (a3[ok] / tot3) if ok.any() and totu > 0 else np.array([1.0])
    s = np.maximum(q, 1 / q)
    return {"present": True, "islands": int(islands), "triangles": int(len(a3)),
            "stretch_median": round(float(np.median(s)), 4), "stretch_p95": round(float(np.percentile(s, 95)), 4),
            "stretch_max": round(float(s.max()), 4),
            "degenerate_uv_tris": int((~ok).sum()),
            "uv_area": round(float(totu), 5), "utilisation_pct": round(100 * float(min(totu, 1.0)), 2),
            "out_of_bounds_pct": round(100 * float(oob / totu), 3) if totu > 0 else 0.0}


def _mark_seams_by_angle(obj, limit):
    bm = bmesh.new()
    bm.from_mesh(obj.data)
    n = 0
    for e in bm.edges:
        seam = len(e.link_faces) != 2 or e.calc_face_angle(0.0) > limit
        e.seam = seam
        n += seam
    bm.to_mesh(obj.data)
    bm.free()
    return n


def unwrap(obj, P):
    me = obj.data
    if P["replace_existing"]:
        while len(me.uv_layers):
            me.uv_layers.remove(me.uv_layers[0])
    if not len(me.uv_layers):
        me.uv_layers.new(name=UV_NAME)
    me.uv_layers.active = me.uv_layers[0]
    _lib.select_only([obj])
    bpy.ops.object.mode_set(mode="EDIT")
    try:
        bpy.ops.mesh.select_all(action="SELECT")
        extra = {}
        ang = math.radians(P["angle_limit_deg"])
        if P["method"] == "smart_project":
            bpy.ops.uv.smart_project(angle_limit=ang, island_margin=P["island_margin"], correct_aspect=True,
                                     scale_to_bounds=False)
        elif P["method"] == "lightmap_pack":
            bpy.ops.uv.lightmap_pack(PREF_CONTEXT="ALL_FACES", PREF_PACK_IN_ONE=True, PREF_NEW_UVLAYER=False,
                                     PREF_BOX_DIV=12, PREF_MARGIN_DIV=max(P["island_margin"] * 10, 0.01))
        else:
            bpy.ops.object.mode_set(mode="OBJECT")
            extra["seam_edges"] = _mark_seams_by_angle(obj, ang)
            bpy.ops.object.mode_set(mode="EDIT")
            bpy.ops.mesh.select_all(action="SELECT")
            if extra["seam_edges"] == 0:
                # a closed mesh with no sharp edges cannot be flattened without cuts
                extra["fallback"] = "no seams at %.0f deg: used smart_project" % P["angle_limit_deg"]
                bpy.ops.uv.smart_project(angle_limit=math.radians(66), island_margin=P["island_margin"])
            else:
                bpy.ops.uv.unwrap(method=P["unwrap_method"], margin=P["island_margin"])
        if P["pack"] and P["method"] != "lightmap_pack":
            bpy.ops.uv.select_all(action="SELECT")
            bpy.ops.uv.pack_islands(margin=P["island_margin"])
    finally:
        bpy.ops.object.mode_set(mode="OBJECT")
    return extra


def run(req, P):
    _lib.reset_scene()
    _, meshes = _lib.load_mesh_input(req)
    warnings = []
    if len(meshes) > 1 and not P["join"]:
        warnings.append("%d meshes unwrapped separately: their UV islands overlap in 0..1" % len(meshes))
    objs = [_lib.join_meshes(meshes)] if P["join"] else meshes
    if not P["join"]:
        _lib.apply_modifiers_and_transforms(objs)
    extra = {}
    for o in objs:
        if not len(o.data.polygons):
            raise OpError("bad_input", "mesh %s has no faces" % o.name)
        extra = unwrap(o, P)
    reports = [uv_report(o) for o in objs]
    rep = reports[0] if len(reports) == 1 else {"present": True, "islands": sum(r["islands"] for r in reports),
                                                "per_object": reports}
    rep.update({"method": P["method"], **extra})
    if "fallback" in extra:
        warnings.append(extra["fallback"])
    if rep.get("stretch_p95", 1) > 3:
        warnings.append("high UV stretch (p95 %.2f): try angle_based or a lower angle_limit_deg" % rep["stretch_p95"])
    outs = _lib.mesh_outputs(req, objs, P, extra_meta={"uv_report": rep})
    return {"outputs": outs, "metrics": {"uv": rep}, "warnings": warnings}
