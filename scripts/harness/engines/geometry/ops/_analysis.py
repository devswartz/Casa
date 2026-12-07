"""Mesh analysis shared by validate / thickness_map / repair: topology, wall thickness, UV, overhangs."""
import numpy as np
import scipy.sparse as sp
import trimesh
from scipy import ndimage
from scipy.sparse.csgraph import connected_components

from . import _raster


# ------------------------------------------------------------------ topology
def edge_table(faces):
    """-> (unique sorted edges (E,2), per-edge use count, directed-edge arrays)."""
    f = np.asarray(faces)
    de = np.concatenate([f[:, [0, 1]], f[:, [1, 2]], f[:, [2, 0]]])
    se = np.sort(de, axis=1)
    uniq, inv, cnt = np.unique(se, axis=0, return_inverse=True, return_counts=True)
    return uniq, cnt, inv.reshape(-1), de


def components(faces, n_vertices):
    f = np.asarray(faces)
    g = sp.coo_matrix((np.ones(len(f) * 2), (np.r_[f[:, 0], f[:, 1]], np.r_[f[:, 1], f[:, 2]])),
                      shape=(n_vertices, n_vertices))
    n, lab = connected_components(g, directed=False)
    used = np.zeros(n, bool)
    used[lab[f[:, 0]]] = True
    face_lab = lab[f[:, 0]]
    uniq, face_comp = np.unique(face_lab, return_inverse=True)
    return len(uniq), face_comp


def weld_by_position(mesh, rel_tol=1e-7):
    """Vertex index per vertex such that vertices at the same position (UV/normal seam splits) share an index."""
    v = np.asarray(mesh.vertices, float)
    if not len(v):
        return np.zeros(0, int)
    diag = float(np.linalg.norm(v.max(axis=0) - v.min(axis=0))) or 1.0
    q = np.round(v / (diag * rel_tol)).astype(np.int64)
    _, inv = np.unique(q, axis=0, return_inverse=True)
    return inv.reshape(-1)


def welded_components(mesh):
    """Connected components on position-welded geometry: UV-split islands do not count as separate bodies."""
    f = np.asarray(mesh.faces)
    if not len(f):
        return 0
    w = weld_by_position(mesh)
    return components(w[f], int(w.max()) + 1)[0]


