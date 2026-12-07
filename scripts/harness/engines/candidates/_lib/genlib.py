"""Shared adapter runtime for the 3D generator engines (hunyuan3d21, sf3d, spar3d, candidates/*).

Runs inside the engine's own venv. Gives each adapter the same contract handling (§2.3):
dispatch by op, params defaults + light validation from ops/<op>.schema.json, timing (load/run),
peak VRAM (torch allocator + NVML device sampling at 250 ms), peak RAM, error mapping
(CUDA OOM -> cuda_oom, missing weights -> model_missing, bad params/images -> bad_input,
anything else -> engine_error), and response.json via hx.
"""
import json
import os
import sys
import threading
import time
import traceback

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, "..", "..", "_common"))
import hx  # noqa: E402


def _block_pymeshlab():
    """Stand-in for ``pymeshlab`` in every generator engine. hy3dshape's package __init__ imports its PyMeshLab
    postprocessors, and on homepc Windows App Control blocks PyMeshLab's unsigned plugin DLLs *with a popup on
    Devon's screen* each time they load. PyMeshLab is not installed in these venvs; this stub lets upstream modules
    import (their type annotations name pymeshlab.MeshSet) and fails loudly if anything actually calls it."""
    import types

    class _Blocked:
        def __init__(self, *a, **k):
            raise RuntimeError("PyMeshLab is disabled in the harness generator engines (App Control blocks its plugin "
                               "DLLs on homepc); use genlib.clean_mesh (trimesh + fast-simplification)")

    m = types.ModuleType("pymeshlab")
    m.MeshSet = m.Mesh = _Blocked
    m.__harness_stub__ = True
    sys.modules["pymeshlab"] = m


_block_pymeshlab()

for _s in (sys.stdout, sys.stderr):  # Windows consoles default to cp1252
    try:
        _s.reconfigure(encoding="utf-8", errors="replace")
    except Exception:
        pass


class OpError(Exception):
    def __init__(self, code, msg, detail=None):
        super().__init__(msg)
        self.code, self.msg, self.detail = code, msg, detail


def harness_root():
    return os.environ.get("HARNESS_ROOT") or (r"C:\harness" if os.name == "nt" else "/tmp/harness")


def models_dir():
    return os.path.join(harness_root(), "models")


def install_dir():
    """<install_dir> of the running engine: the venv's parent (venv lives at <install_dir>\\venv)."""
    return os.path.dirname(os.path.abspath(sys.prefix))


def model_path(rel, req=None, model_id=None):
    """Absolute path of a weights file: request["models"][model_id] when the daemon resolved it,
    else <HARNESS_ROOT>\\models\\<rel>. Raises model_missing when absent."""
    p = None
    if req is not None and model_id and (req.get("models") or {}).get(model_id):
        p = req["models"][model_id]
    if not p:
        p = os.path.join(models_dir(), *rel.split("/"))
    if not os.path.exists(p):
        raise OpError("model_missing", "weights not installed: %s (harnessctl install engine %s)" %
                      (p, (req or {}).get("engine", "?")))
    return p


# ---------------------------------------------------------------- params
def load_params(schema_path, params):
    """Fill defaults and check types/enums/ranges from a (flat) JSON Schema object."""
    params = dict(params or {})
    if not os.path.isfile(schema_path):
        return params
    with open(schema_path, "r", encoding="utf-8") as f:
        sch = json.load(f)
    props = sch.get("properties", {})
    if sch.get("additionalProperties") is False:
        extra = sorted(set(params) - set(props))
        if extra:
            raise OpError("bad_input", "unknown params %s (known: %s)" % (extra, ", ".join(sorted(props))))
    for k, spec in props.items():
        if k not in params or params[k] is None:
            if "default" in spec:
                params[k] = spec["default"]
            continue
        v = params[k]
        t = spec.get("type")
        types = t if isinstance(t, list) else [t] if t else []
        ok = not types or any(_is_type(v, tt) for tt in types)
        if not ok:
            raise OpError("bad_input", "param %s=%r is not %s" % (k, v, t))
        if "enum" in spec and v not in spec["enum"]:
            raise OpError("bad_input", "param %s=%r not in %s" % (k, v, spec["enum"]))
        if isinstance(v, (int, float)) and not isinstance(v, bool):
            if "minimum" in spec and v < spec["minimum"]:
                raise OpError("bad_input", "param %s=%r < %s" % (k, v, spec["minimum"]))
            if "maximum" in spec and v > spec["maximum"]:
                raise OpError("bad_input", "param %s=%r > %s" % (k, v, spec["maximum"]))
    return params


