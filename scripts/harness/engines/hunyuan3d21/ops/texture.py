"""texture: mesh + reference image -> PBR-textured GLB (Hunyuan3D-2.1 paint), staged to fit 12 GB.

Upstream (hy3dpaint/textureGenPipeline.py) keeps DINOv2-giant, the multiview UNet and RealESRGAN on
the GPU together and rasterises at 2048 into a 4096 texture (~21 GB published). Here each stage loads,
runs and frees its model before the next one, so peak VRAM is the largest single stage:

  1 CPU   load mesh, simplify to ``max_faces`` (quadric), xatlas UV unwrap
  2 GPU   view selection + normal/position renders (custom_rasterizer)
  3 GPU   DINOv2-giant features of the reference image, then freed
  4 GPU   multiview PBR diffusion (albedo + metallic/roughness for ``views`` views), then freed;
          ``offload`` = none | model | sequential (diffusers CPU offload inside this stage)
  5 GPU   RealESRGAN x4 of every view (spandrel), then freed
  6 GPU   back-projection bake into the UV atlas, mesh-aware inpaint, GLB with a glTF PBR material

The output GLB keeps the input mesh's frame. bpy (upstream's OBJ->GLB step) is not used.
"""
import os
import sys
import types

import numpy as np

import genlib
from ops import prep


def _imports(src):
    sys.path.insert(0, os.path.join(src, "hy3dpaint"))
    if "bpy" not in sys.modules:  # upstream mesh_utils imports bpy at module level; only its OBJ->GLB path uses it
        sys.modules["bpy"] = types.ModuleType("bpy")
    import mesh_inpaint_processor  # prebuilt cp312 wheel installs it top-level; upstream imports it relatively
    sys.modules["DifferentiableRenderer.mesh_inpaint_processor"] = mesh_inpaint_processor
    from DifferentiableRenderer.MeshRender import MeshRender
    from utils.pipeline_utils import ViewProcessor
    return MeshRender, ViewProcessor


def _candidate_views():
    azims = [0, 90, 180, 270, 0, 180]
    elevs = [0, 0, 0, 0, 90, -90]
    weights = [1, 0.1, 0.5, 0.1, 0.05, 0.05]
    for azim in range(0, 360, 30):
        azims += [azim, azim]
        elevs += [20, -20]
        weights += [0.01, 0.01]
    return elevs, azims, weights