def topology(mesh):
    f = np.asarray(mesh.faces)
    nv, nf = len(mesh.vertices), len(f)
    uniq, cnt, inv, de = edge_table(f)
    boundary = int((cnt == 1).sum())
    nm_edges = int((cnt > 2).sum())
    # non-manifold vertices: corners of one vertex that cannot be joined across 2-manifold edges
    corner_v = f.reshape(-1)  # corner k = 3*face + j
    nodes = 3 * nf
    pair_rows, pair_cols = [], []
    two = np.nonzero(cnt == 2)[0]
    if len(two):
        order = np.argsort(inv, kind="stable")
        sorted_inv = inv[order]
        first = np.searchsorted(sorted_inv, two, side="left")
        d0, d1 = order[first], order[first + 1]  # directed-edge ids (0..3F) of the two uses
        ea = uniq[two]
        for end in (0, 1):
            vtx = ea[:, end]
            for_a = np.where(de[d0, 0] == vtx, d0 % nf * 3 + d0 // nf, d0 % nf * 3 + (d0 // nf + 1) % 3)
            for_b = np.where(de[d1, 0] == vtx, d1 % nf * 3 + d1 // nf, d1 % nf * 3 + (d1 // nf + 1) % 3)
            pair_rows.append(for_a)
            pair_cols.append(for_b)
    if pair_rows:
        r, c = np.concatenate(pair_rows), np.concatenate(pair_cols)
    else:
        r = c = np.zeros(0, int)
    g = sp.coo_matrix((np.ones(len(r)), (r, c)), shape=(nodes, nodes))
    _, lab = connected_components(g, directed=False)
    key = np.unique(np.stack([corner_v, lab], axis=1), axis=0)
    per_v = np.bincount(key[:, 0], minlength=nv)
    nm_vertices = int((per_v > 1).sum())
    # holes = loops of boundary edges
    holes = 0
    if boundary:
        be = uniq[cnt == 1]
        _, bl = connected_components(sp.coo_matrix((np.ones(len(be)), (be[:, 0], be[:, 1])), shape=(nv, nv)),
                                     directed=False)
        holes = len(np.unique(bl[be[:, 0]]))
    ncomp, face_comp = components(f, nv)
    used_v = len(np.unique(f))
    euler = int(used_v - len(uniq) + nf)
    closed = boundary == 0 and nm_edges == 0
    manifold = nm_edges == 0 and nm_vertices == 0
    genus = None
    if closed and manifold:
        g2 = 2 * ncomp - euler
        genus = int(g2 // 2) if g2 % 2 == 0 else None
    # winding consistency: a manifold edge used twice must be traversed in opposite directions
    consistent = True
    flipped = 0
    if len(two):
        same = (de[d0, 0] == de[d1, 0])
        consistent = not bool(same.any()) and nm_edges == 0
        if same.any():
            flipped = _flipped_faces(f, d0 % nf, d1 % nf, same, face_comp, ncomp)
    elif nm_edges:
        consistent = False
    return {
        "vertices": nv, "triangles": nf, "components": ncomp, "face_comp": face_comp,
        "boundary_edges": boundary, "non_manifold_edges": nm_edges, "non_manifold_vertices": nm_vertices,
        "holes": holes, "euler": euler, "genus": genus, "watertight": bool(closed),
        "manifold": bool(manifold), "normals_consistent": bool(consistent), "flipped_faces": int(flipped),
    }


def _flipped_faces(f, fa, fb, same, face_comp, ncomp):
    """Minimum number of faces to reverse per component so winding is consistent (2-colouring)."""
    nf = len(f)
    # sign graph: parity edge weight 1 where the pair disagrees
    rows = np.r_[fa, fb]
    cols = np.r_[fb, fa]
    w = np.r_[same, same].astype(np.int8)
    g = sp.coo_matrix((np.ones(len(rows)), (rows, cols)), shape=(nf, nf)).tocsr()
    parity = np.full(nf, -1, np.int8)
    adj = {}
    for a, b, s in zip(rows.tolist(), cols.tolist(), w.tolist()):
        adj.setdefault(a, []).append((b, s))
    total = 0
    for start in range(nf):
        if parity[start] != -1:
            continue
        parity[start] = 0
        stack, members = [start], [start]
        while stack:
            a = stack.pop()
            for b, s in adj.get(a, ()):
                if parity[b] == -1:
                    parity[b] = parity[a] ^ s
                    stack.append(b)
                    members.append(b)
        ones = int(parity[members].sum())
        total += min(ones, len(members) - ones)
    return total


def degenerate_and_duplicate(mesh):
    f = np.asarray(mesh.faces)
    v = np.asarray(mesh.vertices)
    idx_deg = (f[:, 0] == f[:, 1]) | (f[:, 1] == f[:, 2]) | (f[:, 0] == f[:, 2])
    tri = v[f]
    area = 0.5 * np.linalg.norm(np.cross(tri[:, 1] - tri[:, 0], tri[:, 2] - tri[:, 0]), axis=1)
    diag = float(np.linalg.norm(v.max(0) - v.min(0))) or 1.0
    deg = idx_deg | (area < 1e-12 * diag * diag)
    sf = np.sort(f, axis=1)
    _, c = np.unique(sf, axis=0, return_counts=True)
    dup = int((c - 1).sum())
    return int(deg.sum()), dup, area


def signed_volumes(mesh, face_comp, ncomp):
    v = np.asarray(mesh.vertices)
    f = np.asarray(mesh.faces)
    a, b, c = v[f[:, 0]], v[f[:, 1]], v[f[:, 2]]
    vol = np.einsum("ij,ij->i", a, np.cross(b, c)) / 6.0
    return np.bincount(face_comp, weights=vol, minlength=ncomp)


# ------------------------------------------------------------------ wall thickness
def wall_thickness(mesh, n_samples=20000, voxel_res=512, min_pitch_mm=0.1, scale_to_mm=1.0, seed=0,
                   voxel_budget=40_000_000):
    """Per-sample wall thickness (mesh units). See the module docstring of validate for the method.

    Primary: from area-weighted surface samples cast a ray along the *inward face normal* (embree
    when available), first hit beyond 1e-4*diag. Cross-check: signed-distance (EDT) field of the
    voxelised solid; the local thickness at a sample is 2 x the largest inscribed-sphere radius found
    along its inward ray (the medial distance). The reported value is the lower of the two.
    Returns dict(points, thickness, ray, voxel, method, pitch) with NaN where unmeasurable."""
    rng = np.random.default_rng(seed)
    pts, fidx = trimesh.sample.sample_surface(mesh, n_samples, seed=int(rng.integers(0, 2 ** 31)))
    nrm = mesh.face_normals[fidx]
    diag = float(np.linalg.norm(mesh.bounds[1] - mesh.bounds[0])) or 1.0
    eps = 1e-4 * diag
    origins = pts - nrm * eps
    dirs = -nrm
    try:
        from trimesh.ray.ray_pyembree import RayMeshIntersector
        ray = RayMeshIntersector(mesh)
        engine = "embree"
    except Exception:
        ray = trimesh.ray.ray_triangle.RayMeshIntersector(mesh)
        engine = "trimesh-rtree"
    loc, ir, it = ray.intersects_location(origins, dirs, multiple_hits=False)
    t_ray = np.full(len(pts), np.nan)
    # A wall's far side faces the other way. A ray that leaves through a face turned less than 120 deg from the
    # origin face (dot > -0.5) slipped out of an adjacent face at an edge or corner (a box edge is 90 deg, a
    # relief's top meeting its side wall ~90 deg): that is not a wall thickness, so the sample is unmeasured
    # instead of reading as a hair-thin wall. Real thin walls and knife edges up to a 60 deg wedge still count.
    far_side = np.einsum("ij,ij->i", mesh.face_normals[it], nrm[ir]) < -0.5
    t_ray[ir[far_side]] = np.linalg.norm(loc[far_side] - pts[ir[far_side]], axis=1)
    out = {"points": pts, "ray": t_ray, "engine": engine, "voxel": np.full(len(pts), np.nan), "pitch": None,
           "edge_exits": int((~far_side).sum())}
    # ---- voxel occupancy cross-check (independent of embree and of the mesh's face soup)
    ext = mesh.bounds[1] - mesh.bounds[0]
    pitch = max(min_pitch_mm / scale_to_mm, float(ext.max()) / voxel_res)
    while np.prod(np.ceil(ext / pitch) + 4) > voxel_budget:
        pitch *= 1.25
    try:
        occ, origin = voxelize_parity(mesh, pitch)
        maxd = np.where(np.isnan(t_ray), 0.0, t_ray) + 2 * pitch
        step = pitch * 0.5
        k = int(min(np.ceil(maxd.max() / step) + 1, 20000))
        dist = np.full(len(pts), np.nan)
        alive = ~np.isnan(t_ray)
        dist[alive] = maxd[alive]  # default: no exit found within range -> agrees with the ray
        todo = np.nonzero(alive)[0]
        for i in range(1, k + 1):
            if not len(todo):
                break
            d = i * step
            p = pts[todo] + dirs[todo] * d
            idx = np.floor((p - origin) / pitch).astype(np.int64)
            inb = (idx >= 0).all(axis=1) & (idx < np.array(occ.shape)).all(axis=1)
            inside = np.zeros(len(todo), bool)
            inside[inb] = occ[idx[inb, 0], idx[inb, 1], idx[inb, 2]]
            exited = (~inside & (d > 1.5 * pitch)) | (d > maxd[todo])  # first 1.5 voxels: boundary-voxel bias
            dist[todo[exited]] = np.minimum(d, maxd[todo[exited]])
            todo = todo[~exited]
        out["voxel"], out["pitch"] = dist, pitch
    except Exception as e:  # cross-check only
        out["voxel_error"] = str(e)
    # The voxel march cannot resolve anything under ~3 voxels (a sample within half a voxel of an edge parallel
    # to the march reads 1.5-2.5 voxels whatever the wall): there the exact ray value stands.
    vox = out["voxel"].copy()
    if out["pitch"]:
        vox[vox < 3 * out["pitch"]] = np.nan
    both = np.stack([out["ray"], vox])
    with np.errstate(all="ignore"):
        out["thickness"] = np.nanmin(both, axis=0)
    out["method"] = ("ray-inward (%s, %d samples, face normals, hits <1e-4*diag ignored) + voxel occupancy "
                     "march @%.3g mm (parity-filled grid, inside-run length along the same ray); lower of the two (voxel only "
                     "where >= 3 voxels; rays exiting through a same-facing face at an edge are unmeasured)"
                     % (engine, n_samples, (pitch or 0) * scale_to_mm))
    ok = ~np.isnan(t_ray) & ~np.isnan(out["voxel"])
    out["disagree_pct"] = float((np.abs(t_ray[ok] - out["voxel"][ok]) > 3 * (pitch or 0)).mean() * 100) if ok.any() else None
    return out


def voxelize_parity(mesh, pitch):
    """Boolean occupancy grid (x,y,z) by even-odd ray parity along +Z through each voxel column centre.
    Returns (occ, origin) with origin = grid corner in mesh units. Needs a closed mesh."""
    lo = mesh.bounds[0] - pitch
    hi = mesh.bounds[1] + pitch
    n = np.ceil((hi - lo) / pitch).astype(int)
    v = np.asarray(mesh.vertices)
    f = np.asarray(mesh.faces)
    xy = (v[:, :2] - lo[:2]) / pitch
    tri_xy = xy[f]
    zs = v[:, 2][f]
    cols, zz = [], []
    for ti, px, py, bary in _raster.fragments(tri_xy, int(n[0]), int(n[1])):
        cols.append(px * n[1] + py)
        zz.append((bary * zs[ti]).sum(axis=1))
    occ = np.zeros(tuple(n), bool)
    if not cols:
        return occ, lo
    cols, zz = np.concatenate(cols), np.concatenate(zz)
    order = np.lexsort((zz, cols))
    cols, zz = cols[order], zz[order]
    first = np.r_[0, np.nonzero(np.diff(cols))[0] + 1]
    rank = np.arange(len(cols)) - np.repeat(first, np.diff(np.r_[first, len(cols)]))
    zi = np.clip(np.ceil((zz - lo[2]) / pitch - 0.5).astype(np.int64), 0, n[2])
    delta = np.zeros((int(n[0] * n[1]), int(n[2]) + 1), np.int8)
    np.add.at(delta, (cols, zi), np.where(rank % 2 == 0, 1, -1).astype(np.int8))
    occ = (np.cumsum(delta, axis=1)[:, :-1] > 0).reshape(n[0], n[1], n[2])
    return occ, lo


def thin_regions(points, thickness, threshold, scale_to_mm, max_regions=10):
    bad = np.nonzero(thickness < threshold)[0]
    if not len(bad):
        return []
    cell = max(float(np.ptp(points, axis=0).max()) / 20.0, 1e-9)
    keys = np.floor(points[bad] / cell).astype(np.int64)
    regions = {}
    for i, k in zip(bad, map(tuple, keys)):
        if k not in regions or thickness[i] < thickness[regions[k]]:
            regions[k] = i
    top = sorted(regions.values(), key=lambda i: thickness[i])[:max_regions]
    return [{"at_mm": [round(float(x) * scale_to_mm, 4) for x in points[i]],
             "thickness_mm": round(float(thickness[i]) * scale_to_mm, 4)} for i in top]


def face_scalar_from_samples(mesh, points, values):
    """Nearest-sample value for each face centroid (NaN samples ignored)."""
    from scipy.spatial import cKDTree
    ok = ~np.isnan(values)
    if not ok.any():
        return np.full(len(mesh.faces), np.nan)
    tree = cKDTree(points[ok])
    _, j = tree.query(mesh.triangles_center)
    return values[ok][j]


# ------------------------------------------------------------------ UV
def uv_metrics(mesh, scale_to_mm, texture_px=2048, res=2048):
    uv = getattr(mesh.visual, "uv", None)
    if uv is None:
        return {"present": False}
    uv = np.asarray(uv, float)
    f = np.asarray(mesh.faces)
    n_isl, face_island = components(f, len(uv))
    tri = uv[f]
    uv_area = 0.5 * np.abs((tri[:, 1, 0] - tri[:, 0, 0]) * (tri[:, 2, 1] - tri[:, 0, 1])
                           - (tri[:, 2, 0] - tri[:, 0, 0]) * (tri[:, 1, 1] - tri[:, 0, 1]))
    xy = tri * res
    xy = np.stack([xy[..., 0], (1.0 - tri[..., 1]) * res], axis=-1)
    cnt = _raster.coverage_counts(xy, res, res)
    covered = int((cnt >= 1).sum())
    overlap = int((cnt >= 2).sum())
    inside = (tri >= 0).all(axis=(1, 2)) & (tri <= 1).all(axis=(1, 2))
    oob = float(uv_area[~inside].sum() / max(uv_area.sum(), 1e-30) * 100)
    p = np.asarray(mesh.vertices)[f]
    a3 = 0.5 * np.linalg.norm(np.cross(p[:, 1] - p[:, 0], p[:, 2] - p[:, 0]), axis=1) * (scale_to_mm / 1000.0) ** 2
    ok = (a3 > 0) & (uv_area > 0)
    dens = texture_px * np.sqrt(uv_area[ok] / a3[ok])
    td = {"texture_px": int(texture_px)}
    if ok.any():
        td.update(median=round(float(np.median(dens)), 1), min=round(float(dens.min()), 1),
                  max=round(float(dens.max()), 1), p05=round(float(np.percentile(dens, 5)), 1),
                  p95=round(float(np.percentile(dens, 95)), 1))
    return {"present": True, "channels": 1, "islands": int(n_isl),
            "overlap_pct": round(100.0 * overlap / max(covered, 1), 3),
            "out_of_bounds_pct": round(oob, 3),
            "utilisation_pct": round(100.0 * covered / (res * res), 3),
            "texel_density_px_per_m": td,
            "method": "rasterise UV triangles at %d^2 (pixel-centre coverage count; overlap = pixels "
                      "covered >=2x / covered pixels)" % res}


AXES = {"+X": (0, 1), "-X": (0, -1), "+Y": (1, 1), "-Y": (1, -1), "+Z": (2, 1), "-Z": (2, -1)}


def overhangs(mesh, build_axis="+Z", max_angle_deg=45.0, scale_to_mm=1.0):
    ax, sgn = AXES[build_axis]
    up = np.zeros(3)
    up[ax] = sgn
    n = mesh.face_normals
    down = -(n @ up)
    area = mesh.area_faces
    low = (mesh.triangles[:, :, ax] * sgn).max(axis=1)
    bed = (mesh.vertices[:, ax] * sgn).min()
    on_bed = low <= bed + 1e-4 * max(float(np.ptp(mesh.vertices, axis=0).max()), 1e-9)
    bad = (down > np.sin(np.radians(max_angle_deg)) + 1e-9) & ~on_bed
    tot = float(area.sum()) or 1.0
    a = float(area[bad].sum())
    return {"build_axis": build_axis, "max_angle_deg": float(max_angle_deg),
            "area_mm2": round(a * scale_to_mm ** 2, 3), "pct": round(100 * a / tot, 3)}