def _is_type(v, t):
    return {"integer": isinstance(v, int) and not isinstance(v, bool),
            "number": isinstance(v, (int, float)) and not isinstance(v, bool),
            "boolean": isinstance(v, bool), "string": isinstance(v, str), "null": v is None,
            "array": isinstance(v, list), "object": isinstance(v, dict)}.get(t, True)


# ---------------------------------------------------------------- VRAM / RAM sampling
class VramMonitor:
    """NVML device memory sampler (250 ms). On WDDM per-process numbers are unavailable, so this is
    the device figure; baseline = the first sample before any model load."""

    def __init__(self, interval=0.25):
        self.interval = interval
        self.peak_mb = None
        self.baseline_mb = None
        self._stop = threading.Event()
        self._h = None
        try:
            import pynvml
            pynvml.nvmlInit()
            idx = int((os.environ.get("CUDA_VISIBLE_DEVICES") or "0").split(",")[0] or 0)
            self._nv = pynvml
            self._h = pynvml.nvmlDeviceGetHandleByIndex(idx)
            self.baseline_mb = self._used()
            self.peak_mb = self.baseline_mb
        except Exception:
            self._h = None
        self._t = threading.Thread(target=self._loop, daemon=True)
        if self._h is not None:
            self._t.start()

    def _used(self):
        return int(self._nv.nvmlDeviceGetMemoryInfo(self._h).used / 1048576)

    def _loop(self):
        while not self._stop.wait(self.interval):
            try:
                u = self._used()
                if self.peak_mb is None or u > self.peak_mb:
                    self.peak_mb = u
            except Exception:
                pass

    def stop(self):
        self._stop.set()
        if self._h is not None:
            try:
                self.peak_mb = max(self.peak_mb or 0, self._used())
            except Exception:
                pass


def ram_peak_mb():
    try:
        import psutil
        mi = psutil.Process().memory_info()
        peak = getattr(mi, "peak_wset", None) or getattr(mi, "rss", 0)
        if os.name != "nt":
            import resource
            peak = max(peak, resource.getrusage(resource.RUSAGE_SELF).ru_maxrss * 1024)
        return int(peak / 1048576)
    except Exception:
        return None


# ---------------------------------------------------------------- context
class Ctx:
    def __init__(self, req, engine_dir):
        self.req = req
        self.engine_dir = engine_dir
        self.out_dir = req["dirs"]["out"]
        self.previews_dir = req["dirs"].get("previews") or self.out_dir
        os.makedirs(self.out_dir, exist_ok=True)
        self.seconds = {}
        self.metrics = {}
        self.warnings = []
        self.model_files = []
        self._t = None
        self.vram = None

    def phase(self, name):
        """Start timing phase ``name`` (load/run/...); closes the previous one."""
        now = time.time()
        if self._t is not None:
            pname, t0 = self._t
            self.seconds[pname] = round(self.seconds.get(pname, 0.0) + now - t0, 3)
        self._t = (name, now) if name else None

    def progress(self, frac, msg=""):
        hx.progress(frac, msg)

    def mark(self, tag):
        """Record this process's commit (private bytes) at a stage: harnessd's memory cap is on job commit, and on
        Windows (WDDM) GPU allocations are charged to it as well. Also written to stderr, so a step killed by the
        cap still shows how far it got."""
        try:
            import psutil
            mi = psutil.Process().memory_info()
            mb = int(getattr(mi, "private", 0) or mi.rss) >> 20
        except Exception:
            return
        cuda = None
        try:
            import torch
            if torch.cuda.is_initialized():
                cuda = int(torch.cuda.memory_reserved() >> 20)
        except Exception:
            pass
        self.metrics.setdefault("commit_mb", {})[tag] = mb
        sys.stderr.write("@@mem %s commit=%d MB cuda_reserved=%s MB\n" % (tag, mb, cuda))
        sys.stderr.flush()

    def warn(self, msg):
        self.warnings.append(str(msg))

    def out(self, name):
        return os.path.join(self.out_dir, name)

    def seed(self, params):
        s = params.get("seed")
        if s is None:
            s = self.req.get("seed")
        return int(s if s is not None else 0) & 0x7FFFFFFF


