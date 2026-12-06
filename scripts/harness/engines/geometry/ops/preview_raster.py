"""op preview_raster: CPU fallback renderer (no GPU, no GL): numpy z-buffer, key+fill light, crease lines."""
import os
import shutil

import numpy as np

from . import _io, _raster

DEFAULT_VIEWS = ["front", "back", "left", "right", "top", "iso"]


def run(ctx):
    path = ctx.need("mesh")
    loaded = _io.load_mesh(path, ctx.params.get("units"), merge=False)
    mesh = loaded.mesh
    size = int(ctx.param("size", 768))
    views = ctx.param("views", DEFAULT_VIEWS)
    for v in views:
        if v not in DEFAULT_VIEWS:
            raise _io.OpError("bad_input", "unknown view %r (choose from %s)" % (v, DEFAULT_VIEWS))
    verts = np.asarray(mesh.vertices, float)
    faces = np.asarray(mesh.faces)
    maxf = int(ctx.param("max_faces", 300_000))
    if len(faces) > maxf:  # keep time bounded: render a deterministic subset of faces and say so
        ctx.warnings.append("preview used %d of %d faces (max_faces)" % (maxf, len(faces)))
        faces = faces[np.random.default_rng(0).choice(len(faces), maxf, replace=False)]
    ext = ((verts.min(0) + verts.max(0)) / 2, np.linalg.norm(verts.max(0) - verts.min(0)) / 2 or 1.0)
    imgs, outs = [], []
    for i, v in enumerate(views):
        im = _raster.render_view(verts, faces, v, size, extent=ext, lines=bool(ctx.param("lines", True)))
        p = ctx.outpath("%s.png" % v)
        _raster.save_png(im, p)
        shutil.copy2(p, os.path.join(ctx.previews, "%s.png" % v))
        imgs.append(im)
        outs.append({"name": v, "path": os.path.abspath(p), "kind": "image/png"})
        ctx.progress((i + 1) / (len(views) + 1), v)
    sheet = _raster.contact_sheet(imgs, cols=3)
    cp = ctx.outpath("contact.png")
    _raster.save_png(sheet, cp)
    shutil.copy2(cp, os.path.join(ctx.previews, "contact.png"))
    outs.insert(0, {"name": "contact", "path": os.path.abspath(cp), "kind": "image/png",
                    "meta": {"renderer": "preview_raster (CPU fallback)", "views": views}})
    return outs, {"renderer": "geometry.preview_raster", "fallback": True, "views": len(views), "size": size}
