"""Self-intersecting faces without PyMeshLab (the validate fallback; see _backends.py).

Memory and time are bounded (an unbounded centroid-radius broad phase once reached 19 GB on a 25k-face
heightmap relief, whose few big flat cap triangles matched almost every centroid):

- Broad phase: a uniform grid over triangle AABBs, cell size = the median AABB extent (doubled until the
  entries fit MAX_ENTRIES). "Big" triangles (AABB over BIG_CELLS cells: long slivers, flat caps, a relief's
  bottom fan) stay out of the grid, so they cannot multiply pairs across shared cells: each is joined against
  the small-triangle grid with per-batch dedupe, and big-vs-big pairs are walked in row blocks.
- Pairs are generated cell by cell, in chunks of at most CHUNK_PAIRS, and never collected globally: a pair
  is tested only in the cell holding the min corner of the two AABBs' overlap, so no dedupe is needed.
- Pairs whose AABBs do not overlap, or that share a vertex position (neighbours always touch; positions
  welded first so UV/normal seam splits do not make neighbours look apart), are skipped, as PyMeshLab does.
- Narrow phase: exact segment/triangle tests, each edge of one triangle against the other and back
  (Moller-Trumbore, edges inclusive). Coplanar overlaps are not counted (the report says so).
- Budget: above MAX_PAIRS candidate pairs in total, or MAX_SECONDS, it stops and returns complete=False with
  the limit named; validate then reports count null plus a warning, never a silent partial number.

count = faces involved in at least one intersection (PyMeshLab's per-face count).
"""
import time

import numpy as np

METHOD = "uniform-grid broad phase + exact edge/triangle test (count = faces involved; coplanar overlaps not counted)"
MAX_ENTRIES = 4_000_000      # cell entries (triangle, cell) in the grid
CHUNK_PAIRS = 400_000        # candidate pairs tested per numpy batch
MAX_PAIRS = 60_000_000       # total candidate pairs before giving up
MAX_SECONDS = 120.0
BIG_CELLS = 27           # a triangle whose AABB covers more cells is 'big': kept out of the grid
MAX_BIG = 20_000         # more big triangles than this -> coarser grid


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