def torch_metrics():
    try:
        import torch
        if torch.cuda.is_available():
            return {"torch_peak_alloc_mb": int(torch.cuda.max_memory_allocated() / 1048576),
                    "torch_peak_reserved_mb": int(torch.cuda.max_memory_reserved() / 1048576)}
    except Exception:
        pass
    return {}


def device_of(req):
    dev = req.get("device") or "cuda:0"
    return dev


def run(engine_dir, ops, version_pkgs=("torch",), extra_versions=None):
    """Main entry for an adapter: read request, dispatch, always write response.json."""
    t0 = time.time()
    try:
        req = hx.read_request()
    except SystemExit:
        raise
    except Exception as e:
        sys.stderr.write("adapter: bad request: %s\n" % e)
        sys.exit(2)
    op = req.get("op")
    ctx = Ctx(req, engine_dir)
    if op not in ops:
        hx.fail("bad_input", "unknown op %r (ops: %s)" % (op, ", ".join(sorted(ops))))
    if req.get("device", "cpu") != "cpu":
        ctx.vram = VramMonitor()
    try:
        schema = os.path.join(engine_dir, "ops", "%s.schema.json" % op)
        params = load_params(schema, req.get("params"))
        res = ops[op](req, params, ctx) or {}
        ctx.phase(None)
        metrics = dict(ctx.metrics)
        metrics.update(torch_metrics())
        if ctx.vram is not None:
            ctx.vram.stop()
            metrics["device_peak_mb"] = ctx.vram.peak_mb
            metrics["device_baseline_mb"] = ctx.vram.baseline_mb
        metrics["ram_peak_mb"] = ram_peak_mb()
        ctx.seconds["total"] = round(time.time() - t0, 3)
        metrics["seconds"] = ctx.seconds
        vers = hx.versions(list(version_pkgs))
        vers.update(extra_versions or {})
        outs = res.get("outputs", [])
        missing = [o["path"] for o in outs if not os.path.isfile(o["path"])]
        if missing:
            hx.fail("outputs_missing", "declared outputs not written: %s" % ", ".join(missing))
        hx.write_response(outputs=outs, metrics=metrics, versions=vers, model_files=ctx.model_files,
                          warnings=ctx.warnings)
    except OpError as e:
        _fail(ctx, e.code, e.msg, e.detail)
    except SystemExit:
        raise
    except BaseException as e:  # noqa: BLE001 - every failure must reach response.json
        tb = traceback.format_exc()
        sys.stderr.write(tb)
        name = type(e).__name__
        if name == "OutOfMemoryError" or "CUDA out of memory" in str(e):
            det = torch_metrics()
            if ctx.vram is not None:
                ctx.vram.stop()
                det.update(device_peak_mb=ctx.vram.peak_mb, device_baseline_mb=ctx.vram.baseline_mb)
            _fail(ctx, "cuda_oom", "CUDA out of memory in %s: %s" % (op, str(e).splitlines()[0][:300]),
                  dict(det, hint="retry with the op's low_vram params"))
        elif isinstance(e, MemoryError):
            _fail(ctx, "engine_error", "host memory exhausted (memory cap?): %s" % e, tb[-3000:])
        else:
            _fail(ctx, "engine_error", "%s: %s" % (name, str(e)[:500]), tb[-3000:])


def _fail(ctx, code, msg, detail=None):
    if ctx.vram is not None:
        ctx.vram.stop()
    hx.fail(code, msg, detail)


