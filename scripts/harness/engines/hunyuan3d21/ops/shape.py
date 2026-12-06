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
    ctx.mark("start")
    rgba, removed = prep.prepared_image(req, params, ctx)
    ctx.mark("image ready")
    in_png = ctx.out("input_rgba.png")
    rgba.save(in_png)

    ctx.phase("load")
    ctx.progress(0.08, "loading %s DiT" % ((weights or {}).get("label") or "Hunyuan3D-2.1"))
    import torch
    torch.zeros(1, device="cuda")
    ctx.mark("cuda init")
    from hy3dshape.pipelines import Hunyuan3DDiTFlowMatchingPipeline
    from hy3dshape.postprocessors import FloaterRemover, DegenerateFaceRemover, FaceReducer
    if weights is None:
        ckpt = st_path(genlib.model_path("hunyuan3d21/hunyuan3d-dit-v2-1/model.fp16.ckpt", req, "hunyuan3d21.dit"))
        cfg = os.path.join(os.path.dirname(ckpt), "config.yaml")
    else:
        ckpt = genlib.model_path(weights["ckpt"], req, weights.get("model_id"))
        cfg = _retarget(os.path.join(os.path.dirname(ckpt), "config.yaml"), ctx.out("dit_config.yaml"))
    ctx.model_files.append(ckpt)
    offload = params["offload"]
    dev = "cpu" if offload != "none" else "cuda"
    # Upstream's from_single_file holds the whole checkpoint in RAM next to a CPU-built model, then copies it to the
    # GPU; on Windows (WDDM) GPU allocations also count as process commit, so that peaked over harnessd's 20 GB job
    # cap. load_pipeline() builds the modules in fp16 directly on the device and streams each tensor from a
    # safetensors file (install.py converts the .ckpt once), so commit stays near the model size.
    pipe = load_pipeline(Hunyuan3DDiTFlowMatchingPipeline, ckpt, cfg, dev, torch.float16, ctx)
    if weights and weights.get("vae_ckpt"):
        from hy3dshape.models.autoencoders import ShapeVAE
        vck = genlib.model_path(weights["vae_ckpt"], req)
        ctx.model_files.append(vck)
        pipe.vae = _load_decoder_vae(ShapeVAE, vck, dev, torch.float16)
    genlib.free_cuda()
    ctx.mark("pipeline loaded")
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
    ctx.mark("denoised + decoded")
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
    ctx.mark("exported")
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


def st_path(ckpt):
    """The safetensors copy install.py writes next to a .ckpt (streamable without a full RAM copy)."""
    st = ckpt[:-len(".ckpt")] + ".safetensors" if ckpt.endswith(".ckpt") else ckpt
    if not os.path.isfile(st):
        raise genlib.OpError("model_missing", "%s missing: reinstall the engine (harnessctl install engine hunyuan3d21) "
                             "to convert %s" % (st, os.path.basename(ckpt)))
    return st


def load_pipeline(pipe_cls, st, cfg_path, device, dtype, ctx=None):
    """Hunyuan3D pipeline from a single safetensors file whose keys are "<part>.<param>" (part = model, vae,
    conditioner), the layout upstream's from_single_file reads. Modules are built in ``dtype`` on ``device`` and
    every tensor is read and copied in place one at a time (StReader). Strictness as upstream: model and conditioner
    strict, vae non-strict (2.x VAEs may omit the encoder)."""
    import torch
    import yaml
    from hy3dshape.utils import instantiate_from_config
    with open(cfg_path, "r", encoding="utf-8") as f:
        cfg = yaml.safe_load(f)
    prev_dtype = torch.get_default_dtype()
    torch.set_default_dtype(dtype)
    try:
        with torch.device(device):
            parts = {"model": instantiate_from_config(cfg["model"]), "vae": instantiate_from_config(cfg["vae"]),
                     "conditioner": instantiate_from_config(cfg["conditioner"])}
    finally:
        torch.set_default_dtype(prev_dtype)
    if ctx is not None:
        ctx.mark("modules built")
    reader = StReader(st)
    keys = list(reader.index)
    for name, mod in parts.items():
        want = mod.state_dict()
        have = {k[len(name) + 1:]: k for k in keys if k.startswith(name + ".")}
        if name == "conditioner" and not have:
            continue
        missing = [k for k in want if k not in have]
        unexpected = [k for k in have if k not in want]
        if name != "vae" and (missing or unexpected):
            raise genlib.OpError("engine_error", "%s weights in %s do not fit the config: missing %s, unexpected %s"
                                 % (name, st, missing[:5], unexpected[:5]))
        with torch.no_grad():
            for k, t in want.items():
                if k in have:
                    t.copy_(reader.tensor(have[k]))
    if ctx is not None:
        ctx.mark("weights copied")
    return pipe_cls(vae=parts["vae"], model=parts["model"], scheduler=instantiate_from_config(cfg["scheduler"]),
                    conditioner=parts["conditioner"], image_processor=instantiate_from_config(cfg["image_processor"]),
                    device=device, dtype=dtype)


def convert_ckpt(ckpt, st=None):
    """One-time .ckpt -> safetensors with "<part>.<param>" keys (run by install.py in the engine venv)."""
    import torch
    from safetensors.torch import save_file
    st = st or ckpt[:-len(".ckpt")] + ".safetensors"
    sd = torch.load(ckpt, map_location="cpu", weights_only=True, mmap=True)
    flat = {"%s.%s" % (part, k): v.contiguous() for part, d in sd.items() for k, v in d.items()}
    save_file(flat, st + ".part", metadata={"format": "pt", "source": os.path.basename(ckpt)})
    os.replace(st + ".part", st)
    return st


class StReader:
    """Minimal safetensors reader: one tensor at a time through ordinary reads. safetensors' own loaders map the
    file copy-on-write, which Windows charges to commit in full (a 7 GB file -> 7 GB of the job's 20 GB cap)."""
    DTYPES = {"F16": "float16", "BF16": "bfloat16", "F32": "float32", "F64": "float64", "I64": "int64",
              "I32": "int32", "I16": "int16", "I8": "int8", "U8": "uint8", "BOOL": "bool"}

    def __init__(self, path):
        import json
        import struct
        self.path = path
        with open(path, "rb") as f:
            n = struct.unpack("<Q", f.read(8))[0]
            head = json.loads(f.read(n))
        head.pop("__metadata__", None)
        self.base = 8 + n
        self.index = head

    def tensor(self, key):
        import torch
        e = self.index[key]
        a, b = e["data_offsets"]
        buf = bytearray(b - a)
        with open(self.path, "rb") as f:
            f.seek(self.base + a)
            f.readinto(buf)
        dt = getattr(torch, self.DTYPES[e["dtype"]])
        if not buf:
            return torch.empty(e["shape"], dtype=dt)
        return torch.frombuffer(buf, dtype=dt).reshape(e["shape"])
