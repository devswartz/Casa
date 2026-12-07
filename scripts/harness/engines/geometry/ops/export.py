"""op export: STL (binary) / 3MF / GLB / OBJ / PLY / STEP.

Params: formats (list, default ["stl"]), units (unit of the input file), target_units (default: mm for
stl/3mf/obj/ply/step, m for glb: glTF is metres by spec), name (base file name, default "mesh"),
step_max_tris (mesh -> STEP sewing limit, default 20000; or give input `step` to pass a CAD STEP through).
Validation gate (docs §6.1): optional input `report` (a harness.validation/1 JSON from op validate) and
param require_pass (default false). With require_pass the export is refused (bad_input, nothing written)
unless report.pass is true; without it the outputs carry meta.validated = report.pass (false = exported
anyway, the caller's allow_invalid).
Outputs are named by format (stl, 3mf, ...). Every output meta carries units, tris and the sha256 is left to
the daemon. 3MF is written with lib3mf (declares the unit); fallback trimesh when lib3mf is absent."""
import json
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


def gate(ctx, require_pass):
    """-> report.pass (True/False/None) or None without a report. Raises when require_pass and not passed."""
    if not ctx.inputs.get("report"):
        if require_pass:
            raise _io.OpError("bad_input", "require_pass needs input `report` (a validation report)")
        return None
    try:
        with open(ctx.need("report"), encoding="utf-8") as f:
            rep = json.load(f)
    except ValueError as e:
        raise _io.OpError("bad_input", "report is not JSON: %s" % e)
    if rep.get("schema") != "harness.validation/1":
        raise _io.OpError("bad_input", "input `report` is not a harness.validation/1 report")
    passed = rep.get("pass")
    failed = ["%s%s" % (c["id"], " (%s)" % c["detail"] if c.get("detail") else "")
              for c in rep.get("checks", []) if not c.get("pass") and c.get("severity", "error") == "error"]
    if require_pass and passed is not True:
        why = ("profile %s did not pass: %s" % (rep.get("profile"), "; ".join(failed) or "no failed check listed")
               if passed is False else "profile %s has no pass/fail (pass is null)" % rep.get("profile"))
        raise _io.OpError("bad_input", "export refused: %s. Fix the mesh, or set allow_invalid to export anyway "
                          "(outputs are then marked validated:false)" % why, {"failed_checks": failed})
    if passed is False:
        ctx.warnings.append("exporting a mesh that failed validation (%s): %s" % (rep.get("profile"), "; ".join(failed)))
    return passed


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
    validated = gate(ctx, bool(p.get("require_pass", False)))
    if validated is not None:
        metrics["validated"] = validated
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
        if validated is not None:
            meta["validated"] = validated
        if f == "3mf":
            meta["writer"] = "lib3mf" if _io._lib3mf() else "trimesh (lib3mf unavailable)"
        outs.append({"name": f, "path": os.path.abspath(path), "kind": kind, "meta": meta})
        metrics["formats"][f] = meta
    return outs, metrics