def run(req, params, ctx, src):
    import torch
    import trimesh
    from PIL import Image
    MeshRender, ViewProcessor = _imports(src)

    seed = ctx.seed(params)
    mesh_in = req["inputs"].get("mesh")
    if not mesh_in or not os.path.isfile(mesh_in):
        raise genlib.OpError("bad_input", "input mesh missing: %s" % mesh_in)
    ctx.mark("start")
    rgba, _ = prep.prepared_image(req, params, ctx)

    # 1 CPU: mesh prep
    ctx.phase("prep")
    ctx.progress(0.03, "simplify + UV unwrap")
    try:
        mesh = trimesh.load(mesh_in, force="mesh", process=False)
    except Exception as e:
        raise genlib.OpError("bad_input", "cannot read mesh %s: %s" % (mesh_in, e))
    in_tris = int(len(mesh.faces))
    if params["max_faces"] and in_tris > params["max_faces"]:
        # trimesh's simplify_quadric_decimation needs open3d (not installed); fast-simplification is the same
        # quadric collapse in a small wheel
        import fast_simplification
        v, f = fast_simplification.simplify(np.asarray(mesh.vertices, dtype=np.float32), np.asarray(mesh.faces),
                                            target_count=int(params["max_faces"]))
        mesh = trimesh.Trimesh(vertices=v, faces=f, process=False)
    import xatlas
    vmap, faces, uvs = xatlas.parametrize(mesh.vertices, mesh.faces)
    mesh = trimesh.Trimesh(vertices=mesh.vertices[vmap], faces=faces, process=False)
    mesh.visual = trimesh.visual.TextureVisuals(uv=uvs)

    # 2 GPU: renderer, view selection, condition maps
    ctx.phase("render")
    bake_size = params["texture_size"] * (2 if params["bake_supersample"] else 1)
    render = MeshRender(default_resolution=params["render_size"], texture_size=bake_size,
                        bake_mode="back_sample", raster_mode="cr")
    render.load_mesh(mesh=mesh)
    cfg = types.SimpleNamespace(bake_exp=4, render_size=params["render_size"])
    vp = ViewProcessor(cfg, render)
    elevs, azims, weights = _candidate_views()
    s_elevs, s_azims, s_weights = vp.bake_view_selection(elevs, azims, weights, params["views"])
    normal_maps = vp.render_normal_multiview(s_elevs, s_azims, use_abs_coor=True)
    position_maps = vp.render_position_multiview(s_elevs, s_azims)
    ctx.metrics["views"] = len(s_elevs)
    ctx.mark("views rendered")

    ref = rgba.resize((512, 512))
    white = Image.new("RGB", ref.size, (255, 255, 255))
    white.paste(ref, mask=ref.getchannel("A"))
    ref = white
    res = params["view_resolution"]
    ref_in = ref.resize((res, res))

    # 3 GPU: DINOv2-giant features
    ctx.phase("load")
    ctx.progress(0.12, "DINOv2 features")
    paint_dir = os.path.dirname(genlib.model_path("hunyuan3d21/hunyuan3d-paintpbr-v2-1/model_index.json",
                                                  req, "hunyuan3d21.paint"))
    dino_dir = os.path.dirname(genlib.model_path("hunyuan3d21/dinov2-giant/model.safetensors", req,
                                                 "hunyuan3d21.dinov2_giant"))
    from hunyuanpaintpbr.unet.modules import Dino_v2
    dino = Dino_v2(dino_dir).to(torch.float16).to("cuda")
    with torch.no_grad():
        dino_states = dino(ref_in)
    del dino
    genlib.free_cuda()
    ctx.mark("dino done")
    ctx.model_files += [paint_dir, dino_dir]

    # 4 GPU: multiview PBR diffusion
    ctx.progress(0.18, "loading multiview paint model (offload=%s)" % params["offload"])
    from diffusers import DiffusionPipeline, UniPCMultistepScheduler
    pipe = DiffusionPipeline.from_pretrained(paint_dir, custom_pipeline=os.path.join(src, "hy3dpaint", "hunyuanpaintpbr"),
                                             torch_dtype=torch.float16)
    pipe.scheduler = UniPCMultistepScheduler.from_config(pipe.scheduler.config, timestep_spacing="trailing")
    pipe.set_progress_bar_config(disable=True)
    pipe.eval()
    setattr(pipe, "view_size", 512)
    if params["offload"] == "model":
        pipe.enable_model_cpu_offload()
    elif params["offload"] == "sequential":
        pipe.enable_sequential_cpu_offload()
    else:
        pipe.to("cuda")
    ctx.mark("paint model loaded")
    ctx.phase("run")
    n = len(normal_maps)
    ctl = [m.resize((res, res)) for m in normal_maps + position_maps]
    for i in range(len(ctl)):
        if ctl[i].mode == "L":
            ctl[i] = ctl[i].point(lambda x: 255 if x > 1 else 0, mode="1")
    import random
    random.seed(seed)
    np.random.seed(seed)
    torch.manual_seed(seed)
    gen = torch.Generator(device="cuda").manual_seed(seed)
    ctx.progress(0.25, "multiview diffusion: %d views at %d, %d steps" % (n, res, params["steps"]))
    with torch.no_grad():
        out = pipe([ref_in], num_inference_steps=params["steps"], prompt="high quality",
                   guidance_scale=params["guidance"], width=res, height=res, num_in_batch=n,
                   images_normal=[ctl[:n]], images_position=[ctl[n:]], dino_hidden_states=dino_states,
                   generator=gen, sync_condition=None).images
    albedo, mr = out[:n], out[n:]
    ctx.mark("multiview done")
    del pipe, dino_states
    genlib.free_cuda()
    if params["save_views"]:
        for i, (a, m) in enumerate(zip(albedo, mr)):
            a.save(os.path.join(ctx.previews_dir, "view%02d_albedo.png" % i))
            m.save(os.path.join(ctx.previews_dir, "view%02d_mr.png" % i))

    # 5 GPU: super-resolution
    rs = params["render_size"]
    if params["super_resolution"]:
        ctx.phase("load")
        ctx.progress(0.70, "RealESRGAN x4")
        esr = genlib.model_path("hunyuan3d21/ckpt/RealESRGAN_x4plus.pth", req, "hunyuan3d21.realesrgan_x4plus")
        ctx.model_files.append(esr)
        from spandrel import ModelLoader
        sr = ModelLoader().load_from_file(esr).model.eval().half().cuda()
        ctx.phase("run")

        def up(im):
            t = torch.from_numpy(np.asarray(im.convert("RGB"), dtype=np.float32) / 255.0).permute(2, 0, 1)[None]
            with torch.no_grad():
                o = sr(t.half().cuda()).float().clamp(0, 1)[0].permute(1, 2, 0).cpu().numpy()
            return Image.fromarray((o * 255.0 + 0.5).astype(np.uint8)).resize((rs, rs), Image.LANCZOS)
        albedo = [up(a) for a in albedo]
        mr = [up(m) for m in mr]
        del sr
        genlib.free_cuda()
    else:
        albedo = [a.resize((rs, rs), Image.BICUBIC) for a in albedo]
        mr = [m.resize((rs, rs), Image.BICUBIC) for m in mr]

    # 6 GPU: bake + inpaint
    ctx.phase("bake")
    ctx.progress(0.80, "baking %d views into a %d px atlas" % (n, bake_size))
    ctx.mark("before bake")
    tex, mask = vp.bake_from_multiview(albedo, s_elevs, s_azims, s_weights)
    tex_mr, mask_mr = vp.bake_from_multiview(mr, s_elevs, s_azims, s_weights)
    mask_np = (mask.squeeze(-1).cpu().numpy() * 255).astype(np.uint8)
    mask_mr_np = (mask_mr.squeeze(-1).cpu().numpy() * 255).astype(np.uint8)
    ctx.metrics["uv_coverage_pct"] = round(100.0 * float((mask_np > 0).mean()), 2)
    tex = vp.texture_inpaint(tex, mask_np)
    render.set_texture(tex, force_set=True)
    tex_mr = vp.texture_inpaint(tex_mr, mask_mr_np)
    render.set_texture_mr(tex_mr)

    ctx.progress(0.92, "writing GLB")
    vtx_pos, pos_idx, vtx_uv, uv_idx = render.get_mesh(normalize=False)
    albedo_np = render.get_texture()
    metal, rough = render.get_texture_mr()
    size = params["texture_size"]
    alb_img = _to_img(albedo_np, size)
    mr_np = np.stack([np.ones_like(rough[..., 0]), rough[..., 0], metal[..., 0]], axis=-1)  # glTF: G rough, B metal
    mr_img = _to_img(mr_np, size)
    alb_p, mr_p = ctx.out("albedo.png"), ctx.out("metallic_roughness.png")
    alb_img.save(alb_p)
    mr_img.save(mr_p)
    glb = ctx.out("mesh.glb")
    write_pbr_glb(glb, vtx_pos, pos_idx, vtx_uv, uv_idx, alb_img, mr_img)
    ctx.mark("written")
    meta = genlib.mesh_meta(glb)
    meta.update(input_tris=in_tris, texture_px=size, views=n, seed=seed)
    ctx.metrics["mesh"] = meta
    return {"outputs": [{"name": "mesh", "path": glb, "kind": "mesh/glb", "meta": meta},
                        {"name": "albedo", "path": alb_p, "kind": "image/png"},
                        {"name": "metallic_roughness", "path": mr_p, "kind": "image/png"}]}


