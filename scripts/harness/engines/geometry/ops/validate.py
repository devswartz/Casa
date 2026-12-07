"""op validate -> harness.validation/1 report (docs/image-3d-harness.md §6.1).

Validation never fails the step by itself: it is data. Bad input files fail ``bad_input``."""
import json
import os
import shutil
import time

import numpy as np

from . import _analysis as A
from . import _backends as B
from . import _io, _raster

SELFX_FILTERS = ["compute_selection_by_self_intersections_per_face"]

PROFILE_DIR = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "profiles")


def load_profile(name):
    p = os.path.join(PROFILE_DIR, name + ".json")
    if not os.path.isfile(p):
        avail = sorted(f[:-5] for f in os.listdir(PROFILE_DIR) if f.endswith(".json"))
        raise _io.OpError("bad_input", "unknown profile %r (available: %s)" % (name, ", ".join(avail)))
    with open(p, encoding="utf-8") as f:
        return json.load(f)


def self_intersections(mesh, max_tris):
    """-> {count, method, backend[, fallback_reason]}. PyMeshLab per-face where its select filter loads;
    else (Windows App Control) the trimesh/scipy test in _selfx, saying why; count null only if both fail."""
    if len(mesh.faces) > max_tris:
        return {"count": None, "backend": None, "method": "skipped: %d triangles > self_intersection_max_tris=%d"
                                                           % (len(mesh.faces), max_tris)}
    pml, why = B.pml_for(SELFX_FILTERS)
    if pml is not None:
        try:
            ms = pml.MeshSet()
            ms.add_mesh(pml.Mesh(np.asarray(mesh.vertices, float), np.asarray(mesh.faces, np.int32)))
            ms.compute_selection_by_self_intersections_per_face()
            return {"count": int(ms.current_mesh().selected_face_number()), "backend": "pymeshlab",
                    "method": "pymeshlab per-face (count = faces involved in an intersection)"}
        except Exception as e:
            why = "pymeshlab self-intersection filter failed: %s" % e
    try:
        from . import _selfx
        found, info = _selfx.self_intersections_bounded(mesh.vertices, mesh.faces)
        if not info["complete"]:
            return {"count": None, "backend": "trimesh+scipy", "fallback_reason": why,
                    "method": "stopped: %s (at least %d faces intersect; the check is bounded)" % (
                        info["reason"], len(found)), "limit": info["reason"]}
        return {"count": int(len(found)), "backend": "trimesh+scipy", "method": _selfx.METHOD, "fallback_reason": why}
    except Exception as e:
        return {"count": None, "backend": None, "method": "unavailable: pymeshlab (%s); fallback failed: %s" % (why, e),
                "fallback_reason": why}


def thickness_block(mesh, scale, threshold_mm, params, prev_dir, tpl):
    wt = A.wall_thickness(mesh, n_samples=int(params.get("wall_samples", 20000)),
                          voxel_res=int(params.get("voxel_res", 512)), scale_to_mm=scale,
                          seed=int(params.get("seed", 0)))
    t = wt["thickness"] * scale
    ok = ~np.isnan(t)
    blk = {"method": wt["method"], "threshold_mm": float(threshold_mm), "min_mm": None, "p01_mm": None,
           "p05_mm": None, "median_mm": None, "below_threshold_pct": 0.0, "thin_regions": []}
    unmeasured = 100.0 * (1 - ok.mean())
    if ok.any():
        tv = t[ok]
        r = lambda x: round(float(x), 4)
        blk.update(min_mm=r(tv.min()), p01_mm=r(np.percentile(tv, 1)), p05_mm=r(np.percentile(tv, 5)),
                   median_mm=r(np.median(tv)), below_threshold_pct=round(float((tv < threshold_mm).mean() * 100), 3),
                   thin_regions=A.thin_regions(wt["points"], wt["thickness"], threshold_mm / scale, scale))
    blk["unmeasured_pct"] = round(float(unmeasured), 2)
    if prev_dir and ok.any():
        try:
            from .thickness_map import render_heatmap
            render_heatmap(mesh, wt, scale, os.path.join(prev_dir, "thickness.png"), vmax_mm=max(threshold_mm * 3, 1e-9))
            blk["heatmap"] = "previews/thickness.png"
        except Exception as e:  # heatmap is decoration
            blk["heatmap_error"] = str(e)
    return blk, wt


