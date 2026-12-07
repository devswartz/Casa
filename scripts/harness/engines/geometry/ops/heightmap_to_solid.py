"""op heightmap_to_solid: image -> watertight relief solid (mm).

The image is read as luminance 0..1 (16-bit PNG keeps its precision), optionally inverted/blurred/gamma'd
and resampled so the long side has at most `max_res` samples. Top surface z = base_mm + h * relief_mm over
a rectangle width_mm wide (X) and width_mm*(H-1)/(W-1) deep (Y); flat bottom at z=0; four side walls.
The bottom is a fan around the rectangle centre so it shares every perimeter vertex (watertight, no
T-junctions). Params: width_mm (default 100), relief_mm (default 5; alias max_height_mm), base_mm (default 2,
must be > 0), invert, blur (px sigma), gamma, max_res (default 512), min_h/max_h (levels to map to 0/1) or normalize (stretch min..max to 0..1; default off so
relief_mm means 'white = relief_mm above the base')."""
import numpy as np
import trimesh
from PIL import Image
from scipy import ndimage

from . import _io
from .normal_from_height import load_height


def build_solid(h, width_mm, relief_mm, base_mm):
    H, W = h.shape
    if H < 2 or W < 2:
        raise _io.OpError("bad_input", "image must be at least 2x2 pixels")
    d = width_mm / (W - 1)
    xs = np.arange(W) * d
    ys = (H - 1 - np.arange(H)) * d
    X, Y = np.meshgrid(xs, ys)
    Z = base_mm + h * relief_mm
    top = np.stack([X, Y, Z], axis=-1).reshape(-1, 3)
    idx = np.arange(H * W).reshape(H, W)
    A, B, C, D = idx[:-1, :-1], idx[:-1, 1:], idx[1:, 1:], idx[1:, :-1]
    top_f = np.concatenate([np.stack([D, C, B], -1).reshape(-1, 3), np.stack([D, B, A], -1).reshape(-1, 3)])
    ring = np.concatenate([idx[H - 1, 0:W - 1], idx[H - 1:0:-1, W - 1], idx[0, W - 1:0:-1], idx[0:H - 1, 0]])
    n = len(ring)
    bot = top[ring].copy()
    bot[:, 2] = 0.0
    base_off = len(top)
    centre = np.array([[xs[-1] / 2, ys[0] / 2, 0.0]])
    verts = np.concatenate([top, bot, centre])
    k = np.arange(n)
    k1 = (k + 1) % n
    a, b = ring[k], ring[k1]
    a_, b_ = base_off + k, base_off + k1
    walls = np.concatenate([np.stack([a, a_, b], -1), np.stack([a_, b_, b], -1)])
    ci = base_off + n
    bottom = np.stack([np.full(n, ci), base_off + k1, base_off + k], -1)
    faces = np.concatenate([top_f, walls, bottom])
    return trimesh.Trimesh(verts, faces, process=False)


def run(ctx):
    p = ctx.params
    try:
        h = load_height(ctx.need("image"))
    except _io.OpError:
        raise
    except Exception as e:
        raise _io.OpError("bad_input", "cannot read image: %s" % e)
    width = float(p.get("width_mm", 100.0))
    relief = float(p.get("relief_mm", p.get("max_height_mm", 5.0)))
    base = float(p.get("base_mm", 2.0))
    if width <= 0 or relief < 0 or base <= 0:
        raise _io.OpError("bad_input", "need width_mm > 0, relief_mm >= 0, base_mm > 0")
    if p.get("invert"):
        h = 1 - h
    if p.get("normalize") or "min_h" in p or "max_h" in p:  # default: image levels are absolute (0..1)
        lo, hi = float(p.get("min_h", h.min())), float(p.get("max_h", h.max()))
        if hi > lo:
            h = np.clip((h - lo) / (hi - lo), 0, 1)
    if p.get("gamma"):
        h = h ** float(p["gamma"])
    if p.get("blur"):
        h = ndimage.gaussian_filter(h, float(p["blur"]), mode="nearest")
    max_res = int(p.get("max_res", 512))
    if max(h.shape) > max_res:
        s = max_res / max(h.shape)
        size = (max(2, int(round(h.shape[1] * s))), max(2, int(round(h.shape[0] * s))))
        h = np.asarray(Image.fromarray(h.astype(np.float32), mode="F").resize(size, Image.BOX), np.float64)
        ctx.warnings.append("image resampled to %dx%d samples (max_res)" % size)
    m = build_solid(h, width, relief, base)
    if m.volume < 0:
        m.invert()
    wt = bool(m.is_watertight and m.is_winding_consistent)
    out = _io.mesh_output(ctx, m, ctx.param("name", "mesh"), "mm", extra_meta={"watertight": wt})
    return [out], {"bbox_mm": [round(float(x), 4) for x in np.ptp(m.bounds, axis=0)], "volume_mm3": float(m.volume),
                   "watertight": wt, "grid": [int(h.shape[1]), int(h.shape[0])], "tris": int(len(m.faces))}
