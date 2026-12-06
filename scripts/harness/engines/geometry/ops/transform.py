"""ops transform + scale_to.

transform params: matrix (4x4 row-major list) | any of mirror ("x"/"y"/"z"), scale (number|[x,y,z]),
rotate_deg [rx,ry,rz] (applied about the origin, XYZ order), translate [x,y,z]; then center
("bbox"|"origin"|"none", default none) and ground (put min along +Z at 0).  Units are preserved.

scale_to params: size_mm (target, mm) + axis ("max" default | "x"|"y"|"z"); units = unit of the input
file. The OUTPUT is in millimetres (its units tag says so), the largest/selected dimension = size_mm."""
import numpy as np

from . import _io

AX = {"x": 0, "y": 1, "z": 2}


def _euler(deg):
    rx, ry, rz = np.radians(deg)
    cx, sx, cy, sy, cz, sz = np.cos(rx), np.sin(rx), np.cos(ry), np.sin(ry), np.cos(rz), np.sin(rz)
    Rx = np.array([[1, 0, 0], [0, cx, -sx], [0, sx, cx]])
    Ry = np.array([[cy, 0, sy], [0, 1, 0], [-sy, 0, cy]])
    Rz = np.array([[cz, -sz, 0], [sz, cz, 0], [0, 0, 1]])
    return Rz @ Ry @ Rx


def run(ctx):
    p = ctx.params
    loaded = _io.load_mesh(ctx.need("mesh"), p.get("units"), merge=False)
    m = loaded.mesh.copy()
    if p.get("matrix") is not None:
        M = np.array(p["matrix"], float)
        if M.shape != (4, 4):
            raise _io.OpError("bad_input", "matrix must be 4x4")
        m.apply_transform(M)
    if p.get("mirror"):
        s = np.ones(3)
        for a in str(p["mirror"]).lower():
            s[AX[a]] = -1
        m.apply_transform(np.diag(list(s) + [1]))
        # trimesh.apply_transform flips the winding for a reflection, so normals stay outward
    if p.get("scale") is not None:
        s = p["scale"]
        s = np.array([s] * 3 if np.isscalar(s) else s, float)
        if (s <= 0).any():
            raise _io.OpError("bad_input", "scale must be > 0")
        m.apply_transform(np.diag(list(s) + [1]))
    if p.get("rotate_deg"):
        T = np.eye(4); T[:3, :3] = _euler(p["rotate_deg"]); m.apply_transform(T)
    if p.get("translate"):
        m.apply_translation(p["translate"])
    c = p.get("center", "none")
    if c == "bbox":
        m.apply_translation(-m.bounds.mean(axis=0))
    elif c == "origin" and m.is_watertight:
        m.apply_translation(-m.center_mass)
    if p.get("ground"):
        m.apply_translation([0, 0, -m.bounds[0][2]])
    out = _io.mesh_output(ctx, m, ctx.param("name", "mesh"), loaded.units)
    return [out], {"bbox": [float(x) for x in np.ptp(m.bounds, axis=0)], "units": loaded.units}


def run_scale_to(ctx):
    p = ctx.params
    size = p.get("size_mm")
    if size is None or float(size) <= 0:
        raise _io.OpError("bad_input", "scale_to needs size_mm > 0")
    loaded = _io.load_mesh(ctx.need("mesh"), p.get("units"), merge=False)
    m = loaded.mesh.copy()
    ext = np.ptp(m.bounds, axis=0)
    axis = p.get("axis", "max")
    cur = float(ext.max()) if axis == "max" else float(ext[AX[axis]])
    if cur <= 0:
        raise _io.OpError("bad_input", "mesh has zero extent along %s" % axis)
    k = float(size) / (cur * loaded.scale_to_mm)  # factor from file units to the target mm size
    m.apply_scale(k * loaded.scale_to_mm)  # coordinates now in mm
    if p.get("ground"):
        m.apply_translation([0, 0, -m.bounds[0][2]])
    if p.get("center") == "bbox":
        c = m.bounds.mean(axis=0); c[2] = m.bounds[0][2] if p.get("ground") else c[2]
        m.apply_translation(-c)
    if loaded.assumed:
        ctx.warnings.append("input units were assumed (%s); the size target is exact regardless" % loaded.units)
    out = _io.mesh_output(ctx, m, ctx.param("name", "mesh"), "mm")
    return [out], {"scale_factor": k * loaded.scale_to_mm, "bbox_mm": [round(float(x), 6) for x in np.ptp(m.bounds, axis=0)],
                   "units_in": loaded.units, "units_in_assumed": bool(loaded.assumed)}