def evaluate_checks(profile, th, rep, bbox_mm):
    """-> list of check dicts for the profile."""
    topo, cnt, geo = rep["topology"], rep["counts"], rep["geometry"]
    wall, uv = rep.get("wall_thickness"), rep.get("uv", {"present": False})
    out = []
    for c in profile["checks"]:
        cid, sev = c["id"], c.get("severity", "error")
        ok, detail = True, None
        if cid == "watertight":
            ok = topo["watertight"]; detail = None if ok else "%d boundary edges, %d non-manifold edges" % (topo["boundary_edges"], topo["non_manifold_edges"])
        elif cid == "manifold":
            ok = topo["manifold"]; detail = None if ok else "%d non-manifold edges, %d non-manifold vertices" % (topo["non_manifold_edges"], topo["non_manifold_vertices"])
        elif cid == "normals_consistent":
            ok = topo["normals_consistent"]; detail = None if ok else "%d faces wound the wrong way" % topo["flipped_faces"]
        elif cid == "outward_oriented":
            ok = topo["outward_oriented"]
        elif cid == "no_self_intersections":
            n = rep["self_intersections"]["count"]
            ok = n == 0
            detail = "not measured: " + rep["self_intersections"]["method"] if n is None else (None if ok else "%d intersecting faces" % n)
        elif cid == "no_degenerate_faces":
            ok = cnt["degenerate_faces"] == 0; detail = None if ok else "%d degenerate faces" % cnt["degenerate_faces"]
        elif cid == "no_nonmanifold_edges":
            ok = topo["non_manifold_edges"] == 0
        elif cid == "single_component":
            ok = cnt["components"] == 1; detail = None if ok else "%d components" % cnt["components"]
        elif cid == "component_count":
            ok = cnt["components"] <= th["max_components"]; detail = "%d components (max %d)" % (cnt["components"], th["max_components"])
        elif cid == "min_wall":
            mn = wall and wall["min_mm"]
            if mn is None:
                ok, detail = False, "not measurable (mesh not watertight or no inward hits)"
            else:
                ok = mn >= th["min_wall_mm"]; detail = "%.3f %s %.3f mm" % (mn, ">=" if ok else "<", th["min_wall_mm"])
        elif cid == "overhang":
            pct = rep["overhangs"]["pct"]; ok = pct <= th["max_overhang_pct"]
            detail = "%.1f%% of area overhangs beyond %g deg (limit %g%%)" % (pct, th["overhang_max_angle_deg"], th["max_overhang_pct"])
        elif cid == "cavities_drained":
            ok = not rep.get("_enclosed_cavities"); detail = None if ok else "%d enclosed cavity shell(s): add drain holes" % rep["_enclosed_cavities"]
        elif cid == "fits_bed":
            ms = th.get("max_size_mm")
            if ms:
                ok = all(a <= b + 1e-6 for a, b in zip(sorted(bbox_mm), sorted(ms)))
                detail = "bbox %s mm vs bed %s" % (bbox_mm, ms)
        elif cid == "min_size":
            ok = min(bbox_mm) >= th["min_feature_size_mm"]; detail = None if ok else "smallest dimension %.3f mm" % min(bbox_mm)
        elif cid == "tri_budget":
            ok = cnt["triangles"] <= th["max_triangles"]; detail = "%d tris (budget %d)" % (cnt["triangles"], th["max_triangles"])
        elif cid == "uv_present":
            ok = uv["present"]
        elif cid == "uv_overlap":
            ok = uv["present"] and uv["overlap_pct"] <= th["max_uv_overlap_pct"]
            detail = "overlap %.3f%%" % uv["overlap_pct"] if uv["present"] else "no UVs"
        elif cid == "uv_in_bounds":
            ok = uv["present"] and uv["out_of_bounds_pct"] <= th["max_uv_oob_pct"]
            detail = "out of 0..1: %.3f%%" % uv["out_of_bounds_pct"] if uv["present"] else "no UVs"
        elif cid == "texel_density":
            if uv["present"] and "median" in uv["texel_density_px_per_m"]:
                med = uv["texel_density_px_per_m"]["median"]
                lim = th["texel_density_px_per_m"]
                ok = lim["min"] <= med <= lim["max"]
                detail = "median %.0f px/m (target %g..%g)" % (med, lim["min"], lim["max"])
            else:
                ok, detail = False, "no UVs"
        else:
            ok, detail = False, "unknown check id in profile"
        d = {"id": cid, "pass": bool(ok), "severity": sev}
        if detail:
            d["detail"] = detail
        out.append(d)
    return out


