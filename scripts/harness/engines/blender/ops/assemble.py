"""assemble: import several meshes and place / parent / join them from a JSON spec.

Each part becomes an Empty named after it (the group), holding the imported objects. Placement order per part:
scale -> rotation -> location, then ``place`` (put the part's bbox against another part's bbox).
Parent keeps the world position. ``join`` merges all meshes into one object (materials kept).
"""
import math

import bpy
from mathutils import Euler, Matrix, Vector

from . import _lib
from ._lib import OpError


def _group_bbox(grp):
    meshes = [o for o in grp.children_recursive if o.type == "MESH"]
    bpy.context.view_layer.update()
    return _lib.bbox(meshes)


def _part_path(req, part):
    if "path" in part:
        return part["path"]
    key = part.get("input")
    if key is None:
        raise OpError("bad_input", "part %r needs 'input' or 'path'" % part.get("name"))
    paths = _lib.input_paths(req, key)
    idx = part.get("index", 0)
    if idx >= len(paths):
        raise OpError("bad_input", "part %r: input %r has %d files, index %d" % (part.get("name"), key, len(paths), idx))
    return paths[idx]


def run(req, P):
    _lib.reset_scene()
    sc = bpy.context.scene
    groups, order = {}, []
    for i, part in enumerate(P["parts"]):
        name = part.get("name") or "part%d" % i
        if name in groups:
            raise OpError("bad_input", "duplicate part name %r" % name)
        new = _lib.import_file(_part_path(req, part))
        grp = bpy.data.objects.new(name, None)
        sc.collection.objects.link(grp)
        for o in new:
            if o.parent is None or o.parent not in new:
                o.parent = grp
        if not any(o.type == "MESH" for o in new):
            raise OpError("bad_input", "part %r has no mesh" % name)
        s = part.get("scale", 1.0)
        s = Vector(s if isinstance(s, (list, tuple)) else [s] * 3)
        rot = Euler([math.radians(a) for a in part.get("rotation_deg", [0, 0, 0])])
        loc = Vector(part.get("location", [0, 0, 0]))
        grp.matrix_world = Matrix.Translation(loc) @ rot.to_matrix().to_4x4() @ Matrix.Diagonal((*s, 1))
        pl = part.get("place")
        if pl:
            tgt = groups.get(pl.get("relative_to"))
            if tgt is None:
                raise OpError("bad_input", "part %r: place.relative_to %r must be an earlier part" % (name, pl.get("relative_to")))
            tlo, thi = _group_bbox(tgt)
            lo, hi = _group_bbox(grp)
            side, gap, align = pl.get("side", "+z"), pl.get("gap", 0.0), pl.get("align", "center")
            ax = "xyz".index(side[1])
            d = Vector((0, 0, 0))
            d[ax] = (thi[ax] + gap - lo[ax]) if side[0] == "+" else (tlo[ax] - gap - hi[ax])
            for k in range(3):
                if k != ax:
                    d[k] = {"center": (tlo[k] + thi[k]) / 2 - (lo[k] + hi[k]) / 2, "min": tlo[k] - lo[k],
                            "max": thi[k] - hi[k]}[align]
            grp.location += d
        groups[name] = grp
        order.append((name, part))
        bpy.context.view_layer.update()
    for name, part in order:
        pn = part.get("parent")
        if pn:
            if pn not in groups or pn == name:
                raise OpError("bad_input", "part %r: unknown parent %r" % (name, pn))
            g, p = groups[name], groups[pn]
            g.parent = p
            g.matrix_parent_inverse = p.matrix_world.inverted()
    meshes = [o for o in bpy.data.objects if o.type == "MESH"]
    lo, hi = _lib.bbox(meshes)
    shift = Vector((0, 0, 0))
    if P["ground"]:
        shift.z = -lo.z
    if P["center_xy"]:
        shift.x, shift.y = -(lo.x + hi.x) / 2, -(lo.y + hi.y) / 2
    if shift.length:
        for g in groups.values():
            if g.parent is None:
                g.location += shift
        bpy.context.view_layer.update()
    parts_meta = {}
    for name, g in groups.items():
        l, h = _group_bbox(g)
        parts_meta[name] = {"bbox_min": [round(x, 6) for x in l], "bbox_max": [round(x, 6) for x in h]}
    if P["join"]:
        obj = _lib.join_meshes(meshes, "assembly")
        _lib.delete_objects([g for g in groups.values()] + [o for o in bpy.data.objects if o.type == "EMPTY"])
        export = [obj]
    else:
        export = [o for o in bpy.data.objects if o.type in ("MESH", "EMPTY", "ARMATURE")]
    outs = _lib.mesh_outputs(req, export, P, blend_default=True, name="assembly", extra_meta={"parts": parts_meta})
    return {"outputs": outs, "metrics": {"parts": parts_meta}}