# ---------------------------------------------------------------- images / meshes
def load_image(path):
    from PIL import Image
    if not path or not os.path.isfile(path):
        raise OpError("bad_input", "input image missing: %s" % path)
    try:
        im = Image.open(path)
        im.load()
    except Exception as e:
        raise OpError("bad_input", "cannot read image %s: %s" % (path, e))
    return im


def has_useful_alpha(im):
    """True when the image already has a real cut-out (some transparent pixels)."""
    if im.mode not in ("RGBA", "LA") and not (im.mode == "P" and "transparency" in im.info):
        return False
    a = im.convert("RGBA").getchannel("A")
    lo, hi = a.getextrema()
    return lo < 250 and hi > 5


REMBG_FILES = {"birefnet-general": "birefnet-general.onnx", "u2net": "u2net.onnx"}  # the names rembg looks for (it md5-checks them, no download)


def remove_background(im, model="birefnet-general"):
    """rembg with a pre-installed ONNX model (U2NET_HOME = <models>\\rembg; no download at run time)."""
    home = os.path.join(models_dir(), "rembg")
    f = REMBG_FILES.get(model)
    if f is None:
        raise OpError("bad_input", "unknown rembg model %r (%s)" % (model, ", ".join(REMBG_FILES)))
    if not os.path.isfile(os.path.join(home, f)):
        raise OpError("model_missing", "background-removal model missing: %s" % os.path.join(home, f))
    os.environ["U2NET_HOME"] = home
    import gc
    from rembg import remove
    sess = _rembg_session(model)
    out = remove(im.convert("RGB"), session=sess, bgcolor=None)
    del sess
    gc.collect()   # BiRefNet holds several GB of host RAM; free it before a model load
    return out


def _rembg_session(model):
    """rembg session with onnxruntime's CPU arena and memory-pattern planning off: BiRefNet at 1024 px
    otherwise grows the arena past 9 GB (over harnessd's 8 GB CPU-class cap); without them it allocates
    only what each node needs."""
    import onnxruntime as ort
    from rembg import new_session
    try:
        from rembg.sessions import sessions
        cls = sessions[model]
        so = ort.SessionOptions()
        so.enable_cpu_mem_arena = False
        so.enable_mem_pattern = False
        threads = os.environ.get("OMP_NUM_THREADS")
        if threads and threads.isdigit():
            so.intra_op_num_threads = int(threads)
        return cls(model, so)
    except (ImportError, KeyError, TypeError):
        return new_session(model, providers=["CPUExecutionProvider"])