def validate_mesh(ctx_params, loaded, rel_file, sha, prev_dir=None):
    t0 = time.time()
    params = ctx_params
    prof_name = params.get("profile") or "generic"
    profile = load_profile(prof_name)
    th = dict(profile["thresholds"])
    th.update(params.get("thresholds") or {})
    mesh = loaded.mesh
    scale = loaded.scale_to_mm
    topo = A.topology(mesh)
    ndeg, ndup, _ = A.degenerate_and_duplicate(mesh)
    vols = A.signed_volumes(mesh, topo["face_comp"], topo["components"])
    total_vol = float(vols.sum())
    topo["outward_oriented"] = bool(total_vol > 0) if topo["watertight"] else bool(total_vol > 0)
    enclosed = int((vols < -1e-12 * max(abs(total_vol), 1e-12)).sum()) if topo["watertight"] else 0
    rep = {"schema": "harness.validation/1", "file": rel_file, "sha256": sha,
           "units": {"declared": loaded.units, "assumed": bool(loaded.assumed), "scale_to_mm": scale},
           "counts": {"vertices": topo["vertices"], "triangles": topo["triangles"],
                      "components": A.welded_components(mesh),
                      "degenerate_faces": ndeg, "duplicate_faces": ndup}}
    rep["topology"] = {k: topo[k] for k in ("watertight", "manifold", "non_manifold_edges", "non_manifold_vertices",
                                            "boundary_edges", "holes", "euler", "genus", "normals_consistent",
                                            "outward_oriented", "flipped_faces")}
    rep["self_intersections"] = self_intersections(mesh, int(params.get("self_intersection_max_tris", 500_000)))
    bbox = (mesh.bounds[1] - mesh.bounds[0]) * scale
    try:
        import manifold3d
        mm = manifold3d.Manifold(manifold3d.Mesh(vert_properties=np.asarray(mesh.vertices, np.float32),
                                                 tri_verts=np.asarray(mesh.faces, np.uint32)))
        m3d = str(mm.status()).split(".")[-1]
    except Exception as e:
        m3d = "unavailable: %s" % e
    closed_ok = topo["watertight"] and topo["manifold"]
    rep["geometry"] = {"bbox_mm": [round(float(x), 6) for x in bbox],
                       "volume_mm3": round(total_vol * scale ** 3, 4) if topo["watertight"] else None,
                       "area_mm2": round(float(mesh.area) * scale ** 2, 4),
                       "centroid_mm": [round(float(x) * scale, 4) for x in
                                       (mesh.center_mass if closed_ok and total_vol > 0 else mesh.bounds.mean(axis=0))],
                       "manifold3d_status": m3d}
    wt = None
    if params.get("wall", True) and (topo["watertight"] and topo["triangles"] > 0):
        rep["wall_thickness"], wt = thickness_block(mesh, scale, float(th.get("min_wall_mm", 0.0)), {**params, **{
            "wall_samples": th.get("wall_samples", 20000)}}, prev_dir, None)
    else:
        rep["wall_thickness"] = {"method": "not measured (%s)" % ("disabled" if not params.get("wall", True) else "mesh not watertight"),
                                 "min_mm": None, "p01_mm": None, "p05_mm": None, "median_mm": None,
                                 "threshold_mm": float(th.get("min_wall_mm", 0.0))}
    if "overhang_max_angle_deg" in th:
        rep["overhangs"] = A.overhangs(mesh, th.get("build_axis", "+Z"), th["overhang_max_angle_deg"], scale)
    rep["uv"] = A.uv_metrics(mesh, scale, int(th.get("texture_px", params.get("texture_px", 2048))),
                             int(params.get("uv_res", 2048)))
    # "components" counts bodies on position-welded geometry; UV seams split vertices, so islands are reported apart
    rep["counts"]["uv_islands"] = rep["uv"]["islands"] if rep["uv"].get("present") else None
    mat = getattr(mesh.visual, "material", None)
    pbr = []
    px = []
    for attr, nm in (("baseColorTexture", "baseColor"), ("normalTexture", "normal"), ("emissiveTexture", "emissive"),
                     ("metallicRoughnessTexture", "orm"), ("occlusionTexture", "occlusion")):
        im = getattr(mat, attr, None)
        if im is not None:
            pbr.append(nm)
            px.append(int(im.size[0]))
    if getattr(mat, "image", None) is not None and not pbr:
        pbr.append("baseColor"); px.append(int(mat.image.size[0]))
    rep["materials"] = {"count": 1 if mat is not None else 0, "pbr": pbr, "texture_px": px}
    rep["_enclosed_cavities"] = enclosed
    checks = evaluate_checks(profile, th, rep, [float(x) for x in bbox]) if profile["checks"] else []
    rep.pop("_enclosed_cavities")
    if profile.get("requires_known_units"):
        checks.append({"id": "units_known", "pass": not loaded.assumed, "severity": "error",
                       **({} if not loaded.assumed else {"detail": "units guessed (%s): pass `units` explicitly" % loaded.units})})
    rep["checks"] = checks
    if profile.get("pass_fail", True):
        rep["pass"] = all(c["pass"] for c in checks if c.get("severity", "error") == "error")
    else:
        rep["pass"] = None
    rep["profile"] = prof_name
    rep["seconds"] = round(time.time() - t0, 3)
    return rep, wt


