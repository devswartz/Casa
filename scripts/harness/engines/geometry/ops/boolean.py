"""op boolean (manifold3d): inputs a, b (+ optional list `more`), params op=union|difference|intersection."""
import numpy as np
import trimesh

from . import _io


def to_manifold(mesh, label):
    import manifold3d
    mm = manifold3d.Manifold(manifold3d.Mesh(vert_properties=np.asarray(mesh.vertices, np.float32),
                                             tri_verts=np.asarray(mesh.faces, np.uint32)))
    st = str(mm.status()).split(".")[-1]
    if st != "NoError":
        raise _io.OpError("bad_input", "input %s is not a valid manifold solid (%s): run repair first" % (label, st))
    return mm


def run(ctx):
    op = ctx.param("op", "union")
    if op not in ("union", "difference", "intersection"):
        raise _io.OpError("bad_input", "op must be union|difference|intersection")
    la = _io.load_mesh(ctx.need("a"), ctx.params.get("units"))
    lb = _io.load_mesh(ctx.need("b"), ctx.params.get("units_b") or ctx.params.get("units"))
    ma, mb = la.mesh, lb.mesh
    if la.units != lb.units:  # bring b into a's units
        mb = mb.copy(); mb.apply_scale(lb.scale_to_mm / la.scale_to_mm)
        ctx.warnings.append("b converted from %s to %s" % (lb.units, la.units))
    parts = [to_manifold(ma, "a"), to_manifold(mb, "b")]
    extra = ctx.inputs.get("more") or []
    for i, p in enumerate(extra if isinstance(extra, list) else [extra]):
        lm = _io.load_mesh(p, la.units)
        parts.append(to_manifold(lm.mesh, "more[%d]" % i))
    import manifold3d
    res = parts[0]
    if op == "union":
        for p in parts[1:]:
            res = res + p
    elif op == "difference":
        for p in parts[1:]:
            res = res - p
    else:
        for p in parts[1:]:
            res = res ^ p
    if res.is_empty():
        raise _io.OpError("bad_input", "boolean %s produced an empty result (no overlap?)" % op)
    r = res.to_mesh()
    m = trimesh.Trimesh(np.asarray(r.vert_properties)[:, :3], np.asarray(r.tri_verts), process=False)
    out = _io.mesh_output(ctx, m, ctx.param("name", "mesh"), la.units)
    return [out], {"op": op, "volume": float(m.volume), "tris": int(len(m.faces)), "status": str(res.status()),
                   "assumed_units": bool(la.assumed)}
