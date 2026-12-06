"""health: cheap checks (no model load): torch + CUDA, the prebuilt CUDA/C++ extensions, a one-triangle
rasterisation on the GPU, upstream source, and every weights file the ops need."""
import os

import genlib

WEIGHTS = [("hunyuan3d21.dit", "hunyuan3d21/hunyuan3d-dit-v2-1/model.fp16.safetensors"),
           ("hunyuan3d21.paint", "hunyuan3d21/hunyuan3d-paintpbr-v2-1/unet/diffusion_pytorch_model.bin"),
           ("hunyuan3d21.dinov2_giant", "hunyuan3d21/dinov2-giant/model.safetensors"),
           ("hunyuan3d21.realesrgan_x4plus", "hunyuan3d21/ckpt/RealESRGAN_x4plus.pth"),
           ("rembg.birefnet_general", "rembg/birefnet-general.onnx")]


def run(req, params, ctx, src):
    ctx.phase("run")

    def torch_cuda():
        import torch
        if not torch.cuda.is_available():
            raise genlib.OpError("engine_error", "torch %s sees no CUDA device" % torch.__version__)
        return "%s cuda %s on %s" % (torch.__version__, torch.version.cuda, torch.cuda.get_device_name(0))

    def rasterizer():
        import torch
        import custom_rasterizer_kernel
        pos = torch.tensor([[-0.5, -0.5, 0.0, 1.0], [0.5, -0.5, 0.0, 1.0], [0.0, 0.5, 0.0, 1.0]], dtype=torch.float32)
        tri = torch.tensor([[0, 1, 2], [0, 2, 1]], dtype=torch.int32)   # both windings
        hits = {}
        for dev in ("cpu", "cuda"):
            f, _ = custom_rasterizer_kernel.rasterize_image(pos.to(dev), tri.to(dev), torch.zeros(0, device=dev), 64, 64, 1e-6, 0)
            hits[dev] = int((f > 0).sum())
        if hits["cuda"] == 0:
            raise genlib.OpError("engine_error", "custom_rasterizer CUDA kernel drew nothing (cpu path drew %d px)" % hits["cpu"])
        return "custom_rasterizer ok (cuda %d px, cpu %d px)" % (hits["cuda"], hits["cpu"])

    def inpaint():
        import mesh_inpaint_processor
        return "mesh_inpaint_processor ok (%s)" % ", ".join(n for n in dir(mesh_inpaint_processor) if not n.startswith("_"))

    def source():
        if not os.path.isdir(os.path.join(src, "hy3dpaint", "hunyuanpaintpbr")):
            raise genlib.OpError("engine_error", "upstream source incomplete at %s" % src)
        return src

    checks = [("torch_cuda", torch_cuda), ("rasterizer", rasterizer), ("inpaint", inpaint), ("source", source)]
    for mid, rel in WEIGHTS:
        checks.append((mid, (lambda m=mid, r=rel: genlib.model_path(r, req, None))))
    return genlib.health_report(ctx, checks)
