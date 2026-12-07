"""op normal_from_height: Sobel normal map from a height image.

Params: strength (default 2.0; z-component = 1/strength... larger = stronger relief), convention
"opengl" (+Y up, default) | "directx" (-Y), wrap (tileable, default false), blur (px sigma, default 0),
invert (bool), bits 8|16 (default 8)."""
import numpy as np
from PIL import Image
from scipy import ndimage

from . import _io


def load_height(path):
    im = Image.open(path)
    if im.mode in ("I;16", "I;16L", "I;16B", "I"):
        a = np.asarray(im, np.float64) / 65535.0
    else:
        if im.mode in ("RGBA", "LA", "P"):
            im = im.convert("RGBA").convert("RGB") if im.mode != "LA" else im.convert("L")
        a = np.asarray(im.convert("L"), np.float64) / 255.0
    return a


def run(ctx):
    p = ctx.params
    try:
        h = load_height(ctx.need("image"))
    except _io.OpError:
        raise
    except Exception as e:
        raise _io.OpError("bad_input", "cannot read image: %s" % e)
    if p.get("invert"):
        h = 1 - h
    mode = "wrap" if p.get("wrap") else "nearest"
    if p.get("blur"):
        h = ndimage.gaussian_filter(h, float(p["blur"]), mode=mode)
    dx = ndimage.sobel(h, axis=1, mode=mode) / 8.0
    dy = ndimage.sobel(h, axis=0, mode=mode) / 8.0  # image rows go down
    s = float(p.get("strength", 2.0))
    conv = p.get("convention", "opengl")
    if conv not in ("opengl", "directx"):
        raise _io.OpError("bad_input", "convention must be opengl|directx")
    nx, ny, nz = -dx * s * 8, dy * s * 8, np.ones_like(h)  # OpenGL: +Y = up in the image
    if conv == "directx":
        ny = -ny
    n = np.stack([nx, ny, nz], axis=-1)
    n /= np.linalg.norm(n, axis=-1, keepdims=True)
    enc = (n * 0.5 + 0.5)
    bits = int(p.get("bits", 8))
    path = ctx.outpath("normal.png")
    if bits == 16:
        # PIL cannot write 16-bit RGB: write via PNG of 3x16 using pypng-free route (uint16 'I;16' per channel unsupported)
        raise _io.OpError("bad_input", "bits=16 is not supported for RGB normal maps; use 8")
    Image.fromarray((enc * 255 + 0.5).astype(np.uint8)).save(path)
    return [{"name": "normal", "path": path, "kind": "image/png",
             "meta": {"convention": conv, "strength": s, "size": [h.shape[1], h.shape[0]]}}], \
        {"mean_nz": float(n[..., 2].mean()), "size": [int(h.shape[1]), int(h.shape[0])]}