def run(ctx):
    path = ctx.need("mesh")
    loaded = _io.load_mesh(path, ctx.params.get("units"))
    ctx.progress(0.1, "loaded %d tris" % len(loaded.mesh.faces))
    rep, _ = validate_mesh(ctx.params, loaded, os.path.relpath(path, os.path.dirname(ctx.out)) if ctx.out else path,
                           _io.sha256_file(path), ctx.previews)
    rp = ctx.outpath("validation.json")
    with open(rp, "w", encoding="utf-8") as f:
        json.dump(rep, f, indent=2)
    outs = [{"name": "report", "path": os.path.abspath(rp), "kind": "validation/json",
             "meta": {"profile": rep["profile"], "pass": rep["pass"]}}]
    hm = os.path.join(ctx.previews or "", "thickness.png")
    if rep["wall_thickness"].get("heatmap") and os.path.isfile(hm):
        shutil.copy2(hm, ctx.outpath("thickness.png"))
        outs.append({"name": "thickness", "path": os.path.abspath(ctx.outpath("thickness.png")), "kind": "image/png"})
    wt = rep["wall_thickness"]
    si = rep["self_intersections"]
    if si.get("limit"):
        ctx.warnings.append("validate: self_intersections not counted: the fallback check hit its limit (%s)" % si["limit"])
    if si.get("fallback_reason"):
        B.fallback_warning(ctx, "validate", "self_intersections via %s" % (si.get("backend") or "nothing (count null)"),
                           si["fallback_reason"])
    metrics = {"backend": {"self_intersections": si.get("backend")}, "pass": rep["pass"], "profile": rep["profile"], "watertight": rep["topology"]["watertight"],
               "tris": rep["counts"]["triangles"], "min_wall_mm": wt["min_mm"], "seconds": rep["seconds"],
               "failed_checks": [c["id"] for c in rep["checks"] if not c["pass"]]}
    return outs, metrics
