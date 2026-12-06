"""ops decimate + lods. Backends: meshoptimizer.simplify (default when installed) or pymeshlab quadric
edge collapse. Params: target_tris | ratio, backend ("auto"|"meshopt"|"pymeshlab"), target_error
(meshopt, relative to mesh extent, default 0.02), lock_border, preserve_uv."""
import numpy as np
import trimesh

from . import _io


def have_meshopt():
    try:
        import meshoptimizer  # noqa: F401
        return True
    except Exception:
        return False


def _meshopt(mesh, target, err, lock_border):
    import meshoptimizer as mo
    v = np.ascontiguousarray(mesh.vertices, np.float32)
    f = np.ascontiguousarray(mesh.faces, np.uint32).reshape(-1)
    dst = np.zeros(len(f), np.uint32)
    res = np.zeros(1, np.float32)
    opts = mo.SIMPLIFY_LOCK_BORDER if lock_border else 0
    uv = getattr(mesh.visual, "uv", None)
    if uv is not None:
        # meshoptimizer's simplify_with_attributes binding is broken in 0.2.30a0 (ctypes error / segfault),
        # so UV meshes use position-only simplify with UV seams (= mesh borders of the split vertices) locked.
        opts |= mo.SIMPLIFY_LOCK_BORDER
    n = mo.simplify(dst, f, v, target_index_count=int(target * 3), target_error=err, options=opts, result_error=res)
    tris = dst[:n].reshape(-1, 3).astype(np.int64)
    m = trimesh.Trimesh(mesh.vertices, tris, process=False)
    if uv is not None:
        m.visual = trimesh.visual.TextureVisuals(uv=uv, material=getattr(mesh.visual, "material", None))
    m.remove_unreferenced_vertices()
    return m, float(res[0])


def _pymeshlab(mesh, target, preserve_boundary):
    import pymeshlab
    ms = pymeshlab.MeshSet()
    ms.add_mesh(pymeshlab.Mesh(np.asarray(mesh.vertices, float), np.asarray(mesh.faces, np.int32)))
    ms.meshing_decimation_quadric_edge_collapse(targetfacenum=int(target), preserveboundary=bool(preserve_boundary),
                                                preservenormal=True, preservetopology=False, qualitythr=0.5)
    m = ms.current_mesh()
    return trimesh.Trimesh(m.vertex_matrix(), m.face_matrix(), process=False), None


def decimate_mesh(ctx, mesh, target, backend="auto"):
    p = ctx.params
    if target >= len(mesh.faces):
        return mesh.copy(), "none", None
    uv = getattr(mesh.visual, "uv", None) is not None
    if backend == "auto":
        backend = "meshopt" if have_meshopt() else "pymeshlab"
    if backend == "meshopt":
        if not have_meshopt():
            raise _io.OpError("bad_input", "backend meshopt requested but meshoptimizer is not installed")
        err = float(p.get("target_error", 0.02))
        m, e = _meshopt(mesh, target, err, bool(p.get("lock_border", False)))
        if len(m.faces) > target * 1.5 and not uv:  # error-bounded simplify stopped early: relax the bound
            m, e = _meshopt(mesh, target, 1.0, bool(p.get("lock_border", False)))
        return m, "meshoptimizer", e
    if uv:
        ctx.warnings.append("pymeshlab backend drops UVs")
        mesh = trimesh.Trimesh(mesh.vertices, mesh.faces, process=False)
    m, e = _pymeshlab(mesh, target, bool(p.get("lock_border", True)))
    return m, "pymeshlab quadric", e


def _target(p, n):
    if p.get("target_tris") is not None:
        return max(4, int(p["target_tris"]))
    r = float(p.get("ratio", 0.5))
    if not 0 < r <= 1:
        raise _io.OpError("bad_input", "ratio must be in (0,1]")
    return max(4, int(round(n * r)))


def run(ctx):
    loaded = _io.load_mesh(ctx.need("mesh"), ctx.params.get("units"))
    mesh = loaded.mesh
    target = _target(ctx.params, len(mesh.faces))
    m, backend, err = decimate_mesh(ctx, mesh, target, ctx.param("backend", "auto"))
    out = _io.mesh_output(ctx, m, ctx.param("name", "mesh"), loaded.units, extra_meta={"backend": backend})
    return [out], {"backend": backend, "tris_before": int(len(mesh.faces)), "tris_after": int(len(m.faces)),
                   "target": target, "error": err, "watertight_after": bool(m.is_watertight)}


def run_lods(ctx):
    """Params: ratios (default [1, .5, .25, .125]) or counts; outputs lod0..lodN."""
    loaded = _io.load_mesh(ctx.need("mesh"), ctx.params.get("units"))
    mesh = loaded.mesh
    ratios = ctx.param("ratios", [1.0, 0.5, 0.25, 0.125])
    if not ratios or any(not 0 < r <= 1 for r in ratios):
        raise _io.OpError("bad_input", "ratios must be numbers in (0,1]")
    outs, info = [], []
    cur = mesh
    for i, r in enumerate(ratios):
        target = max(4, int(round(len(mesh.faces) * r)))
        if r >= 1.0:
            m, backend = mesh, "source"
        else:  # simplify from the previous LOD for stability and speed
            m, backend, _ = decimate_mesh(ctx, cur, target, ctx.param("backend", "auto"))
            cur = m
        o = _io.mesh_output(ctx, m, "lod%d" % i, loaded.units, extra_meta={"ratio": r, "backend": backend})
        outs.append(o)
        info.append({"lod": i, "ratio": r, "tris": int(len(m.faces)), "backend": backend})
        ctx.progress((i + 1) / len(ratios), "lod%d" % i)
    return outs, {"lods": info}
