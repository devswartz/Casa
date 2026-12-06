"""candidates/triposg adapter (§2.5 candidate). Ops: ``shape`` (image -> untextured GLB), ``health``, ``script``.

Upstream code: pinned clone at <install_dir>\\src (package ``triposg``). Weights: <models>\\triposg.
``diso`` (CUDA dual marching cubes, sdist only, needs MSVC + CUDA toolkit) is replaced by a scikit-image
marching-cubes shim with the same call shape, so the flash decoder runs without a compiler.
"""
import os
import sys
import types

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, "..", "_lib"))
import genlib  # noqa: E402

COMMIT = "fc5c40990181e2a756c4e0b1c2f4d6b5202faf8c"


def _install_diso_shim():
    import numpy as np
    import torch

    class DiffDMC(torch.nn.Module):
        """diso.DiffDMC stand-in: marching cubes (scikit-image, CPU) on the SDF grid. NaN = unknown = outside."""

        def __init__(self, dtype=torch.float32):
            super().__init__()

        def forward(self, sdf, deform=None, return_quads=False, normalize=False, isovalue=0.0):
            from skimage import measure
            g = sdf.detach().float().cpu().numpy()
            g = np.where(np.isnan(g), 1.0, g)
            v, f, _, _ = measure.marching_cubes(g, isovalue, method="lewiner")
            # caller reverses the winding ([:, ::-1]) after DMC; pre-reverse so the result is outward
            return torch.from_numpy(v.astype(np.float32)), torch.from_numpy(f[:, ::-1].astype(np.int64).copy())

    m = types.ModuleType("diso")
    m.DiffDMC = DiffDMC
    sys.modules["diso"] = m


def src_dir():
    d = os.path.join(genlib.install_dir(), "src")
    if not os.path.isdir(os.path.join(d, "triposg")):
        raise genlib.OpError("engine_error", "TripoSG source missing at %s (reinstall)" % d)
    return d


def op_shape(req, params, ctx):
    import numpy as np
    from PIL import Image
    rgba, removed = _prepared(req, params, ctx)
    white = Image.new("RGB", rgba.size, (255, 255, 255))
    white.paste(rgba, mask=rgba.getchannel("A"))
    in_png = ctx.out("input_rgba.png")
    rgba.save(in_png)

    ctx.phase("load")
    ctx.progress(0.08, "loading TripoSG")
    import torch
    _install_diso_shim()
    sys.path.insert(0, src_dir())
    from triposg.pipelines.pipeline_triposg import TripoSGPipeline
    wdir = os.path.dirname(genlib.model_path("triposg/model_index.json", req, "triposg.model"))
    ctx.model_files.append(wdir)
    pipe = TripoSGPipeline.from_pretrained(wdir)
    if params["offload"] == "model":
        pipe.to(dtype=torch.float16)
        pipe.enable_model_cpu_offload()
    else:
        pipe.to("cuda", torch.float16)
    torch.cuda.synchronize()

    ctx.phase("run")
    seed = ctx.seed(params)
    steps = params["steps"]

    def cb(p, i, t, kw):
        ctx.progress(0.1 + 0.7 * (i + 1) / steps, "denoising %d/%d" % (i + 1, steps))
        return kw

    with torch.no_grad():
        out = pipe(image=white, generator=torch.Generator(device="cuda").manual_seed(seed),
                   num_inference_steps=steps, guidance_scale=params["guidance"],
                   use_flash_decoder=params["decoder"] == "flash", flash_octree_depth=params["octree_depth"],
                   hierarchical_octree_depth=params["octree_depth"], callback_on_step_end=cb)
    v, f = out.samples[0]
    if v is None:
        raise genlib.OpError("engine_error", "surface extraction failed (empty field); try another seed or image")
    import trimesh
    mesh = trimesh.Trimesh(np.asarray(v, dtype=np.float32), np.ascontiguousarray(f), process=True)
    raw = int(len(mesh.faces))
    mesh.fix_normals()
    if params["max_faces"] and raw > params["max_faces"]:
        import pymeshlab
        ms = pymeshlab.MeshSet()
        ms.add_mesh(pymeshlab.Mesh(vertex_matrix=mesh.vertices, face_matrix=mesh.faces))
        ms.meshing_merge_close_vertices()
        ms.meshing_decimation_quadric_edge_collapse(targetfacenum=params["max_faces"])
        cm = ms.current_mesh()
        mesh = trimesh.Trimesh(cm.vertex_matrix(), cm.face_matrix())
    p = ctx.out("mesh.glb")
    mesh.export(p)
    meta = genlib.mesh_meta(p)
    meta.update(raw_tris=raw, seed=seed)
    ctx.metrics["mesh"] = meta
    return {"outputs": [{"name": "mesh", "path": p, "kind": "mesh/glb", "meta": meta},
                        {"name": "image", "path": in_png, "kind": "image/png", "meta": {"background_removed": removed}}]}


def _prepared(req, params, ctx):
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
    return genlib.recentre_rgba(rgba, border_ratio=params["border_ratio"], size=1024), removed


def op_health(req, params, ctx):
    ctx.phase("run")

    def cuda():
        import torch
        if not torch.cuda.is_available():
            raise genlib.OpError("engine_error", "no CUDA device")
        return "%s cuda %s" % (torch.__version__, torch.version.cuda)

    def imports():
        _install_diso_shim()
        sys.path.insert(0, src_dir())
        from triposg.pipelines.pipeline_triposg import TripoSGPipeline  # noqa: F401
        return "triposg imports ok"

    return genlib.health_report(ctx, [
        ("torch_cuda", cuda), ("imports", imports),
        ("triposg.model", lambda: genlib.model_path("triposg/transformer/diffusion_pytorch_model.safetensors", req)),
        ("rembg.birefnet_general", lambda: genlib.model_path("rembg/BiRefNet-general-epoch_244.onnx", req))])


if __name__ == "__main__":
    genlib.run(HERE, {"shape": op_shape, "health": op_health, "script": lambda r, p, c: genlib.script_op(r, c)},
               version_pkgs=("torch", "diffusers", "transformers", "rembg", "onnxruntime", "trimesh", "scikit-image"),
               extra_versions={"engine_commit": COMMIT})
