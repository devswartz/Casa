"""hx_nodes: small ComfyUI nodes owned by the harness (docs/image-3d-harness.md §2.4, §8).

Why they exist: stock SaveImage is 8-bit only, depth/height maps need 16 bits;
text results (JSON boxes) need a node whose output the adapter can collect;
PBR/height maths is cheaper in the graph than shipping tensors around.
Install: copy this folder to ComfyUI/custom_nodes/hx_nodes (engines/comfyui/install.py does).
Output naming: the adapter collects the SaveImage-like nodes titled ``out:<name>``.
"""
import json
import os

import numpy as np
import torch
import torch.nn.functional as F
from PIL import Image

import folder_paths

CATEGORY = "harness"


def _gray(img):  # [B,H,W,C] -> [B,H,W]
    if img.shape[-1] == 1:
        return img[..., 0]
    return img[..., :3].mean(dim=-1)


def _to_img(gray):  # [B,H,W] -> [B,H,W,3]
    return gray.clamp(0, 1).unsqueeze(-1).repeat(1, 1, 1, 3)


def _blur(g, sigma):
    if sigma <= 0:
        return g
    r = max(1, int(sigma * 3))
    x = torch.arange(-r, r + 1, dtype=g.dtype, device=g.device)
    k = torch.exp(-(x ** 2) / (2 * sigma ** 2))
    k = k / k.sum()
    t = g.unsqueeze(1)
    t = F.pad(t, (r, r, 0, 0), mode="replicate")
    t = F.conv2d(t, k.view(1, 1, 1, -1))
    t = F.pad(t, (0, 0, r, r), mode="replicate")
    t = F.conv2d(t, k.view(1, 1, -1, 1))
    return t[:, 0]


class HXSaveImage16:
    """Save the mean of the colour channels as a 16-bit greyscale PNG (depth, height)."""
    @classmethod
    def INPUT_TYPES(cls):
        return {"required": {"images": ("IMAGE",), "filename_prefix": ("STRING", {"default": "hx/depth16"})}}
    RETURN_TYPES = ()
    FUNCTION = "save"
    OUTPUT_NODE = True
    CATEGORY = CATEGORY

    def save(self, images, filename_prefix):
        out_dir = folder_paths.get_output_directory()
        full, name, counter, sub, _ = folder_paths.get_save_image_path(filename_prefix, out_dir, images.shape[2], images.shape[1])
        res = []
        for i in range(images.shape[0]):
            g = _gray(images[i:i + 1])[0].clamp(0, 1).cpu().numpy()
            a = np.round(g * 65535.0).astype(np.uint16)
            fn = "%s_%05d_.png" % (name, counter + i)
            Image.fromarray(a).save(os.path.join(full, fn))
            res.append({"filename": fn, "subfolder": sub, "type": "output"})
        return {"ui": {"images": res}}


class HXSaveText:
    """Expose a string as a collectable text output (adapter writes it to a file)."""
    @classmethod
    def INPUT_TYPES(cls):
        return {"required": {"text": ("*", {})}}
    RETURN_TYPES = ()
    FUNCTION = "save"
    OUTPUT_NODE = True
    CATEGORY = CATEGORY

    def save(self, text):
        if isinstance(text, (list, tuple)) and all(isinstance(t, str) for t in text):
            text = "\n".join(text)
        elif not isinstance(text, str):
            text = json.dumps(text, default=str)
        return {"ui": {"text": [text]}}


