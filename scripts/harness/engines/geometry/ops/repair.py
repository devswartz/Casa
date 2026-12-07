"""op repair: pymeshlab clean-up + hole closing, trimesh winding fixes, manifold3d as last resort.

Where PyMeshLab's clean/meshing filters are unavailable (blocked by Windows App Control; see _backends.py) the
same steps run on trimesh + numpy instead (``metrics.backend`` = "trimesh+manifold3d" and a warning say so):
merge vertices within merge_tol, drop duplicate and degenerate faces, drop the smallest faces on non-manifold
edges, fan-fill boundary loops of up to max_hole_edges edges, fix winding; then the manifold3d rebuild.

Params: merge_tol (relative to bbox diag, default 1e-7), remove_degenerate, remove_duplicate_faces,
remove_non_manifold, close_holes (bool), max_hole_edges (default 200), fix_normals,
remove_small_components_pct (components with fewer than this % of all triangles are dropped; 0 = off),
via_manifold ("auto" = only if still not watertight, true/false)."""
import numpy as np
import trimesh

from . import _analysis as A
from . import _backends as B
from . import _io

REPAIR_FILTERS = B.decl().get("ops", {}).get("repair", {}).get("filters", [])


def _state(mesh):
    t = A.topology(mesh)
    return {k: t[k] for k in ("triangles", "vertices", "components", "watertight", "manifold", "boundary_edges",
                              "non_manifold_edges", "non_manifold_vertices", "normals_consistent", "holes")}


def _ml(mesh, pymeshlab):
    ms = pymeshlab.MeshSet()
    ms.add_mesh(pymeshlab.Mesh(np.asarray(mesh.vertices, float), np.asarray(mesh.faces, np.int32)))
    return ms


def _from_ml(ms):
    m = ms.current_mesh()
    return trimesh.Trimesh(m.vertex_matrix(), m.face_matrix(), process=False)


def _drop_small(mesh, pct):
    n, comp = A.components(mesh.faces, len(mesh.vertices))
    if n <= 1:
        return mesh, 0
    counts = np.bincount(comp)
    keep = counts >= (pct / 100.0) * len(mesh.faces)
    keep[np.argmax(counts)] = True
    removed = int((~keep).sum())
    if removed:
        m2 = trimesh.Trimesh(mesh.vertices, mesh.faces[keep[comp]], process=False)
        m2.remove_unreferenced_vertices()
        return m2, removed
    return mesh, 0


def _boundary_loops(faces):
    """Directed boundary edges (a->b as they appear in a face) chained into closed loops of vertex ids."""
    uniq, cnt, inv, de = A.edge_table(faces)
    b = de[cnt[inv] == 1]
    nxt = {}
    for a, c in b:
        nxt.setdefault(int(a), []).append(int(c))
    loops, seen = [], set()
    for a0, c0 in b:
        a0, c0 = int(a0), int(c0)
        if (a0, c0) in seen:
            continue
        loop, a, c = [a0], a0, c0
        ok = True
        while True:
            seen.add((a, c))
            if c == a0:
                break
            if c in loop or len(loop) > len(b):
                ok = False
                break
            loop.append(c)
            cand = [x for x in nxt.get(c, []) if (c, x) not in seen]
            if not cand:
                ok = False
                break
            a, c = c, cand[0]
        if ok and len(loop) >= 3:
            loops.append(loop)
    return loops


def _fill_holes(m, max_edges):
    """Fan-triangulate each boundary loop of <= max_edges edges around a new centroid vertex, wound against
    the loop's existing faces. -> (mesh, holes filled)."""
    loops = [lp for lp in _boundary_loops(m.faces) if len(lp) <= max_edges]
    if not loops:
        return m, 0
    V = [np.asarray(m.vertices, float)]
    F = [np.asarray(m.faces, np.int64)]
    n = len(V[0])
    for lp in loops:
        ring = np.asarray(lp, np.int64)
        if len(ring) == 3:
            F.append(ring[[2, 1, 0]][None, :])
            continue
        V.append(V[0][ring].mean(axis=0)[None, :])
        nxt = np.roll(ring, -1)
        F.append(np.c_[nxt, ring, np.full(len(ring), n)])
        n += 1
    return trimesh.Trimesh(np.vstack(V), np.vstack(F), process=False), len(loops)


def _drop_nonmanifold_edges(m):
    """For each edge used by more than two faces keep its two largest faces. -> (mesh, faces removed)."""
    uniq, cnt, inv, de = A.edge_table(m.faces)
    bad = np.nonzero(cnt > 2)[0]
    if not len(bad):
        return m, 0
    nf = len(m.faces)
    face_of = np.tile(np.arange(nf), 3)
    area = m.area_faces
    drop = np.zeros(nf, bool)
    order = np.argsort(inv, kind="stable")
    starts = np.searchsorted(inv[order], bad)
    for e, s0 in zip(bad, starts):
        fs = face_of[order[s0:s0 + cnt[e]]]
        fs = fs[np.argsort(-area[fs])]
        drop[fs[2:]] = True
    m2 = trimesh.Trimesh(m.vertices, m.faces[~drop], process=False)
    m2.remove_unreferenced_vertices()
    return m2, int(drop.sum())


