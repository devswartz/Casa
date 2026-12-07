"""op collision: convex hull and/or CoACD convex decomposition.

Params: mode "hull" | "coacd" | "both" (default "both"), threshold (CoACD concavity 0.01..1, default 0.05),
max_convex_hull (default 16, -1 = unlimited), seed (default 0), preprocess ("auto"|"on"|"off"),
resolution (CoACD preprocess voxel resolution, default 50), plus the runtime bounds:
proxy_tris (default 2000; CoACD runs on a quadric-decimated copy of the mesh, 0 = use the mesh as is),
sample_resolution (CoACD sampling resolution, default 1000; CoACD's own default is 2000),
mcts_iterations (default 100; CoACD's default is 150), max_ch_vertex (default 64), and
timeout_s (default 60; CoACD runs in a child process that is killed after this long and the step falls back to
the convex hull with a warning; 0 = no limit).  Measured on CT105 (8 threads, 13k-tri noisy mug): 31 s with CoACD's
defaults on the full mesh, 4 s with these defaults.
Outputs: hull (one convex mesh) and parts (GLB scene with one node per convex part, named part_000...)."""
import time

import numpy as np
import trimesh

from . import _backends as B
from . import _io


def _coacd_worker(conn, verts, faces, kw):
    try:
        import coacd
        coacd.set_log_level("error")
        parts = coacd.run_coacd(coacd.Mesh(verts, faces), **kw)
        conn.send(("ok", [(np.asarray(v), np.asarray(f)) for v, f in parts]))
    except BaseException as e:  # reported to the parent, which raises engine_error
        conn.send(("err", str(e)))
    finally:
        conn.close()


def _run_coacd(verts, faces, kw, timeout_s):
    """CoACD in a child process so a runaway decomposition can be killed. -> parts, or None on timeout."""
    import multiprocessing as mp
    if not timeout_s or timeout_s <= 0:
        status, val = _inline(verts, faces, kw)
    else:
        ctx = mp.get_context("spawn")
        rx, tx = ctx.Pipe(duplex=False)
        proc = ctx.Process(target=_coacd_worker, args=(tx, verts, faces, kw), daemon=True)
        proc.start()
        tx.close()
        try:
            if not rx.poll(timeout_s):
                proc.kill()
                proc.join(5)
                return None
            status, val = rx.recv()
        except EOFError:
            status, val = "err", "worker exited without a result (code %s)" % proc.exitcode
        finally:
            proc.join(5)
            if proc.is_alive():
                proc.kill()
    if status != "ok":
        raise _io.OpError("engine_error", "CoACD failed: %s" % val)
    return val


def _inline(verts, faces, kw):
    import coacd
    coacd.set_log_level("error")
    try:
        return "ok", coacd.run_coacd(coacd.Mesh(verts, faces), **kw)
    except Exception as e:
        return "err", str(e)


def _proxy(mesh, target):
    """Quadric-decimated copy used as CoACD input (collision does not need render detail).
    -> (mesh, backend, fallback reason or None). PyMeshLab where its quadric filter loads, else
    fast_simplification (Windows App Control; see _backends.py), else the full mesh."""
    if not target or len(mesh.faces) <= target * 1.1:
        return mesh, "none", None
    pml, why = B.pml_for(["meshing_decimation_quadric_edge_collapse"])
    if pml is not None:
        try:
            ms = pml.MeshSet()
            ms.add_mesh(pml.Mesh(np.asarray(mesh.vertices, float), np.asarray(mesh.faces, np.int32)))
            ms.meshing_decimation_quadric_edge_collapse(targetfacenum=int(target), preservenormal=True)
            m = ms.current_mesh()
            out = trimesh.Trimesh(m.vertex_matrix(), m.face_matrix(), process=False)
            if len(out.faces):
                return out, "pymeshlab", None
            why = "pymeshlab quadric returned no faces"
        except Exception as e:
            why = "pymeshlab quadric failed: %s" % e
    ok, fs_why = B.module_status("fast_simplification")
    if ok:
        from .decimate import _fast
        out, _ = _fast(mesh, target)
        if len(out.faces):
            return out, "fast_simplification", why
    return mesh, "none (full mesh)", "%s; fast_simplification: %s" % (why, fs_why or "returned no faces")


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
        src, proxy_backend, why = _proxy(mesh, int(p.get("proxy_tris", 2000)))
        metrics["backend"] = {"proxy": proxy_backend}
        if why:
            B.fallback_warning(ctx, "collision", "%s for the CoACD proxy" % proxy_backend, why)
        verts = np.asarray(src.vertices, float)
        faces = np.asarray(src.faces, np.int32)
        kw = dict(threshold=float(p.get("threshold", 0.05)), max_convex_hull=int(p.get("max_convex_hull", 16)),
                  preprocess_mode=p.get("preprocess", "auto"),
                  preprocess_resolution=int(p.get("resolution", 50)),
                  resolution=int(p.get("sample_resolution", 1000)),
                  mcts_iterations=int(p.get("mcts_iterations", 100)),
                  max_ch_vertex=int(p.get("max_ch_vertex", 64)), seed=int(p.get("seed", 0)))
        if kw["preprocess_mode"] not in ("auto", "on", "off"):
            raise _io.OpError("bad_input", "preprocess must be auto|on|off")
        ctx.progress(0.3, "coacd on %d tris" % len(faces))
        timeout_s = float(p.get("timeout_s", 60))
        t0 = time.time()
        parts = _run_coacd(verts, faces, kw, timeout_s)
        secs = round(time.time() - t0, 2)
        timed_out = False
        if parts is None:
            ctx.warnings.append("CoACD exceeded timeout_s=%g: fell back to the convex hull only "
                                "(raise threshold, lower max_convex_hull/proxy_tris, or raise timeout_s)" % timeout_s)
            h = mesh.convex_hull  # parts = the hull as one part, so downstream wiring still gets a parts scene
            parts = [(np.asarray(h.vertices), np.asarray(h.faces))]
            timed_out = True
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
                     "meta": {"parts": len(parts), "units": loaded.units, **({"timed_out": True} if timed_out else {})}})
        metrics["coacd"] = {"parts": len(parts), "tris": int(sum(len(f) for _, f in parts)),
                            "parts_volume": float(vol), "threshold": kw["threshold"],
                            "proxy_tris": int(len(faces)), "proxy_backend": proxy_backend, "seconds": secs, "timed_out": timed_out}
    return outs, metrics