def _entries(lo, hi, h, origin, idx):
    """Cell entries for triangles idx: (cell key, triangle) arrays, or None above MAX_ENTRIES."""
    imin = np.floor((lo[idx] - origin) / h).astype(np.int64)
    imax = np.floor((hi[idx] - origin) / h).astype(np.int64)
    span = imax - imin + 1
    per = span.prod(axis=1)
    total = int(per.sum())
    if total > MAX_ENTRIES:
        return None
    tri = np.repeat(idx, per)
    k = np.arange(total) - np.repeat(np.cumsum(per) - per, per)      # index within the triangle's box
    sx, sy = np.repeat(span[:, 0], per), np.repeat(span[:, 1], per)
    ix = np.repeat(imin[:, 0], per) + k % sx
    iy = np.repeat(imin[:, 1], per) + (k // sx) % sy
    iz = np.repeat(imin[:, 2], per) + k // (sx * sy)
    return _key(ix, iy, iz), tri


def _key(ix, iy, iz):
    return (ix * 2_000_003 + iy) * 2_000_003 + iz       # cells stay < 2e6 per axis (MAX_ENTRIES bounds them)


def _expand(lens):
    """For row lengths `lens`: (row index per item, offset within row)."""
    rows = np.repeat(np.arange(len(lens)), lens)
    return rows, np.arange(int(lens.sum())) - np.repeat(np.cumsum(lens) - lens, lens)


def _small_pairs(key, tri):
    """Small-vs-small pairs, cell by cell: (i, j, cell) batches of <= CHUNK_PAIRS. A pair is generated in
    every cell both triangles touch; the caller keeps it only in the cell owning its AABB overlap."""
    order = np.argsort(key, kind="stable")
    key, tri = key[order], tri[order]
    starts = np.r_[0, np.nonzero(np.diff(key))[0] + 1]
    counts = np.diff(np.r_[starts, len(key)])
    multi = counts > 1
    starts, counts = starts[multi], counts[multi]
    npairs = counts * (counts - 1) // 2
    small = npairs <= CHUNK_PAIRS
    for c in np.unique(counts[small]).tolist():
        idx = starts[small & (counts == c)]
        a, b = np.triu_indices(c, 1)
        step = max(1, CHUNK_PAIRS // len(a))
        for k in range(0, len(idx), step):
            s0 = idx[k:k + step]
            yield (tri[s0[:, None] + a[None, :]].ravel(), tri[s0[:, None] + b[None, :]].ravel(),
                   np.repeat(key[s0], len(a)))
    for s0, c in zip(starts[~small].tolist(), counts[~small].tolist()):
        members, cell = tri[s0:s0 + c], key[s0]
        rows = max(1, CHUNK_PAIRS // c)
        for r0 in range(0, c - 1, rows):
            a = np.arange(r0, min(c - 1, r0 + rows))
            A, off = _expand(c - 1 - a)
            A = a[A]
            yield members[A], members[A + 1 + off], np.full(len(A), cell)


def _big_small_pairs(bkey, btri, skey, stri):
    """Big-vs-small pairs via the small grid, deduplicated within each batch (big entries are grouped by
    triangle, so a big triangle's duplicates fall in one batch)."""
    o = np.argsort(skey, kind="stable")
    skey, stri = skey[o], stri[o]
    o = np.argsort(btri, kind="stable")
    bkey, btri = bkey[o], btri[o]
    lo_ = np.searchsorted(skey, bkey, "left")
    cnt = np.searchsorted(skey, bkey, "right") - lo_
    csum = np.cumsum(cnt)
    e0 = 0
    while e0 < len(bkey):
        base = csum[e0 - 1] if e0 else 0
        e1 = max(e0 + 1, int(np.searchsorted(csum, base + CHUNK_PAIRS, "right")))
        rows, off = _expand(cnt[e0:e1])
        if len(rows):
            i = btri[e0:e1][rows]
            j = stri[lo_[e0:e1][rows] + off]
            code = np.unique(i.astype(np.int64) * (int(stri.max()) + 1) + j)
            yield code // (int(stri.max()) + 1), code % (int(stri.max()) + 1), None
        e0 = e1


def _big_big_pairs(big):
    n = len(big)
    rows = max(1, CHUNK_PAIRS // max(n, 1))
    for r0 in range(0, n - 1, rows):
        a = np.arange(r0, min(n - 1, r0 + rows))
        A, off = _expand(n - 1 - a)
        A = a[A]
        yield big[A], big[A + 1 + off], None


def self_intersections_bounded(vertices, faces):
    """-> (face indices involved, info {complete, reason, pairs_tested, cell, big})."""
    t0 = time.monotonic()
    V = np.asarray(vertices, float)
    F = np.asarray(faces, np.int64)
    info = {"complete": True, "reason": None, "pairs_tested": 0}
    if len(F) < 2:
        return np.zeros(0, np.int64), info
    tris = V[F]
    lo, hi = tris.min(axis=1), tris.max(axis=1)
    diag = float(np.linalg.norm(V.max(axis=0) - V.min(axis=0))) or 1.0
    _, W = np.unique(np.round(V / (diag * 1e-7)).astype(np.int64), axis=0, return_inverse=True)
    W = W.reshape(-1)[F]                                     # welded vertex ids per face corner
    h = max(float(np.median((hi - lo).max(axis=1))), diag * 1e-6)
    origin = lo.min(axis=0)
    while True:
        cells = (np.floor((hi - origin) / h) - np.floor((lo - origin) / h) + 1).prod(axis=1)
        bigm = cells > BIG_CELLS
        if bigm.sum() > MAX_BIG:                             # too many big ones: coarser grid
            h *= 2.0
            continue
        small, big = np.nonzero(~bigm)[0], np.nonzero(bigm)[0]
        se = _entries(lo, hi, h, origin, small)
        be = _entries(lo, hi, h, origin, big) if len(big) else (np.zeros(0, np.int64), np.zeros(0, np.int64))
        if se is not None and be is not None:
            break
        h *= 2.0
    info.update(cell=h, big=int(len(big)))
    eps = 1e-14 * diag ** 3   # det = e1 . (d x e2) is a length cubed
    hits = []

    def batches():
        yield from _small_pairs(*se)
        if len(big):
            yield from _big_small_pairs(be[0], be[1], se[0], se[1])
            yield from _big_big_pairs(big)

    for i, j, cell in batches():
        info["pairs_tested"] += len(i)
        olo = np.maximum(lo[i], lo[j])
        keep = np.all(olo <= np.minimum(hi[i], hi[j]), axis=1)
        if cell is not None:   # small-small: test only in the cell holding the min corner of the AABB overlap
            oc = np.floor((olo - origin) / h).astype(np.int64)
            keep &= _key(oc[:, 0], oc[:, 1], oc[:, 2]) == cell
        i, j = i[keep], j[keep]
        if len(i):
            shared = (W[i][:, :, None] == W[j][:, None, :]).any(axis=(1, 2))
            i, j = i[~shared], j[~shared]
        if len(i):
            A, B = tris[i], tris[j]
            hit = np.zeros(len(i), bool)
            for (X, Y) in ((A, B), (B, A)):
                for k in range(3):
                    hit |= _seg_tri(X[:, k], X[:, (k + 1) % 3], Y[:, 0], Y[:, 1], Y[:, 2], eps)
            if hit.any():
                hits.append(np.r_[i[hit], j[hit]])
        if info["pairs_tested"] > MAX_PAIRS:
            info.update(complete=False, reason="candidate pairs > %d" % MAX_PAIRS)
            break
        if time.monotonic() - t0 > MAX_SECONDS:
            info.update(complete=False, reason="time > %g s" % MAX_SECONDS)
            break
    found = np.unique(np.concatenate(hits)) if hits else np.zeros(0, np.int64)
    return found, info


def self_intersecting_faces(vertices, faces):
    """Face indices involved; raises RuntimeError when the budget was hit (callers wanting partial
    results use self_intersections_bounded)."""
    found, info = self_intersections_bounded(vertices, faces)
    if not info["complete"]:
        raise RuntimeError("self-intersection check stopped: %s" % info["reason"])
    return found