def repair_mesh_trimesh(mesh, p, log):
    """The PyMeshLab-free path: same steps on trimesh/numpy."""
    diag = float(np.linalg.norm(mesh.bounds[1] - mesh.bounds[0])) or 1.0
    w = A.weld_by_position(mesh, rel_tol=float(p.get("merge_tol", 1e-7)) or 1e-12)
    _, first = np.unique(w, return_index=True)
    m = trimesh.Trimesh(np.asarray(mesh.vertices, float)[first], w[np.asarray(mesh.faces)], process=False)
    log.append("merge_close_vertices")
    if p.get("remove_duplicate_faces", True):
        m.update_faces(m.unique_faces())
        log.append("remove_duplicate_faces")
    if p.get("remove_degenerate", True):
        f = m.faces
        keep = (f[:, 0] != f[:, 1]) & (f[:, 1] != f[:, 2]) & (f[:, 0] != f[:, 2])
        m.update_faces(keep)
        m.update_faces(m.unique_faces())
        log.append("remove_degenerate")
    if p.get("remove_non_manifold", True):
        m, k = _drop_nonmanifold_edges(m)
        log.append("remove_non_manifold" + (" (%d faces)" % k if k else ""))
    m.remove_unreferenced_vertices()
    if p.get("close_holes", True):
        m, k = _fill_holes(m, int(p.get("max_hole_edges", 200)))
        log.append("close_holes" + (" (%d)" % k if k else ""))
    return _finish(m, p, log, diag)


def _finish(m, p, log, diag):
    # trimesh: drop zero-area faces by index, then winding
    area = m.area_faces
    if p.get("remove_degenerate", True) and (area < 1e-14 * diag * diag).any():
        m.update_faces(area >= 1e-14 * diag * diag)
        m.remove_unreferenced_vertices()
    pct = float(p.get("remove_small_components_pct", 0.0))
    if pct > 0:
        m, removed = _drop_small(m, pct)
        if removed:
            log.append("removed %d small components" % removed)
    if p.get("fix_normals", True):
        trimesh.repair.fix_winding(m)
        trimesh.repair.fix_inversion(m)
        log.append("fix_normals")
    return m


def repair_mesh(mesh, p, log, pymeshlab):
    diag = float(np.linalg.norm(mesh.bounds[1] - mesh.bounds[0])) or 1.0
    ms = _ml(mesh, pymeshlab)
    if p.get("remove_duplicate_faces", True):
        ms.meshing_remove_duplicate_faces()
        log.append("remove_duplicate_faces")
    ms.meshing_merge_close_vertices(threshold=pymeshlab.PureValue(diag * float(p.get("merge_tol", 1e-7))))
    ms.meshing_remove_duplicate_vertices()
    log.append("merge_close_vertices")
    if p.get("remove_degenerate", True):
        ms.meshing_remove_duplicate_faces()
        try:
            ms.meshing_remove_null_faces()
        except Exception:
            pass
        log.append("remove_degenerate")
    if p.get("remove_non_manifold", True):
        ms.meshing_repair_non_manifold_edges(method="Remove Faces")
        ms.meshing_repair_non_manifold_vertices(vertdispratio=0.0)
        log.append("remove_non_manifold")
    ms.meshing_remove_unreferenced_vertices()
    if p.get("close_holes", True):
        ms.meshing_close_holes(maxholesize=int(p.get("max_hole_edges", 200)), selfintersection=False)
        log.append("close_holes")
    return _finish(_from_ml(ms), p, log, diag)


def run(ctx):
    path = ctx.need("mesh")
    loaded = _io.load_mesh(path, ctx.params.get("units"))
    mesh = loaded.mesh
    has_uv = getattr(mesh.visual, "uv", None) is not None
    if has_uv:
        ctx.warnings.append("repair rebuilds geometry: UVs/materials of the input are dropped")
        mesh = trimesh.Trimesh(mesh.vertices, mesh.faces, process=False)
        mesh.merge_vertices()
    before = _state(mesh)
    log = []
    pml, why = B.pml_for(REPAIR_FILTERS)
    if pml is not None:
        m = repair_mesh(mesh, ctx.params, log, pml)
        backend = "pymeshlab"
    else:
        m = repair_mesh_trimesh(mesh, ctx.params, log)
        backend = "trimesh+manifold3d"
        B.fallback_warning(ctx, "repair", "trimesh clean-up + hole fan-fill + manifold3d", why)
    after = _state(m)
    via = ctx.param("via_manifold", "auto")
    if via is True or (via == "auto" and not (after["watertight"] and after["manifold"])):
        try:
            import manifold3d
            mm = manifold3d.Manifold(manifold3d.Mesh(vert_properties=np.asarray(m.vertices, np.float32),
                                                     tri_verts=np.asarray(m.faces, np.uint32)))
            if str(mm.status()).endswith("NoError") and not mm.is_empty():
                r = mm.to_mesh()
                m2 = trimesh.Trimesh(np.asarray(r.vert_properties)[:, :3], np.asarray(r.tri_verts), process=False)
                s2 = _state(m2)
                if s2["watertight"] and s2["manifold"]:
                    m, after = m2, s2
                    log.append("rebuilt via manifold3d")
            else:
                log.append("manifold3d refused: %s" % mm.status())
        except Exception as e:
            log.append("manifold3d failed: %s" % e)
    if not (after["watertight"] and after["manifold"]):
        ctx.warnings.append("mesh is still not watertight/manifold after repair: %s%s" % (
            after, "" if backend == "pymeshlab" else
            " (fallback path; blender remesh_voxel rebuilds a closed surface at a chosen voxel size)"))
    out = _io.mesh_output(ctx, m, ctx.param("name", "mesh"), loaded.units, extra_meta={"repaired": True})
    return [out], {"backend": backend, "before": before, "after": after, "steps": log, "units": loaded.units,
                   "fixed": bool(after["watertight"] and after["manifold"])}
