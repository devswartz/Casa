"""Self-intersecting faces without PyMeshLab (the validate fallback; see _backends.py).

Broad phase: a scipy KD-tree over triangle centroids (two triangles can only touch when their centroids are
closer than the sum of their circumscribing radii), then an AABB overlap test. Pairs that share a vertex
position are skipped (neighbours always touch; positions are welded first so UV/normal seam splits do not
make neighbours look apart), as PyMeshLab's per-face test does. Narrow phase: exact segment/triangle tests,
each edge of one triangle against the other and back (Moller-Trumbore, edges inclusive), vectorised in
chunks. Coplanar overlaps are not counted (the segment test needs a crossing), which the report says.

count = faces involved in at least one intersection (PyMeshLab's per-face count).
"""
import numpy as np
from scipy.spatial import cKDTree

METHOD = "kd-tree broad phase + exact edge/triangle test (count = faces involved; coplanar overlaps not counted)"


def _seg_tri(p0, p1, a, b, c, eps):
    d = p1 - p0
    e1, e2 = b - a, c - a
    h = np.cross(d, e2)
    det = np.einsum("ij,ij->i", e1, h)
    ok = np.abs(det) > eps
    inv = np.where(ok, 1.0 / np.where(ok, det, 1.0), 0.0)
    s = p0 - a
    u = inv * np.einsum("ij,ij->i", s, h)
    q = np.cross(s, e1)
    v = inv * np.einsum("ij,ij->i", d, q)
    t = inv * np.einsum("ij,ij->i", e2, q)
    tol = 1e-9   # inclusive: a crossing exactly on an edge counts (PyMeshLab counts it too)
    return ok & (u >= -tol) & (v >= -tol) & (u + v <= 1 + tol) & (t >= -tol) & (t <= 1 + tol)


def _candidates(tris):
    c = tris.mean(axis=1)
    r = np.linalg.norm(tris - c[:, None, :], axis=2).max(axis=1)
    tree = cKDTree(c)
    rs = float(np.percentile(r, 99)) if len(r) else 0.0
    small = np.nonzero(r <= rs)[0]
    pairs = []
    if len(small) > 1:
        sub = cKDTree(c[small])
        p = sub.query_pairs(2 * rs, output_type="ndarray")
        pairs.append(small[p])
    rmax = float(r.max()) if len(r) else 0.0
    for i in np.nonzero(r > rs)[0]:
        js = np.asarray(tree.query_ball_point(c[i], r[i] + rmax), np.int64)
        js = js[js != i]
        if len(js):
            pairs.append(np.c_[np.full(len(js), i), js])
    if not pairs:
        return np.zeros((0, 2), np.int64)
    P = np.sort(np.vstack(pairs), axis=1)
    return np.unique(P, axis=0)


def self_intersecting_faces(vertices, faces, chunk=200_000):
    """-> sorted array of face indices involved in a self-intersection."""
    V = np.asarray(vertices, float)
    F = np.asarray(faces, np.int64)
    if len(F) < 2:
        return np.zeros(0, np.int64)
    tris = V[F]
    diag = float(np.linalg.norm(V.max(axis=0) - V.min(axis=0))) or 1.0
    _, W = np.unique(np.round(V / (diag * 1e-7)).astype(np.int64), axis=0, return_inverse=True)
    W = W.reshape(-1)[F]                                     # welded vertex ids per face corner
    P = _candidates(tris)
    if not len(P):
        return np.zeros(0, np.int64)
    lo, hi = tris.min(axis=1), tris.max(axis=1)
    scale = float(np.linalg.norm(V.max(axis=0) - V.min(axis=0))) or 1.0
    eps = 1e-14 * scale ** 3   # det = e1 . (d x e2) is a length cubed
    hits = []
    for s0 in range(0, len(P), chunk):
        p = P[s0:s0 + chunk]
        i, j = p[:, 0], p[:, 1]
        ov = np.all((lo[i] <= hi[j]) & (lo[j] <= hi[i]), axis=1)
        fi, fj = W[i], W[j]
        shared = (fi[:, :, None] == fj[:, None, :]).any(axis=(1, 2))
        keep = ov & ~shared
        i, j = i[keep], j[keep]
        if not len(i):
            continue
        A, Bt = tris[i], tris[j]
        hit = np.zeros(len(i), bool)
        for (X, Y) in ((A, Bt), (Bt, A)):
            for k in range(3):
                hit |= _seg_tri(X[:, k], X[:, (k + 1) % 3], Y[:, 0], Y[:, 1], Y[:, 2], eps)
        hits.append(np.r_[i[hit], j[hit]])
    if not hits:
        return np.zeros(0, np.int64)
    return np.unique(np.concatenate(hits))
