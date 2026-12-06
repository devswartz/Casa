"""op export: STL (binary) / 3MF / GLB / OBJ / PLY / STEP.

Params: formats (list, default ["stl"]), units (unit of the input file), target_units (default: mm for
stl/3mf/obj/ply/step, m for glb: glTF is metres by spec), name (base file name, default "mesh"),
step_max_tris (mesh -> STEP sewing limit, default 20000; or give input `step` to pass a CAD STEP through).
Outputs are named by format (stl, 3mf, ...). Every output meta carries units, tris and the sha256 is left to
the daemon. 3MF is written with lib3mf (declares the unit); fallback trimesh when lib3mf is absent."""
import os
import shutil

import numpy as np

from . import _io

NATIVE = {"stl": "mm", "3mf": "mm", "obj": "mm", "ply": "mm", "glb": "m", "step": "mm"}


def mesh_to_step(mesh, path, max_tris):
    if len(mesh.faces) > max_tris:
        raise _io.OpError("bad_input", "mesh has %d tris > step_max_tris=%d: STEP from a mesh is a faceted solid; "
                          "export CAD from a cadquery step instead, or raise step_max_tris" % (len(mesh.faces), max_tris))
    import cadquery as cq
    V = np.asarray(mesh.vertices, float)
    faces = []
    for f in mesh.faces:
        pts = [cq.Vector(*V[i]) for i in f]
        faces.append(cq.Face.makeFromWires(cq.Wire.makePolygon(pts, close=True)))
    shell = cq.Shell.makeShell(faces)
    solid = cq.Solid.makeSolid(shell)
    cq.exporters.export(cq.Workplane(obj=solid), path)


def run(ctx):
    p = ctx.params
    fmts = p.get("formats") or [p.get("format", "stl")]
    if isinstance(fmts, str):
        fmts = [fmts]
    bad = [f for f in fmts if f not in NATIVE]
    if bad:
        raise _io.OpError("bad_input", "unknown format(s) %s (choose from %s)" % (bad, sorted(NATIVE)))
    name = p.get("name", "mesh")
    outs, metrics = [], {"formats": {}}
    loaded = None
    if ctx.inputs.get("mesh"):
        loaded = _io.load_mesh(ctx.need("mesh"), p.get("units"), merge="force" if False else True)
    for f in fmts:
        path = ctx.outpath("%s.%s" % (name, f))
        if f == "step" and ctx.inputs.get("step"):
            shutil.copy2(ctx.need("step"), path)
            outs.append({"name": "step", "path": os.path.abspath(path), "kind": "cad/step", "meta": {"passthrough": True}})
            continue
        if loaded is None:
            raise _io.OpError("bad_input", "export needs input `mesh`")
        target = p.get("target_units") or NATIVE[f]
        _io.check_units(target)
        m = loaded.mesh
        k = loaded.scale_to_mm / _io.UNIT_MM[target]
        if abs(k - 1) > 1e-12:
            m = m.copy()
            m.apply_scale(k)
        if loaded.assumed and f in ("stl", "3mf", "step", "obj", "ply"):
            ctx.warnings.append("%s: input units assumed %s" % (f, loaded.units))
        if f == "step":
            mesh_to_step(m, path, int(p.get("step_max_tris", 20000)))
            kind = "cad/step"
        else:
            if f == "stl":
                m.export(path, file_type="stl")
            else:
                _io.save_mesh(m, path, target)
            kind = "mesh/" + f
        meta = {"units": target, "tris": int(len(m.faces)), "bytes": os.path.getsize(path)}
        if f == "3mf":
            meta["writer"] = "lib3mf" if _io._lib3mf() else "trimesh (lib3mf unavailable)"
        outs.append({"name": f, "path": os.path.abspath(path), "kind": kind, "meta": meta})
        metrics["formats"][f] = meta
    return outs, metrics
