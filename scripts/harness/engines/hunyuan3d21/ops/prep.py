"""Image preparation shared by shape/texture: load, optional background removal, recentre."""
import genlib


def prepared_image(req, params, ctx, key="image", size=1024):
    im = genlib.load_image(req["inputs"].get(key))
    removed = False
    if genlib.has_useful_alpha(im):
        rgba = im.convert("RGBA")
    elif params.get("remove_background", True):
        ctx.progress(0.03, "removing background (%s)" % params.get("rembg_model", "birefnet-general"))
        rgba = genlib.remove_background(im, params.get("rembg_model", "birefnet-general"))
        removed = True
    else:
        rgba = im.convert("RGBA")
        ctx.warn("image has no alpha and remove_background is false: the whole frame is the object")
    if removed or genlib.has_useful_alpha(rgba):
        rgba = genlib.recentre_rgba(rgba, border_ratio=params.get("border_ratio", 0.15), size=size)
    return rgba, removed


def rembg(req, params, ctx):
    ctx.phase("run")
    im = genlib.load_image(req["inputs"].get("image"))
    kept = params.get("keep_alpha", True) and genlib.has_useful_alpha(im)
    out = im.convert("RGBA") if kept else genlib.remove_background(im, params["model"])
    if params.get("recentre", True):
        out = genlib.recentre_rgba(out, border_ratio=params["border_ratio"], size=params["size"])
    p = ctx.out("image.png")
    out.save(p)
    return {"outputs": [{"name": "image", "path": p, "kind": "image/png",
                         "meta": {"model": None if kept else params["model"], "kept_alpha": kept, "size": list(out.size)}}]}