def _to_img(arr, size):
    from PIL import Image
    a = np.clip(np.asarray(arr, dtype=np.float32), 0.0, 1.0)
    im = Image.fromarray((a * 255.0 + 0.5).astype(np.uint8)[..., :3])
    if im.size != (size, size):
        im = im.resize((size, size), Image.LANCZOS)
    return im


def write_pbr_glb(path, vtx_pos, pos_idx, vtx_uv, uv_idx, albedo_img, mr_img):
    """Separately indexed positions/UVs -> one vertex per unique (pos, uv) corner; glTF PBR material."""
    import trimesh
    corners = np.stack([pos_idx.reshape(-1), uv_idx.reshape(-1)], axis=1).astype(np.int64)
    uniq, inv = np.unique(corners, axis=0, return_inverse=True)
    verts = vtx_pos[uniq[:, 0]]
    uv = vtx_uv[uniq[:, 1]]
    faces = inv.reshape(-1, 3)
    mat = trimesh.visual.material.PBRMaterial(baseColorTexture=albedo_img, metallicRoughnessTexture=mr_img,
                                              metallicFactor=1.0, roughnessFactor=1.0, doubleSided=False)
    m = trimesh.Trimesh(vertices=verts, faces=faces, visual=trimesh.visual.TextureVisuals(uv=uv, material=mat),
                        process=False)
    m.export(path)
