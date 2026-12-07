"""Shared adapter + install logic for Stability's SF3D and SPAR3D (same layout: <src>/<pkg>/system.py,
texture_baker + uv_unwrapper extensions, gated HF weights config.yaml + model.safetensors).

Windows: the two extensions come from YanWenKun/Comfy3D-WinPortable release r7-wheels (cp312, built against
torch 2.5.1+cu124), pinned by URL + sha256 in each engine's uv.lock, so no MSVC is needed unless those wheels
fail to import; install.py then says exactly that.
"""
import os
import sys

import genlib

SPECS = {
    "sf3d": {"pkg": "sf3d", "cls": "SF3D", "repo_id": "stabilityai/stable-fast-3d",
             "licence_url": "https://huggingface.co/stabilityai/stable-fast-3d"},
    "spar3d": {"pkg": "spar3d", "cls": "SPAR3D", "repo_id": "stabilityai/stable-point-aware-3d",
               "licence_url": "https://huggingface.co/stabilityai/stable-point-aware-3d"},
}


def _env(engine):
    os.environ.setdefault("ALPHA_CLIP_PATH", os.path.join(genlib.models_dir(), engine, "alphaclip"))


def src_dir(engine):
    d = os.path.join(genlib.install_dir(), "src")
    if not os.path.isdir(os.path.join(d, SPECS[engine]["pkg"])):
        raise genlib.OpError("engine_error", "%s source missing at %s (reinstall)" % (engine, d))
    return d


def _spar3d_uv_unwrapper(src):
    """SPAR3D ships its own uv_unwrapper/unwrap.py (different island padding) over the same _C; the prebuilt
    wheel carries SF3D's. Load SPAR3D's Python file on top of the wheel's compiled module."""
    import importlib.util
    import uv_unwrapper
    p = os.path.join(src, "uv_unwrapper", "uv_unwrapper", "unwrap.py")
    if os.path.isfile(p):
        spec = importlib.util.spec_from_file_location("uv_unwrapper.unwrap", p)
        mod = importlib.util.module_from_spec(spec)
        sys.modules["uv_unwrapper.unwrap"] = mod
        spec.loader.exec_module(mod)
        uv_unwrapper.Unwrapper = mod.Unwrapper


def load_model(engine, req, ctx, low_vram=False):
    import importlib
    import torch
    _env(engine)
    src = src_dir(engine)
    sys.path.insert(0, src)
    if engine == "spar3d":
        _spar3d_uv_unwrapper(src)
    wdir = os.path.dirname(genlib.model_path("%s/model.safetensors" % engine, req, "%s.model" % engine))
    ctx.model_files.append(os.path.join(wdir, "model.safetensors"))
    cls = getattr(importlib.import_module(SPECS[engine]["pkg"] + ".system"), SPECS[engine]["cls"])
    kw = {"low_vram_mode": low_vram} if engine == "spar3d" else {}
    model = cls.from_pretrained(wdir, config_name="config.yaml", weight_name="model.safetensors", **kw)
    model.to("cuda")
    model.eval()
    torch.cuda.synchronize()
    return model


def image_to_asset(engine, req, params, ctx):
    import numpy as np
    import torch
    im = genlib.load_image(req["inputs"].get("image"))
    removed = False
    if genlib.has_useful_alpha(im):
        rgba = im.convert("RGBA")
    elif params["remove_background"]:
        ctx.progress(0.03, "removing background")
        rgba = genlib.remove_background(im, params["rembg_model"])
        removed = True
    else:
        rgba = im.convert("RGBA")
    ctx.phase("load")
    ctx.progress(0.1, "loading %s" % engine)
    model = load_model(engine, req, ctx, low_vram=params.get("low_vram", False))
    from importlib import import_module
    resize_foreground = import_module(SPECS[engine]["pkg"] + ".utils").resize_foreground
    image = resize_foreground(rgba, params["foreground_ratio"])
    in_png = ctx.out("input_rgba.png")
    image.save(in_png)
    ctx.phase("run")
    seed = ctx.seed(params)
    torch.manual_seed(seed)
    kw = {}
    pts_in = req["inputs"].get("points")
    if engine == "spar3d":
        kw["return_points"] = True
        if pts_in:
            import trimesh
            pc = trimesh.load(pts_in)
            xyz = np.asarray(pc.vertices, dtype=np.float32)
            cols = getattr(pc, "colors", None)
            rgb = (np.asarray(cols)[:, :3].astype(np.float32) / 255.0) if cols is not None and len(cols) else np.full_like(xyz, 0.5)
            kw["pointcloud"] = [np.concatenate([xyz, rgb], axis=1)]
    elif pts_in:
        raise genlib.OpError("bad_input", "sf3d takes no point cloud")
    ctx.progress(0.3, "generating")
    with torch.no_grad(), torch.autocast(device_type="cuda", dtype=torch.bfloat16):
        mesh, glob = model.run_image(image, bake_resolution=params["texture_resolution"], remesh=params["remesh"],
                                     vertex_count=params["vertex_count"], **kw)
    p = ctx.out("mesh.glb")
    mesh.export(p, include_normals=True)
    meta = genlib.mesh_meta(p)
    meta.update(seed=seed, texture_px=params["texture_resolution"])
    ctx.metrics["mesh"] = meta
    outs = [{"name": "mesh", "path": p, "kind": "mesh/glb", "meta": meta},
            {"name": "image", "path": in_png, "kind": "image/png", "meta": {"background_removed": removed}}]
    if engine == "spar3d" and glob.get("point_clouds"):
        pp = ctx.out("points.ply")
        glob["point_clouds"][0].export(pp)
        outs.append({"name": "points", "path": pp, "kind": "mesh/ply"})
    return {"outputs": outs}


