"""shape: image -> untextured mesh (GLB) with the Hunyuan3D 2.1 DiT + ShapeVAE (FlashVDM decoder)."""
import os
import sys

import genlib
from ops import prep


def run(req, params, ctx, src):
    sys.path.insert(0, os.path.join(src, "hy3dshape"))
    rgba, removed = prep.prepared_image(req, params, ctx)
    in_png = ctx.out("input_rgba.png")
    rgba.save(in_png)

    ctx.phase("load")
    ctx.progress(0.08, "loading Hunyuan3D-2.1 DiT")
    import torch
    from hy3dshape.pipelines import Hunyuan3DDiTFlowMatchingPipeline
    from hy3dshape.postprocessors import FloaterRemover, DegenerateFaceRemover, FaceReducer
    ckpt = genlib.model_path("hunyuan3d21/hunyuan3d-dit-v2-1/model.fp16.ckpt", req, "hunyuan3d21.dit")
    cfg = os.path.join(os.path.dirname(ckpt), "config.yaml")
    ctx.model_files.append(ckpt)
    offload = params["offload"]
    dev = "cpu" if offload != "none" else "cuda"
    pipe = Hunyuan3DDiTFlowMatchingPipeline.from_single_file(ckpt, cfg, device=dev, dtype=torch.float16)
    if offload == "model":
        pipe.enable_model_cpu_offload()
    if params["decoder"] == "flashvdm":
        pipe.vae.enable_flashvdm_decoder(enabled=True, adaptive_kv_selection=True, topk_mode="mean", mc_algo="mc")
    torch.cuda.synchronize()

    ctx.phase("run")
    seed = ctx.seed(params)
    steps = params["steps"]

    def cb(i, t, latents):
        ctx.progress(0.1 + 0.7 * (i + 1) / steps, "denoising %d/%d" % (i + 1, steps))

    gen = torch.Generator(device="cuda" if offload == "none" else "cpu").manual_seed(seed)
    with torch.inference_mode():
        meshes = pipe(image=rgba, num_inference_steps=steps, guidance_scale=params["guidance"],
                      octree_resolution=params["octree_resolution"], num_chunks=params["num_chunks"],
                      generator=gen, output_type="trimesh", enable_pbar=False, callback=cb, callback_steps=1)
    mesh = meshes[0]
    if mesh is None:
        raise genlib.OpError("engine_error", "surface extraction produced no mesh (empty volume); try another seed or image")
    ctx.progress(0.85, "cleaning mesh")
    raw_tris = int(len(mesh.faces))
    if params["remove_floaters"]:
        mesh = FloaterRemover()(mesh)
        mesh = DegenerateFaceRemover()(mesh)
    if params["max_faces"]:
        mesh = FaceReducer()(mesh, max_facenum=params["max_faces"])
    p = ctx.out("mesh.glb")
    mesh.export(p)
    meta = genlib.mesh_meta(p)
    meta.update(raw_tris=raw_tris, seed=seed)
    ctx.metrics["mesh"] = meta
    outs = [{"name": "mesh", "path": p, "kind": "mesh/glb", "meta": meta},
            {"name": "image", "path": in_png, "kind": "image/png", "meta": {"background_removed": removed}}]
    return {"outputs": outs}
