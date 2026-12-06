"""op collision: convex hull and/or CoACD convex decomposition.

Params: mode "hull" | "coacd" | "both" (default "both"), threshold (CoACD concavity 0.01..1, default 0.05),
max_convex_hull (default 16, -1 = unlimited), seed (default 0), preprocess ("auto"|"on"|"off"),
resolution (CoACD preprocess voxel resolution, default 50).  Outputs: hull (one convex mesh) and parts
(GLB scene with one node per convex part, named part_000...)."""
import numpy as np
import trimesh

from . import _io


def run(ctx):
    p = ctx.params
    loaded = _io.load_mesh(ctx.need("mesh"), p.get("units"))
    mesh = loaded.mesh
    mode = p.get("mode", "both")
    if mode not in ("hull", "coacd", "both"):
        raise _io.OpError("bad_input", "mode must be hull|coacd|both")
    outs, metrics = [], {}
    if mode in ("hull", "both"):
        h = mesh.convex_hull
        outs.append(_io.mesh_output(ctx, h, "hull", loaded.units, extra_meta={"convex": True}))
        metrics["hull"] = {"tris": int(len(h.faces)), "volume": float(h.volume),
                           "convexity": float(mesh.volume / h.volume) if mesh.is_watertight and h.volume > 0 else None}
    if mode in ("coacd", "both"):
        import coacd
        coacd.set_log_level("error")
        verts = np.asarray(mesh.vertices, float)
        cm = coacd.Mesh(verts, np.asarray(mesh.faces, np.int32))
        pre = {"auto": "auto", "on": "on", "off": "off"}[p.get("preprocess", "auto")]
        ctx.progress(0.3, "coacd")
        try:
            parts = coacd.run_coacd(cm, threshold=float(p.get("threshold", 0.05)),
                                    max_convex_hull=int(p.get("max_convex_hull", 16)),
                                    preprocess_mode=pre, preprocess_resolution=int(p.get("resolution", 50)),
                                    seed=int(p.get("seed", 0)))
        except Exception as e:
            raise _io.OpError("engine_error", "CoACD failed: %s" % e)
        scene = trimesh.Scene()
        vol = 0.0
        for i, (v, f) in enumerate(parts):
            pm = trimesh.Trimesh(np.asarray(v), np.asarray(f), process=False)
            vol += abs(pm.volume)
            scene.add_geometry(pm, node_name="part_%03d" % i, geom_name="part_%03d" % i)
        path = ctx.outpath("parts.glb")
        scene.export(path, file_type="glb")
        _io._glb_set_units(path, loaded.units)
        outs.append({"name": "parts", "path": path, "kind": "mesh/glb",
                     "meta": {"parts": len(parts), "units": loaded.units}})
        metrics["coacd"] = {"parts": len(parts), "tris": int(sum(len(f) for _, f in parts)),
                            "parts_volume": float(vol), "threshold": float(p.get("threshold", 0.05))}
    return outs, metrics