def health(engine, req, params, ctx):
    ctx.phase("run")

    def cuda():
        import torch
        if not torch.cuda.is_available():
            raise genlib.OpError("engine_error", "no CUDA device")
        return "%s cuda %s" % (torch.__version__, torch.version.cuda)

    def ext():
        import texture_baker  # noqa: F401
        import uv_unwrapper  # noqa: F401
        return "texture_baker + uv_unwrapper import"

    def baker_cuda():
        """The YanWenKun r7 texture_baker wheel carries sm_52/61/89 code only (no sm_86, no PTX): on the A2000 its
        CUDA path may fail or silently draw nothing. Rasterise one UV triangle on CPU and CUDA and compare."""
        import torch
        from texture_baker import TextureBaker
        uv = torch.tensor([[0.1, 0.1], [0.9, 0.1], [0.5, 0.9]], dtype=torch.float32)
        f = torch.tensor([[0, 1, 2]], dtype=torch.int32)
        tb = TextureBaker()
        cpu = int(tb.get_mask(tb.rasterize(uv, f, 64)).sum())
        try:
            gpu = int(tb.get_mask(tb.rasterize(uv.cuda(), f.cuda(), 64)).sum())
            torch.cuda.synchronize()
        except Exception as e:  # noqa: BLE001
            raise genlib.OpError("engine_error", "texture_baker CUDA kernel fails on this GPU (%s); the wheel lacks "
                                 "sm_86 code" % str(e)[:200])
        if gpu == 0 or abs(gpu - cpu) > max(4, cpu // 20):
            raise genlib.OpError("engine_error", "texture_baker CUDA kernel drew %d px vs %d on CPU (wheel lacks sm_86 "
                                 "code); needs an sm_86 build" % (gpu, cpu))
        return "texture_baker cuda %d px, cpu %d px" % (gpu, cpu)

    return genlib.health_report(ctx, [
        ("torch_cuda", cuda), ("extensions", ext), ("texture_baker_cuda", baker_cuda), ("source", lambda: src_dir(engine)),
        ("%s.model" % engine, lambda: genlib.model_path("%s/model.safetensors" % engine, req))])


# ------------------------------------------------------------------ install
def install(engine, commit, inst):
    """Fail visibly, listing every missing Devon step, before touching anything big."""
    import geninstall
    spec = SPECS[engine]
    missing = inst.require_hf_access(spec["repo_id"], spec["licence_url"])
    if missing:
        raise geninstall.InstallError(
            "model_missing",
            "%s is gated on Hugging Face and cannot be installed yet. Devon's steps: %s. Nothing was installed."
            % (engine, "; ".join(missing)),
            {"needs": missing, "licence_url": spec["licence_url"],
             "token_path": os.path.join(inst.root, "secrets", "hf_token")})
    token = inst.hf_token()
    inst.progress(0.03, "cloning %s @ %s" % (spec["pkg"], commit[:10]))
    src = inst.clone("https://github.com/Stability-AI/%s" % ("stable-fast-3d" if engine == "sf3d" else "stable-point-aware-3d"),
                     commit)
    inst.progress(0.08, "uv sync (torch 2.5.1+cu124, py3.12, prebuilt texture_baker/uv_unwrapper)")
    py = inst.uv_sync("3.12")
    smoke_ext = "import torch, texture_baker, uv_unwrapper; print('ext ok', torch.__version__)"
    try:
        inst.smoke(py, smoke_ext)
    except geninstall.InstallError as e:
        msvc = inst.msvc_available()
        raise geninstall.InstallError(
            "engine_error",
            "the prebuilt texture_baker/uv_unwrapper wheels do not import (%s). Building them from source needs "
            "a C++ compiler: %s" % (str(e.detail or e.msg)[-300:],
                                    "MSVC is present; rebuild from %s\\texture_baker and \\uv_unwrapper" % src if msvc else
                                    "MSVC is NOT installed (Devon's elevated step: VS 2022 Build Tools, workload VCTools)"))
    inst.progress(0.25, "downloading gated weights")
    inst.fetch_weights(None, token=token, frac=(0.25, 0.85))
    # one online construction on CPU caches what the model pulls at build time (CLIP / DINOv2 / AlphaCLIP)
    inst.progress(0.88, "warming caches (online model construction on CPU)")
    alpha = os.path.join(inst.models_dir, engine, "alphaclip")
    os.makedirs(alpha, exist_ok=True)
    warm = ("import os, sys; os.environ['ALPHA_CLIP_PATH']=r'%s'; sys.path.insert(0, r'%s');\n"
            "%s"
            "from %s.system import %s as M; m = M.from_pretrained(r'%s', config_name='config.yaml', weight_name='model.safetensors'); print('warm ok')"
            % (alpha, src, ("import importlib.util, uv_unwrapper\n" if engine == "spar3d" else ""), spec["pkg"], spec["cls"],
               os.path.join(inst.models_dir, engine)))
    env_save = dict(inst.env)
    inst.env["HF_TOKEN"] = token or ""
    try:
        import subprocess
        p = subprocess.run([py, "-I", "-c", warm], env=dict(inst.env, CUDA_VISIBLE_DEVICES=""), capture_output=True,
                           text=True, encoding="utf-8", errors="replace", timeout=1800)
        inst._log((p.stdout or "")[-3000:] + (p.stderr or "")[-3000:])
        if p.returncode != 0:
            raise geninstall.InstallError("engine_error", "model construction failed", (p.stderr or "")[-3000:])
    finally:
        inst.env = env_save
    inst.finish("1.0.0", {"commit": commit})