def recentre_rgba(im, border_ratio=0.15, size=1024):
    """Crop to the alpha bbox and pad to a square with a border (what the image processors expect)."""
    from PIL import Image
    im = im.convert("RGBA")
    bbox = im.getchannel("A").point(lambda v: 255 if v > 16 else 0).getbbox()
    if not bbox:
        raise OpError("bad_input", "image is fully transparent after background removal")
    obj = im.crop(bbox)
    w, h = obj.size
    side = int(max(w, h) / (1 - 2 * border_ratio))
    canvas = Image.new("RGBA", (side, side), (0, 0, 0, 0))
    canvas.paste(obj, ((side - w) // 2, (side - h) // 2))
    return canvas.resize((size, size), Image.LANCZOS)


def mesh_meta(path):
    """tris / verts / watertight / bbox for an output mesh (trimesh; cheap)."""
    try:
        import trimesh
        m = trimesh.load(path, force="mesh", process=False)
        return {"tris": int(len(m.faces)), "verts": int(len(m.vertices)),
                "watertight": bool(m.is_watertight), "bbox": [round(float(x), 4) for x in m.extents]}
    except Exception as e:
        return {"meta_error": str(e)[:200]}


def clean_mesh(mesh, remove_floaters=True, max_faces=None, floater_ratio=0.005):
    """Post-process a generated mesh without PyMeshLab (homepc's App Control blocks its plugin DLLs and pops a
    warning at Devon each time they load): merge vertices, drop degenerate/duplicate faces, drop components
    smaller than ``floater_ratio`` of all faces (upstream FloaterRemover's 0.005), quadric-reduce to
    ``max_faces`` with fast-simplification. Returns (mesh, info) with the backend named in info."""
    import numpy as np
    import trimesh
    info = {"postprocess_backend": "trimesh" + ("+fast_simplification" if max_faces else ""), "in_tris": int(len(mesh.faces))}
    mesh = trimesh.Trimesh(vertices=np.asarray(mesh.vertices), faces=np.asarray(mesh.faces), process=False)
    mesh.merge_vertices()
    mesh.update_faces(mesh.nondegenerate_faces())
    mesh.update_faces(mesh.unique_faces())
    mesh.remove_unreferenced_vertices()
    info["after_cleanup_tris"] = int(len(mesh.faces))
    if remove_floaters and len(mesh.faces):
        labels = trimesh.graph.connected_component_labels(mesh.face_adjacency, node_count=len(mesh.faces))
        counts = np.bincount(labels)
        keep = counts >= max(1, floater_ratio * len(mesh.faces))
        info["components"] = int(len(counts))
        info["floaters_removed"] = int((~keep).sum())
        if (~keep).any():
            mesh.update_faces(keep[labels])
            mesh.remove_unreferenced_vertices()
    if max_faces and len(mesh.faces) > max_faces:
        import fast_simplification
        v, f = fast_simplification.simplify(np.asarray(mesh.vertices, dtype=np.float32), np.asarray(mesh.faces),
                                            target_count=int(max_faces))
        mesh = trimesh.Trimesh(vertices=v, faces=f, process=False)
    mesh.fix_normals()
    info["out_tris"] = int(len(mesh.faces))
    return mesh, info


def free_cuda():
    try:
        import gc
        import torch
        gc.collect()
        if torch.cuda.is_available():
            torch.cuda.empty_cache()
    except Exception:
        pass


def health_report(ctx, checks):
    """checks: list of (name, fn) -> raises on failure. Returns ok outputs; fails model_missing/engine_error."""
    results, failed = {}, []
    for name, fn in checks:
        try:
            results[name] = fn() or "ok"
        except OpError as e:
            results[name] = "FAIL %s: %s" % (e.code, e.msg)
            failed.append((e.code, name, e.msg))
        except Exception as e:  # noqa: BLE001
            results[name] = "FAIL %s: %s" % (type(e).__name__, e)
            failed.append(("engine_error", name, "%s: %s" % (type(e).__name__, e)))
    p = ctx.out("health.json")
    with open(p, "w", encoding="utf-8") as f:
        json.dump(results, f, indent=2, default=str)
    if failed:
        code = "model_missing" if all(c == "model_missing" for c, _, _ in failed) else "engine_error"
        raise OpError(code, "; ".join("%s: %s" % (n, m) for _, n, m in failed), results)
    return {"outputs": [{"name": "health", "path": p, "kind": "json"}]}


def script_op(req, ctx):
    """Run a script step in this engine's interpreter (§4.2): hx.inputs/args/out_dir/seed are set."""
    import runpy
    spath = req.get("script")
    if not spath or not os.path.isfile(spath):
        raise OpError("bad_input", "script step without a script file")
    ctx.phase("run")
    hx.read_request(hx.request_path)  # (re)fill hx.inputs/args/out_dir/seed
    sys.argv = [spath] + ["%s=%s" % kv for kv in (req.get("args") or {}).items()]
    try:
        runpy.run_path(spath, run_name="__main__")
    except SystemExit as e:
        if e.code not in (None, 0):
            raise OpError("script_error", "script exited %s" % e.code)
    except Exception as e:  # noqa: BLE001
        raise OpError("script_error", "%s: %s" % (type(e).__name__, e), traceback.format_exc()[-3000:])
    outs = []
    for rel in req.get("declared_outputs") or []:
        p = os.path.join(ctx.out_dir, *rel.replace("\\", "/").split("/"))
        if not os.path.isfile(p):
            raise OpError("outputs_missing", "script did not write declared output %s" % rel)
        kind = "mesh/glb" if p.lower().endswith(".glb") else "image/png" if p.lower().endswith(".png") else "file"
        outs.append({"name": os.path.splitext(os.path.basename(rel))[0], "path": p, "kind": kind})
    return {"outputs": outs}
