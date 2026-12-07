"""ops decimate + lods. Backends: meshoptimizer.simplify, pymeshlab quadric edge collapse, and for meshes with
UVs pymeshlab's texture-aware quadric (meshing_decimation_quadric_edge_collapse_with_texture: UV seams are
wedge attributes, so geometry welds across seams and UVs/material survive). backend "auto": UV mesh ->
pymeshlab_tex (same on Linux and Windows, where meshoptimizer has no wheel); no UVs -> meshopt when installed,
else pymeshlab. Params: target_tris | ratio, backend ("auto"|"meshopt"|"pymeshlab"|"pymeshlab_tex"),
target_error (meshopt, relative to mesh extent, default 0.02), lock_border.

Where PyMeshLab's decimation filters are unavailable (Windows App Control; see _backends.py) the pymeshlab
backends fall back to fast_simplification (quadric; Windows wheels): plain meshes directly, UV meshes by
decimating the seam-welded geometry and reprojecting each corner's UV from the closest point of the source's
same UV chart (backend "fast_simplification_uv": UVs + material survive, seams may shift by up to a triangle).
Every fallback sets metrics.backend and adds a warning naming the unavailable backend."""
import os

import numpy as np
import trimesh

from . import _analysis as A
from . import _backends as B
from . import _io

QUADRIC = ["meshing_decimation_quadric_edge_collapse"]
QUADRIC_TEX = ["meshing_decimation_quadric_edge_collapse_with_texture", "load_new_mesh"]


def have_meshopt():
    return B.module_status("meshoptimizer")[0]


def _fast(mesh, target):
    """fast_simplification quadric on positions -> (trimesh, None)."""
    import fast_simplification
    n = len(mesh.faces)
    red = min(max(1.0 - float(target) / n, 0.0), 0.999)
    v, f = fast_simplification.simplify(np.asarray(mesh.vertices, np.float64), np.asarray(mesh.faces, np.int64),
                                        target_reduction=red)
    m = trimesh.Trimesh(v, f, process=False)
    m.remove_unreferenced_vertices()
    return m, None


def _fast_uv(mesh, target):
    """UV-keeping fallback: weld seams, decimate positions with fast_simplification, then give every output
    face corner the UV of the closest source point within the source UV chart that the face's centroid falls
    in (so a face never straddles two charts). Output is split per (vertex, uv) like _pymeshlab_tex."""
    uv = np.asarray(mesh.visual.uv, float)
    faces = np.asarray(mesh.faces, np.int64)
    welded = trimesh.Trimesh(mesh.vertices, faces, process=False)
    welded.merge_vertices(merge_tex=True, merge_norm=True)
    dec, _ = _fast(welded, target)
    if not len(dec.faces):
        return dec, None
    _, chart_all = A.components(faces, len(mesh.vertices))         # UV charts = components of the split mesh
    # zero-area source triangles have no barycentric frame (NaN UVs): project onto the others only
    live = np.nonzero(trimesh.Trimesh(mesh.vertices, faces, process=False).area_faces >
                      1e-12 * max(float(np.ptp(mesh.vertices, axis=0).max()), 1e-12) ** 2)[0]
    if not len(live):
        live = np.arange(len(faces))
    faces, chart_of = faces[live], chart_all[live]
    src = trimesh.Trimesh(mesh.vertices, faces, process=False)
    _, _, tri_c = trimesh.proximity.closest_point(src, dec.triangles_center)
    face_chart = chart_of[tri_c]
    V, F = np.asarray(dec.vertices), np.asarray(dec.faces, np.int64)
    pts_v, _, tri_v = trimesh.proximity.closest_point(src, V)
    corner_v = F.reshape(-1)
    corner_chart = np.repeat(face_chart, 3)
    pts, tri = pts_v[corner_v].copy(), tri_v[corner_v].copy()
    bad = np.nonzero(chart_of[tri] != corner_chart)[0]
    for c in np.unique(corner_chart[bad]):
        sel = bad[corner_chart[bad] == c]
        fid = np.nonzero(chart_of == c)[0]
        sub = trimesh.Trimesh(mesh.vertices, faces[fid], process=False)
        p2, _, t2 = trimesh.proximity.closest_point(sub, V[corner_v[sel]])
        pts[sel], tri[sel] = p2, fid[t2]
    with np.errstate(divide="ignore", invalid="ignore"):
        bary = trimesh.triangles.points_to_barycentric(src.triangles[tri], pts)
    cuv = (uv[faces[tri]] * bary[:, :, None]).sum(axis=1)
    bad = ~np.isfinite(cuv).all(axis=1)
    if bad.any():   # any remaining degenerate frame: the UV of the triangle's nearest corner
        tb = src.triangles[tri[bad]]
        near = np.linalg.norm(tb - pts[bad][:, None, :], axis=2).argmin(axis=1)
        cuv[bad] = uv[faces[tri[bad], near]]
    key = np.c_[corner_v.astype(np.float64), np.round(cuv, 7)]
    uniq, inv = np.unique(key, axis=0, return_inverse=True)
    out = trimesh.Trimesh(V[uniq[:, 0].astype(np.int64)], inv.reshape(-1, 3), process=False)
    out.visual = trimesh.visual.TextureVisuals(uv=uniq[:, 1:3], material=getattr(mesh.visual, "material", None))
    return out, None


