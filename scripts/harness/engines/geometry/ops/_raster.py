"""Pure-numpy triangle rasteriser (CPU only): fragment generator, z-buffer renderer, PNG helpers."""
import numpy as np
from PIL import Image

_EPS = np.array([1.37e-6, 2.11e-6])  # sample offset so pixel centres never sit exactly on shared edges


def fragments(tri_xy, width, height, max_frag=2_000_000):
    """Yield (tri_idx, px, py, bary) for every pixel centre inside each triangle.

    tri_xy: (F,3,2) pixel-space coordinates (x right, y down). Triangles are grouped by bounding
    box size so the work is vectorised. Degenerate (zero-area) triangles yield nothing."""
    tri_xy = np.asarray(tri_xy, np.float64)
    lo = np.floor(tri_xy.min(axis=1) - 0.5).astype(np.int64)
    hi = np.ceil(tri_xy.max(axis=1) - 0.5).astype(np.int64)
    lo = np.maximum(lo, 0)
    hi = np.minimum(hi, [width - 1, height - 1])
    size = hi - lo + 1
    ok = (size[:, 0] > 0) & (size[:, 1] > 0)
    a, b, c = tri_xy[:, 0], tri_xy[:, 1], tri_xy[:, 2]
    area = (b[:, 0] - a[:, 0]) * (c[:, 1] - a[:, 1]) - (c[:, 0] - a[:, 0]) * (b[:, 1] - a[:, 1])
    ok &= np.abs(area) > 1e-12
    idx = np.nonzero(ok)[0]
    if not len(idx):
        return
    bucket = np.ceil(np.log2(np.maximum(size[idx].max(axis=1), 1))).astype(int)
    for bk in np.unique(bucket):
        sel = idx[bucket == bk]
        n = 1 << int(bk)
        per = max(1, max_frag // (n * n))
        gx, gy = np.meshgrid(np.arange(n), np.arange(n))
        gx, gy = gx.ravel(), gy.ravel()
        for s in range(0, len(sel), per):
            t = sel[s:s + per]
            px = lo[t, 0][:, None] + gx[None, :]
            py = lo[t, 1][:, None] + gy[None, :]
            inb = (px <= hi[t, 0][:, None]) & (py <= hi[t, 1][:, None])
            sx = px + 0.5 + _EPS[0]
            sy = py + 0.5 + _EPS[1]
            A, B, C, ar = a[t], b[t], c[t], area[t][:, None]
            w1 = ((sx - A[:, 0:1]) * (C[:, 1:2] - A[:, 1:2]) - (C[:, 0:1] - A[:, 0:1]) * (sy - A[:, 1:2])) / ar
            w2 = ((B[:, 0:1] - A[:, 0:1]) * (sy - A[:, 1:2]) - (sx - A[:, 0:1]) * (B[:, 1:2] - A[:, 1:2])) / ar
            w0 = 1 - w1 - w2
            m = inb & (w0 >= 0) & (w1 >= 0) & (w2 >= 0)
            ti, ci = np.nonzero(m)
            yield t[ti], px[ti, ci], py[ti, ci], np.stack([w0[ti, ci], w1[ti, ci], w2[ti, ci]], axis=1)


def coverage_counts(tri_xy, width, height):
    """Number of triangles covering each pixel centre -> (height,width) int32."""
    cnt = np.zeros(height * width, np.int32)
    for _, px, py, _b in fragments(tri_xy, width, height):
        np.add.at(cnt, py * width + px, 1)
    return cnt.reshape(height, width)


VIEWS = {  # name -> (right axis, up axis, toward-camera axis)  (world is Z-up)
    "front": ([1, 0, 0], [0, 0, 1], [0, -1, 0]),
    "back": ([-1, 0, 0], [0, 0, 1], [0, 1, 0]),
    "left": ([0, -1, 0], [0, 0, 1], [-1, 0, 0]),
    "right": ([0, 1, 0], [0, 0, 1], [1, 0, 0]),
    "top": ([1, 0, 0], [0, 1, 0], [0, 0, 1]),
}


def view_basis(name):
    if name == "iso":
        fwd = np.array([-1.0, 1.0, -0.8])  # camera looks along +x,-y,-z... from (+x,-y,+z)
        to_cam = np.array([1.0, -1.0, 0.9])
        to_cam /= np.linalg.norm(to_cam)
        right = np.cross([0, 0, 1], to_cam)
        right /= np.linalg.norm(right)
        up = np.cross(to_cam, right)
        return right, up, to_cam
    r, u, t = VIEWS[name]
    return np.array(r, float), np.array(u, float), np.array(t, float)


def render_view(vertices, faces, view, size=768, face_scalar=None, cmap=None, bg=(244, 244, 246), lines=True,
                extent=None):
    """Flat-shaded orthographic render. ``face_scalar`` (F,) in [0,1] colours faces through ``cmap``
    (callable -> (N,3) uint8) instead of the clay material. ``extent`` = (centre(3), half_size) shared
    across views. Returns (H,W,3) uint8."""
    v = np.asarray(vertices, float)
    f = np.asarray(faces)
    right, up, to_cam = view_basis(view)
    centre, half = extent if extent else ((v.min(0) + v.max(0)) / 2, np.linalg.norm(v.max(0) - v.min(0)) / 2 or 1.0)
    q = v - centre
    sx = q @ right
    sy = q @ up
    depth = q @ to_cam  # larger = nearer the camera
    scale = (size * 0.46) / half
    px = size / 2 + sx * scale
    py = size / 2 - sy * scale
    tri = np.stack([px[f], py[f]], axis=2)
    d = depth[f]
    p0, p1, p2 = v[f[:, 0]], v[f[:, 1]], v[f[:, 2]]
    nrm = np.cross(p1 - p0, p2 - p0)
    ln = np.linalg.norm(nrm, axis=1)
    nrm = nrm / np.where(ln > 0, ln, 1)[:, None]
    # two-sided shading: flip normals that face away so inverted meshes still read
    facing = nrm @ to_cam
    nrm_v = np.where((facing < 0)[:, None], -nrm, nrm)
    key = np.array(to_cam * 0.55 + up * 0.6 - right * 0.45)
    key /= np.linalg.norm(key)
    fill = np.array(to_cam * 0.4 - up * 0.2 + right * 0.8)
    fill /= np.linalg.norm(fill)
    lum = 0.22 + 0.62 * np.clip(nrm_v @ key, 0, 1) + 0.25 * np.clip(nrm_v @ fill, 0, 1)
    lum = np.clip(lum, 0, 1)
    if face_scalar is not None:
        base = cmap(np.clip(face_scalar, 0, 1)).astype(float)
    else:
        base = np.tile(np.array([205.0, 208.0, 214.0]), (len(f), 1))
    col = np.clip(base * (0.45 + 0.7 * lum)[:, None], 0, 255)
    zbuf = np.full(size * size, -np.inf)
    idbuf = np.full(size * size, -1, np.int64)
    frags = []
    for ti, x, y, bary in fragments(tri, size, size):
        z = (bary * d[ti]).sum(axis=1)
        pix = y * size + x
        np.maximum.at(zbuf, pix, z)
        frags.append((ti, pix, z))
    for ti, pix, z in frags:
        win = z >= zbuf[pix] - 1e-12
        idbuf[pix[win]] = ti[win]
    img = np.empty((size * size, 3), np.float64)
    img[:] = bg
    hit = idbuf >= 0
    img[hit] = col[idbuf[hit]]
    img = img.reshape(size, size, 3)
    if lines:
        ids = idbuf.reshape(size, size)
        z2 = zbuf.reshape(size, size)
        nz = nrm_v[np.maximum(ids, 0)]
        edge = np.zeros((size, size), bool)
        for dy, dx in ((0, 1), (1, 0)):
            a_ = ids[: size - dy, : size - dx]
            b_ = ids[dy:, dx:]
            both = (a_ >= 0) & (b_ >= 0) & (a_ != b_)
            dots = (nz[: size - dy, : size - dx] * nz[dy:, dx:]).sum(-1)
            crease = both & (dots < np.cos(np.radians(38)))
            sil = (a_ >= 0) != (b_ >= 0)
            zjump = both & (np.abs(z2[: size - dy, : size - dx] - z2[dy:, dx:]) > half * 0.02)
            e = crease | sil | zjump
            edge[: size - dy, : size - dx] |= e
        img[edge] = img[edge] * 0.45
    return np.clip(img, 0, 255).astype(np.uint8)


def contact_sheet(images, cols=3, pad=4, bg=(244, 244, 246)):
    h, w = images[0].shape[:2]
    rows = (len(images) + cols - 1) // cols
    sheet = np.empty((rows * h + (rows + 1) * pad, cols * w + (cols + 1) * pad, 3), np.uint8)
    sheet[:] = bg
    for i, im in enumerate(images):
        r, c = divmod(i, cols)
        y, x = pad + r * (h + pad), pad + c * (w + pad)
        sheet[y:y + h, x:x + w] = im
    return sheet


def save_png(arr, path):
    Image.fromarray(arr).save(path)


def thickness_cmap(x):
    """0 -> red (thin), 0.5 -> yellow, 1 -> green/blue (thick)."""
    x = np.asarray(x, float)
    r = np.where(x < 0.5, 255, np.clip(255 * (1 - (x - 0.5) * 2), 0, 255))
    g = np.where(x < 0.5, 255 * (x * 2), 255)
    b = np.where(x < 0.75, 0, 255 * (x - 0.75) * 4)
    return np.stack([r, g, b], axis=-1).astype(np.uint8)