class HXNormalizeDepth:
    """Robust 0..1 normalisation of a depth image: percentile clip, optional invert and gamma.
    Output convention: near = 1 (white), far = 0 unless invert."""
    @classmethod
    def INPUT_TYPES(cls):
        return {"required": {"image": ("IMAGE",),
                "low_pct": ("FLOAT", {"default": 1.0, "min": 0.0, "max": 49.0, "step": 0.1}),
                "high_pct": ("FLOAT", {"default": 99.0, "min": 51.0, "max": 100.0, "step": 0.1}),
                "invert": ("BOOLEAN", {"default": False}),
                "gamma": ("FLOAT", {"default": 1.0, "min": 0.1, "max": 5.0, "step": 0.05})}}
    RETURN_TYPES = ("IMAGE",)
    FUNCTION = "run"
    CATEGORY = CATEGORY

    def run(self, image, low_pct, high_pct, invert, gamma):
        out = []
        for i in range(image.shape[0]):
            g = _gray(image[i:i + 1])[0]
            lo = torch.quantile(g.flatten().float()[:: max(1, g.numel() // 1000000)], low_pct / 100.0)
            hi = torch.quantile(g.flatten().float()[:: max(1, g.numel() // 1000000)], high_pct / 100.0)
            n = ((g - lo) / (hi - lo).clamp(min=1e-6)).clamp(0, 1)
            if invert:
                n = 1.0 - n
            n = n ** (1.0 / gamma)
            out.append(_to_img(n.unsqueeze(0))[0])
        return (torch.stack(out),)


class HXHeightFromDepth:
    """Depth -> height map for reliefs: blur, optional terracing (levels), contrast window."""
    @classmethod
    def INPUT_TYPES(cls):
        return {"required": {"image": ("IMAGE",),
                "blur_sigma": ("FLOAT", {"default": 1.5, "min": 0.0, "max": 64.0, "step": 0.1}),
                "terrace_levels": ("INT", {"default": 0, "min": 0, "max": 256}),
                "black_point": ("FLOAT", {"default": 0.0, "min": 0.0, "max": 0.99, "step": 0.01}),
                "white_point": ("FLOAT", {"default": 1.0, "min": 0.01, "max": 1.0, "step": 0.01})}}
    RETURN_TYPES = ("IMAGE",)
    FUNCTION = "run"
    CATEGORY = CATEGORY

    def run(self, image, blur_sigma, terrace_levels, black_point, white_point):
        g = _gray(image)
        g = _blur(g, blur_sigma)
        g = ((g - black_point) / max(white_point - black_point, 1e-4)).clamp(0, 1)
        if terrace_levels and terrace_levels > 1:
            g = torch.round(g * (terrace_levels - 1)) / (terrace_levels - 1)
        return (_to_img(g),)


class HXHeightToNormal:
    """Height (greyscale) -> tangent-space normal map (Sobel). convention: opengl (+Y up) | directx (-Y)."""
    @classmethod
    def INPUT_TYPES(cls):
        return {"required": {"image": ("IMAGE",),
                "strength": ("FLOAT", {"default": 4.0, "min": 0.01, "max": 100.0, "step": 0.1}),
                "convention": (["opengl", "directx"],),
                "wrap": ("BOOLEAN", {"default": False})}}
    RETURN_TYPES = ("IMAGE",)
    FUNCTION = "run"
    CATEGORY = CATEGORY

    def run(self, image, strength, convention, wrap):
        g = _gray(image).unsqueeze(1)
        mode = "circular" if wrap else "replicate"
        g = F.pad(g, (1, 1, 1, 1), mode=mode)
        kx = torch.tensor([[-1, 0, 1], [-2, 0, 2], [-1, 0, 1]], dtype=g.dtype, device=g.device).view(1, 1, 3, 3) / 8.0
        ky = kx.transpose(2, 3)
        dx = F.conv2d(g, kx)[:, 0] * strength
        dy = F.conv2d(g, ky)[:, 0] * strength
        if convention == "opengl":
            dy = -dy
        n = torch.stack([-dx, -dy, torch.ones_like(dx)], dim=-1)
        n = n / n.norm(dim=-1, keepdim=True)
        return ((n * 0.5 + 0.5).clamp(0, 1),)


class HXLevels:
    """Greyscale levels: luminance, invert, black/white points, gamma, contrast. For roughness/AO/metal maps."""
    @classmethod
    def INPUT_TYPES(cls):
        return {"required": {"image": ("IMAGE",),
                "invert": ("BOOLEAN", {"default": False}),
                "black_point": ("FLOAT", {"default": 0.0, "min": 0.0, "max": 0.99, "step": 0.01}),
                "white_point": ("FLOAT", {"default": 1.0, "min": 0.01, "max": 1.0, "step": 0.01}),
                "gamma": ("FLOAT", {"default": 1.0, "min": 0.1, "max": 5.0, "step": 0.05}),
                "out_min": ("FLOAT", {"default": 0.0, "min": 0.0, "max": 1.0, "step": 0.01}),
                "out_max": ("FLOAT", {"default": 1.0, "min": 0.0, "max": 1.0, "step": 0.01})}}
    RETURN_TYPES = ("IMAGE",)
    FUNCTION = "run"
    CATEGORY = CATEGORY

    def run(self, image, invert, black_point, white_point, gamma, out_min, out_max):
        g = _gray(image)
        g = ((g - black_point) / max(white_point - black_point, 1e-4)).clamp(0, 1) ** (1.0 / gamma)
        if invert:
            g = 1.0 - g
        g = out_min + g * (out_max - out_min)
        return (_to_img(g),)


class HXCavity:
    """Cheap ambient-occlusion/cavity from a height map: height minus its blur, scaled."""
    @classmethod
    def INPUT_TYPES(cls):
        return {"required": {"image": ("IMAGE",),
                "radius": ("FLOAT", {"default": 12.0, "min": 1.0, "max": 128.0, "step": 0.5}),
                "intensity": ("FLOAT", {"default": 3.0, "min": 0.1, "max": 20.0, "step": 0.1})}}
    RETURN_TYPES = ("IMAGE",)
    FUNCTION = "run"
    CATEGORY = CATEGORY

    def run(self, image, radius, intensity):
        g = _gray(image)
        d = g - _blur(g, radius)
        return (_to_img(0.5 + d * intensity),)


class HXRoll:
    """Roll an image by a fraction of its size (wrap-around): shows tile seams, helps blend them."""
    @classmethod
    def INPUT_TYPES(cls):
        return {"required": {"image": ("IMAGE",),
                "x": ("FLOAT", {"default": 0.5, "min": -1.0, "max": 1.0, "step": 0.01}),
                "y": ("FLOAT", {"default": 0.5, "min": -1.0, "max": 1.0, "step": 0.01})}}
    RETURN_TYPES = ("IMAGE",)
    FUNCTION = "run"
    CATEGORY = CATEGORY

    def run(self, image, x, y):
        h, w = image.shape[1], image.shape[2]
        return (torch.roll(image, shifts=(int(round(y * h)), int(round(x * w))), dims=(1, 2)),)


class HXMaskOverlay:
    """Tint the masked area of an image (quick visual check of a segmentation)."""
    @classmethod
    def INPUT_TYPES(cls):
        return {"required": {"image": ("IMAGE",), "mask": ("MASK",),
                "alpha": ("FLOAT", {"default": 0.5, "min": 0.0, "max": 1.0, "step": 0.05}),
                "red": ("FLOAT", {"default": 1.0, "min": 0.0, "max": 1.0}),
                "green": ("FLOAT", {"default": 0.1, "min": 0.0, "max": 1.0}),
                "blue": ("FLOAT", {"default": 0.1, "min": 0.0, "max": 1.0})}}
    RETURN_TYPES = ("IMAGE",)
    FUNCTION = "run"
    CATEGORY = CATEGORY

    def run(self, image, mask, alpha, red, green, blue):
        if mask.dim() == 2:
            mask = mask.unsqueeze(0)
        m = F.interpolate(mask.unsqueeze(1).float(), size=image.shape[1:3], mode="bilinear")[:, 0]
        m = m[:image.shape[0]] if m.shape[0] >= image.shape[0] else m[:1].expand(image.shape[0], -1, -1)
        col = torch.tensor([red, green, blue], dtype=image.dtype, device=image.device).view(1, 1, 1, 3)
        a = (m * alpha).unsqueeze(-1)
        return (image[..., :3] * (1 - a) + col * a,)


class HXMaskToImage16Safe:
    """Mask (0..1) -> 3-channel image, thresholded and optionally inverted (clean binary mask PNG)."""
    @classmethod
    def INPUT_TYPES(cls):
        return {"required": {"mask": ("MASK",),
                "threshold": ("FLOAT", {"default": 0.5, "min": 0.0, "max": 1.0, "step": 0.01}),
                "invert": ("BOOLEAN", {"default": False})}}
    RETURN_TYPES = ("IMAGE",)
    FUNCTION = "run"
    CATEGORY = CATEGORY

    def run(self, mask, threshold, invert):
        if mask.dim() == 2:
            mask = mask.unsqueeze(0)
        m = (mask > threshold).float()
        if invert:
            m = 1.0 - m
        return (_to_img(m),)


NODE_CLASS_MAPPINGS = {
    "HXSaveImage16": HXSaveImage16, "HXSaveText": HXSaveText, "HXNormalizeDepth": HXNormalizeDepth,
    "HXHeightFromDepth": HXHeightFromDepth, "HXHeightToNormal": HXHeightToNormal, "HXLevels": HXLevels,
    "HXCavity": HXCavity, "HXMaskOverlay": HXMaskOverlay, "HXRoll": HXRoll, "HXMaskToImage": HXMaskToImage16Safe,
}
NODE_DISPLAY_NAME_MAPPINGS = {k: "HX " + k[2:] for k in NODE_CLASS_MAPPINGS}