def _fallback(ctx, mesh, target, uv, why, wanted):
    ok, fs_why = B.module_status("fast_simplification")
    if not ok:
        raise _io.OpError("engine_error", "no decimation backend here: %s unavailable (%s) and fast_simplification "
                          "unavailable (%s); decimate in Blender instead" % (wanted, why, fs_why))
    op = ctx.req.get("op") or "decimate"
    if uv:
        m, e = _fast_uv(mesh, target)
        B.fallback_warning(ctx, op, "fast_simplification quadric with UVs reprojected per chart "
                           "(seams may shift slightly)", why, unavailable=wanted)
        return m, "fast_simplification_uv", e
    m, e = _fast(mesh, target)
    B.fallback_warning(ctx, op, "fast_simplification quadric%s" % (
        "" if mesh.is_watertight or not ctx.param("lock_border", True) else " (open borders are not locked)"),
        why, unavailable=wanted)
    return m, "fast_simplification", e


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


def _pymeshlab(mesh, target, preserve_boundary, pymeshlab):
    ms = pymeshlab.MeshSet()
    ms.add_mesh(pymeshlab.Mesh(np.asarray(mesh.vertices, float), np.asarray(mesh.faces, np.int32)))
    ms.meshing_decimation_quadric_edge_collapse(targetfacenum=int(target), preserveboundary=bool(preserve_boundary),
                                                preservenormal=True, preservetopology=False, qualitythr=0.5)
    m = ms.current_mesh()
    return trimesh.Trimesh(m.vertex_matrix(), m.face_matrix(), process=False), None


def _png_1px(path):
    from PIL import Image
    Image.new("RGB", (1, 1), (128, 128, 128)).save(path)


def _pymeshlab_tex(mesh, target, preserve_boundary, pymeshlab, tmp_dir=None):
    """Texture-preserving quadric collapse. Input: a trimesh with per-vertex UVs (split at seams).
    Output: a trimesh with per-vertex UVs again (split where wedge UVs differ) and the same material."""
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
    if backend == "fast_simplification":
        if uv:
            m, e = _fast_uv(mesh, target)
            return m, "fast_simplification_uv", e
        m, e = _fast(mesh, target)
        return m, "fast_simplification", e
    if backend == "pymeshlab_tex":
        if not uv:
            raise _io.OpError("bad_input", "backend pymeshlab_tex needs a mesh with UVs")
        pml, why = B.pml_for(QUADRIC_TEX)
        if pml is None:
            return _fallback(ctx, mesh, target, True, why, "pymeshlab_tex")
        m, e = _pymeshlab_tex(mesh, target, bool(p.get("lock_border", False)), pml, getattr(ctx, "work", None))
        return m, "pymeshlab quadric (texture-aware)", e
    if backend == "meshopt":
        if not have_meshopt():
            raise _io.OpError("bad_input", "backend meshopt requested but meshoptimizer is not installed")
        err = float(p.get("target_error", 0.02))
        m, e = _meshopt(mesh, target, err, bool(p.get("lock_border", False)))
        if len(m.faces) > target * 1.5 and not uv:  # error-bounded simplify stopped early: relax the bound
            m, e = _meshopt(mesh, target, 1.0, bool(p.get("lock_border", False)))
        return m, "meshoptimizer", e
    pml, why = B.pml_for(QUADRIC)
    if uv:
        ctx.warnings.append("pymeshlab backend drops UVs (use backend auto or pymeshlab_tex to keep them)")
        mesh = trimesh.Trimesh(mesh.vertices, mesh.faces, process=False)
    if pml is None:
        return _fallback(ctx, mesh, target, False, why, "pymeshlab")
    m, e = _pymeshlab(mesh, target, bool(p.get("lock_border", True)), pml)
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
    used = sorted({x["backend"] for x in info} - {"source", "none"})
    return outs, {"lods": info, "backend": used[0] if len(used) == 1 else (", ".join(used) or "none")}
