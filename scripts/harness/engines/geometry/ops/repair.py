"""op repair: pymeshlab clean-up + hole closing, trimesh winding fixes, manifold3d as last resort.

Params: merge_tol (relative to bbox diag, default 1e-7), remove_degenerate, remove_duplicate_faces,
remove_non_manifold, close_holes (bool), max_hole_edges (default 200), fix_normals,
remove_small_components_pct (components with fewer than this % of all triangles are dropped; 0 = off),
via_manifold ("auto" = only if still not watertight, true/false)."""
import numpy as np
import trimesh

from . import _analysis as A
from . import _io


def _state(mesh):
    t = A.topology(mesh)
    return {k: t[k] for k in ("triangles", "vertices", "components", "watertight", "manifold", "boundary_edges",
                              "non_manifold_edges", "non_manifold_vertices", "normals_consistent", "holes")}


def _ml(mesh):
    import pymeshlab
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


def repair_mesh(mesh, p, log):
    diag = float(np.linalg.norm(mesh.bounds[1] - mesh.bounds[0])) or 1.0
    import pymeshlab
    ms = _ml(mesh)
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
    m = _from_ml(ms)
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
    m = repair_mesh(mesh, ctx.params, log)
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
        ctx.warnings.append("mesh is still not watertight/manifold after repair: %s" % after)
    out = _io.mesh_output(ctx, m, ctx.param("name", "mesh"), loaded.units, extra_meta={"repaired": True})
    return [out], {"before": before, "after": after, "steps": log, "units": loaded.units,
                   "fixed": bool(after["watertight"] and after["manifold"])}
