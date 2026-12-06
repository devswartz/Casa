"""shape: image -> untextured mesh (GLB) with the Hunyuan3D 2.1 DiT + ShapeVAE (FlashVDM decoder)."""
import os
import sys

import genlib
from ops import prep


def run(req, params, ctx, src, weights=None):
    """weights: None = Hunyuan3D 2.1 DiT; or {"ckpt", "cfg", "model_id", "vae_ckpt"?, "vae_cfg"?, "label"} for
    another 2.x-family DiT run on this code (candidates/hunyuan3d2mini). Configs written for hy3dgen are
    retargeted to the hy3dshape package, which carries the same classes."""
    sys.path.insert(0, os.path.join(src, "hy3dshape"))
    rgba, removed = prep.prepared_image(req, params, ctx)
    in_png = ctx.out("input_rgba.png")
    rgba.save(in_png)

    ctx.phase("load")
    ctx.progress(0.08, "loading %s DiT" % ((weights or {}).get("label") or "Hunyuan3D-2.1"))
    import torch
    from hy3dshape.pipelines import Hunyuan3DDiTFlowMatchingPipeline
    from hy3dshape.postprocessors import FloaterRemover, DegenerateFaceRemover, FaceReducer
    if weights is None:
        ckpt = genlib.model_path("hunyuan3d21/hunyuan3d-dit-v2-1/model.fp16.ckpt", req, "hunyuan3d21.dit")
        cfg = os.path.join(os.path.dirname(ckpt), "config.yaml")
    else:
        ckpt = genlib.model_path(weights["ckpt"], req, weights.get("model_id"))
        cfg = _retarget(os.path.join(os.path.dirname(ckpt), "config.yaml"), ctx.out("dit_config.yaml"))
    ctx.model_files.append(ckpt)
    offload = params["offload"]
    dev = "cpu" if offload != "none" else "cuda"
    # Upstream builds the 3.3B DiT in fp32 next to the loaded fp16 checkpoint (~23 GB host RAM, over harnessd's
    # 20 GB GPU-class cap). Building it in fp16 (what the pipeline casts it to anyway) peaks at ~14 GB.
    prev = torch.get_default_dtype()
    torch.set_default_dtype(torch.float16)
    try:
        pipe = Hunyuan3DDiTFlowMatchingPipeline.from_single_file(ckpt, cfg, device=dev, dtype=torch.float16,
                                                                 use_safetensors=ckpt.endswith(".safetensors"))
    finally:
        torch.set_default_dtype(prev)
    genlib.free_cuda()
    if weights and weights.get("vae_ckpt"):
        from hy3dshape.models.autoencoders import ShapeVAE
        vck = genlib.model_path(weights["vae_ckpt"], req)
        ctx.model_files.append(vck)
        pipe.vae = _load_decoder_vae(ShapeVAE, vck, dev, torch.float16)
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


def _retarget(src_cfg, dst_cfg):
    with open(src_cfg, "r", encoding="utf-8") as f:
        text = f.read()
    with open(dst_cfg, "w", encoding="utf-8") as f:
        f.write(text.replace("hy3dgen.shapegen.", "hy3dshape."))
    return dst_cfg


def _load_decoder_vae(cls, ckpt, device, dtype):
    """2.0-family turbo VAE checkpoints carry only the decoder; 2.1's ShapeVAE also builds an encoder (unused for
    image -> shape), so load non-strict and refuse anything missing beyond the encoder."""
    import torch
    import yaml
    with open(os.path.join(os.path.dirname(ckpt), "config.yaml"), "r", encoding="utf-8") as f:
        cfg = yaml.safe_load(f)
    if ckpt.endswith(".safetensors"):
        import safetensors.torch
        sd = safetensors.torch.load_file(ckpt, device="cpu")
    else:
        sd = torch.load(ckpt, map_location="cpu", weights_only=True)
    model = cls(**cfg["params"])
    res = model.load_state_dict(sd, strict=False)
    bad = [k for k in res.missing_keys if not (k.startswith("encoder.") or k.startswith("pre_kl."))]
    if bad or res.unexpected_keys:
        raise genlib.OpError("engine_error", "VAE checkpoint %s does not fit ShapeVAE: missing %s, unexpected %s"
                             % (ckpt, bad[:5], list(res.unexpected_keys)[:5]))
    return model.to(device=device, dtype=dtype)
