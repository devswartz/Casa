"""ops decimate + lods. Backends: meshoptimizer.simplify, pymeshlab quadric edge collapse, and for meshes with
UVs pymeshlab's texture-aware quadric (meshing_decimation_quadric_edge_collapse_with_texture: UV seams are
wedge attributes, so geometry welds across seams and UVs/material survive). backend "auto": UV mesh ->
pymeshlab_tex (same on Linux and Windows, where meshoptimizer has no wheel); no UVs -> meshopt when installed,
else pymeshlab. Params: target_tris | ratio, backend ("auto"|"meshopt"|"pymeshlab"|"pymeshlab_tex"),
target_error (meshopt, relative to mesh extent, default 0.02), lock_border."""
import os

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


def _png_1px(path):
    from PIL import Image
    Image.new("RGB", (1, 1), (128, 128, 128)).save(path)


def _pymeshlab_tex(mesh, target, preserve_boundary, tmp_dir=None):
    """Texture-preserving quadric collapse. Input: a trimesh with per-vertex UVs (split at seams).
    Output: a trimesh with per-vertex UVs again (split where wedge UVs differ) and the same material."""
    import pymeshlab
    uv = np.asarray(mesh.visual.uv, float)
    faces = np.asarray(mesh.faces, np.int64)
    wedge = uv[faces.reshape(-1)]                                    # (F*3, 2) UV per face corner
    welded = trimesh.Trimesh(mesh.vertices, faces, process=False)
    welded.merge_vertices(merge_tex=True, merge_norm=True)           # weld seams by position
    # pymeshlab's numpy constructor leaves the per-wedge texture index unset ("faces without texture"), so the
    # mesh goes in through a temporary OBJ + MTL (the loader assigns texture 0 to every wedge).
    import tempfile
    ms = pymeshlab.MeshSet()
    with tempfile.TemporaryDirectory(dir=tmp_dir) as td:
        objp = os.path.join(td, "in.obj")
        with open(os.path.join(td, "in.mtl"), "w") as f:
            f.write("newmtl m0\nmap_Kd tex.png\n")
        _png_1px(os.path.join(td, "tex.png"))
        F = np.asarray(welded.faces, np.int64) + 1
        T = np.arange(1, len(wedge) + 1).reshape(-1, 3)
        with open(objp, "w") as f:
            f.write("mtllib in.mtl\n")
            np.savetxt(f, np.asarray(welded.vertices, float), fmt="v %.9g %.9g %.9g")
            np.savetxt(f, wedge, fmt="vt %.9g %.9g")
            f.write("usemtl m0\n")
            np.savetxt(f, np.c_[F[:, 0], T[:, 0], F[:, 1], T[:, 1], F[:, 2], T[:, 2]], fmt="f %d/%d %d/%d %d/%d")
        ms.load_new_mesh(objp)
    ms.meshing_decimation_quadric_edge_collapse_with_texture(
        targetfacenum=int(target), qualitythr=0.5, extratcoordw=1.0, preserveboundary=bool(preserve_boundary),
        boundaryweight=1.0, optimalplacement=True, preservenormal=True, planarquadric=False)
    m = ms.current_mesh()
    V, F = m.vertex_matrix(), m.face_matrix().astype(np.int64)
    W = m.wedge_tex_coord_matrix().reshape(-1, 2)
    corner_v = F.reshape(-1)
    key = np.c_[corner_v.astype(np.float64), np.round(W, 7)]
    uniq, inv = np.unique(key, axis=0, return_inverse=True)
    inv = inv.reshape(-1)
    nv = V[uniq[:, 0].astype(np.int64)]
    out = trimesh.Trimesh(nv, inv.reshape(-1, 3), process=False)
    out.visual = trimesh.visual.TextureVisuals(uv=uniq[:, 1:3], material=getattr(mesh.visual, "material", None))
    return out, None


def decimate_mesh(ctx, mesh, target, backend="auto"):
    p = ctx.params
    if target >= len(mesh.faces):
        return mesh.copy(), "none", None
    uv = getattr(mesh.visual, "uv", None) is not None
    if backend == "auto":
        backend = "pymeshlab_tex" if uv else ("meshopt" if have_meshopt() else "pymeshlab")
    if backend == "pymeshlab_tex":
        if not uv:
            raise _io.OpError("bad_input", "backend pymeshlab_tex needs a mesh with UVs")
        m, e = _pymeshlab_tex(mesh, target, bool(p.get("lock_border", False)), getattr(ctx, "work", None))
        return m, "pymeshlab quadric (texture-aware)", e
    if backend == "meshopt":
        if not have_meshopt():
            raise _io.OpError("bad_input", "backend meshopt requested but meshoptimizer is not installed")
        err = float(p.get("target_error", 0.02))
        m, e = _meshopt(mesh, target, err, bool(p.get("lock_border", False)))
        if len(m.faces) > target * 1.5 and not uv:  # error-bounded simplify stopped early: relax the bound
            m, e = _meshopt(mesh, target, 1.0, bool(p.get("lock_border", False)))
        return m, "meshoptimizer", e
    if uv:
        ctx.warnings.append("pymeshlab backend drops UVs (use backend auto or pymeshlab_tex to keep them)")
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
