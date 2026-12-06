"""op thickness_map: wall-thickness heatmap (PNG views), vertex-coloured PLY and a JSON summary."""
import json
import os
import shutil

import numpy as np
import trimesh

from . import _analysis as A
from . import _io, _raster


def _views(mesh, face_mm, vmax_mm, size, names):
    scal = np.where(np.isnan(face_mm), 1.0, face_mm / vmax_mm)
    v = np.asarray(mesh.vertices)
    ext = ((v.min(0) + v.max(0)) / 2, np.linalg.norm(v.max(0) - v.min(0)) / 2 or 1.0)
    imgs = [_raster.render_view(v, mesh.faces, n, size, face_scalar=scal, cmap=_raster.thickness_cmap, extent=ext)
            for n in names]
    return imgs


def render_heatmap(mesh, wt, scale, path, vmax_mm, size=384, names=("iso", "front", "top")):
    face_mm = A.face_scalar_from_samples(mesh, wt["points"], wt["thickness"]) * scale
    sheet = _raster.contact_sheet(_views(mesh, face_mm, vmax_mm, size, names), cols=len(names))
    _raster.save_png(sheet, path)
    return face_mm


def run(ctx):
    path = ctx.need("mesh")
    loaded = _io.load_mesh(path, ctx.params.get("units"))
    mesh, scale = loaded.mesh, loaded.scale_to_mm
    topo = A.topology(mesh)
    if not topo["watertight"]:
        raise _io.OpError("bad_input", "thickness_map needs a watertight mesh (run repair first): %d boundary, "
                          "%d non-manifold edges" % (topo["boundary_edges"], topo["non_manifold_edges"]))
    thr = float(ctx.param("threshold_mm", 1.0))
    wt = A.wall_thickness(mesh, int(ctx.param("samples", 20000)), int(ctx.param("voxel_res", 512)), scale_to_mm=scale,
                          seed=int(ctx.param("seed", 0)))
    vmax = float(ctx.param("vmax_mm", thr * 3))
    png = ctx.outpath("thickness.png")
    face_mm = render_heatmap(mesh, wt, scale, png, vmax)
    shutil.copy2(png, os.path.join(ctx.previews, "thickness.png"))
    # vertex colours: mean of incident faces' normalised thickness
    norm = np.where(np.isnan(face_mm), 1.0, np.clip(face_mm / vmax, 0, 1))
    vsum = np.zeros(len(mesh.vertices)); vcnt = np.zeros(len(mesh.vertices))
    for k in range(3):
        np.add.at(vsum, mesh.faces[:, k], norm); np.add.at(vcnt, mesh.faces[:, k], 1)
    col = _raster.thickness_cmap(vsum / np.maximum(vcnt, 1))
    cm = trimesh.Trimesh(mesh.vertices, mesh.faces, process=False, vertex_colors=np.c_[col, np.full(len(col), 255, np.uint8)])
    cpath = ctx.outpath("thickness_colored.ply")
    _io.save_mesh(cm, cpath, loaded.units)
    t = wt["thickness"] * scale
    ok = t[~np.isnan(t)]
    summary = {"method": wt["method"], "threshold_mm": thr, "vmax_mm": vmax, "samples": int(len(t)),
               "unmeasured": int(np.isnan(t).sum()),
               "min_mm": float(ok.min()) if len(ok) else None, "median_mm": float(np.median(ok)) if len(ok) else None,
               "below_threshold_pct": float((ok < thr).mean() * 100) if len(ok) else 0.0,
               "thin_regions": A.thin_regions(wt["points"], wt["thickness"], thr / scale, scale),
               "ray_min_mm": float(np.nanmin(wt["ray"]) * scale) if np.isfinite(wt["ray"]).any() else None,
               "voxel_min_mm": float(np.nanmin(wt["voxel"]) * scale) if np.isfinite(wt["voxel"]).any() else None}
    jp = ctx.outpath("thickness.json")
    with open(jp, "w", encoding="utf-8") as f:
        json.dump(summary, f, indent=2)
    outs = [{"name": "heatmap", "path": os.path.abspath(png), "kind": "image/png"},
            {"name": "mesh", "path": os.path.abspath(cpath), "kind": "mesh/ply", "meta": {"units": loaded.units}},
            {"name": "stats", "path": os.path.abspath(jp), "kind": "thickness/json"}]
    return outs, {k: summary[k] for k in ("min_mm", "median_mm", "below_threshold_pct", "unmeasured")}
