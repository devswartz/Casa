"""render_previews: 6 framed views + turntable contact sheet (+ wire, thickness, uv_checker variants).

Renderer ladder (reported in metrics.renderer): Eevee (when it can start headless) -> Cycles (GPU OptiX/CUDA,
else CPU) -> Workbench. quality "final" starts at Cycles. Lighting is a procedural grey world + 3 sun lights
that travel with the camera (no HDRI). Numbers pass through unchanged: no unit conversion.
"""
import json
import math
import os
import subprocess
import sys
import tempfile
import time

import bpy
import mathutils
import numpy as np
from mathutils import Matrix, Vector

from . import _lib
from ._lib import OpError

VIEW_DIRS = {"front": ((0, -1, 0), (0, 0, 1)), "back": ((0, 1, 0), (0, 0, 1)),
             "left": ((-1, 0, 0), (0, 0, 1)), "right": ((1, 0, 0), (0, 0, 1)),
             "top": ((0, 0, 1), (0, 1, 0)), "iso": ((1, -1, 0.8), (0, 0, 1))}
LENS, SENSOR = 50.0, 36.0
TAN_HALF = (SENSOR / 2) / LENS
_eevee_cache = {}


# ---------------------------------------------------------------- Eevee probe
def eevee_available(req):
    """(ok, reason). HX_BLENDER_EEVEE=0/1 forces the answer. Probes in a child process once per run."""
    force = os.environ.get("HX_BLENDER_EEVEE")
    if force in ("0", "1"):
        return {"available": force == "1", "reason": "forced by HX_BLENDER_EEVEE=" + force}
    if "r" in _eevee_cache:
        return _eevee_cache["r"]
    work = req.get("dirs", {}).get("work") or tempfile.gettempdir()
    os.makedirs(work, exist_ok=True)
    probe_png = os.path.join(work, "hx_eevee_probe.png")
    cmd = [bpy.app.binary_path, "-b", "--factory-startup", "--python-exit-code", "1", "--python",
           os.path.join(_lib.OPS_DIR, "_eevee_probe.py"), "--", probe_png]
    try:
        p = subprocess.run(cmd, capture_output=True, text=True, timeout=90)
        ok = p.returncode == 0 and "EEVEE_OK" in p.stdout
        reason = "ok" if ok else "probe exit %s: %s" % (p.returncode, (p.stderr or p.stdout).strip().splitlines()[-1:] or "")
    except Exception as e:
        ok, reason = False, "probe failed: %s" % e
    finally:
        if os.path.exists(probe_png):
            os.remove(probe_png)
    _eevee_cache["r"] = {"available": ok, "reason": reason}
    return _eevee_cache["r"]


# ---------------------------------------------------------------- camera rig
class Rig:
    def __init__(self, scene, center, corners, diag):
        self.scene, self.center, self.corners, self.diag = scene, Vector(center), corners, diag
        self.R = max(diag / 2, 1e-6)
        self.pivot = bpy.data.objects.new("hx_pivot", None)
        scene.collection.objects.link(self.pivot)
        cd = bpy.data.cameras.new("hx_cam")
        cd.sensor_width, cd.lens = SENSOR, LENS
        self.cam = bpy.data.objects.new("hx_cam", cd)
        scene.collection.objects.link(self.cam)
        self.cam.parent = self.pivot
        scene.camera = self.cam
        self.lights = []
        # (position in pivot space as multiples of R, energy): key upper-left, fill right, rim behind
        for name, pos, e in (("key", (-1.5, 1.5, 1.5), 1.7), ("fill", (2.0, -0.4, 1.0), 0.6),
                             ("rim", (0.6, 1.4, -2.0), 0.9)):
            ld = bpy.data.lights.new("hx_" + name, "SUN")
            ld.energy, ld.angle = e, 0.12
            lo = bpy.data.objects.new("hx_" + name, ld)
            scene.collection.objects.link(lo)
            lo.parent = self.pivot
            lo.rotation_euler = (-Vector(pos)).to_track_quat("-Z", "Y").to_euler()
            self.lights.append(lo)

    @staticmethod
    def basis(direction, up):
        z = Vector(direction).normalized()
        x = Vector(up).cross(z).normalized()
        y = z.cross(x)
        return x, y, z

    def extents(self, x, y, z):
        pts = [((c - self.center).dot(x), (c - self.center).dot(y), (c - self.center).dot(z)) for c in self.corners]
        return pts

    def place(self, direction, up, ortho, margin=1.08, centered=False, distance=None):
        """Frame the bbox from ``direction``. Returns a camera description dict."""
        x, y, z = self.basis(direction, up)
        pts = self.extents(x, y, z)
        xs, ys = [p[0] for p in pts], [p[1] for p in pts]
        ox, oy = ((min(xs) + max(xs)) / 2, (min(ys) + max(ys)) / 2) if not centered else (0.0, 0.0)
        cd = self.cam.data
        if ortho:
            cd.type = "ORTHO"
            cd.ortho_scale = max(max(xs) - min(xs), max(ys) - min(ys), 1e-9) * margin if not centered else \
                2 * max(max(abs(v) for v in xs), max(abs(v) for v in ys)) * margin
            D = self.R * 3
            cd.clip_start, cd.clip_end = D - self.R * 1.5 - self.R * 0.5, D + self.R * 2
        else:
            cd.type = "PERSP"
            cd.lens, cd.sensor_width = LENS, SENSOR
            D = max(p[2] + margin * max(abs(p[0] - ox), abs(p[1] - oy)) / TAN_HALF for p in pts)
            D = max(D, self.R * 1.2)
            if distance:
                D = distance
            cd.clip_start, cd.clip_end = max(D * 0.01, 1e-4), D + self.R * 4
        rot = Matrix([[x[0], y[0], z[0], 0], [x[1], y[1], z[1], 0], [x[2], y[2], z[2], 0], [0, 0, 0, 1]])
        loc = self.center + x * ox + y * oy
        self.pivot.matrix_world = Matrix.Translation(loc) @ rot
        self.cam.location = (0, 0, D)
        bpy.context.view_layer.update()
        return {"type": cd.type, "dir": [round(v, 6) for v in z], "up": [round(v, 6) for v in y],
                "look_at": [round(v, 6) for v in loc], "distance": D,
                "ortho_scale": cd.ortho_scale if ortho else None,
                "lens_mm": None if ortho else LENS, "sensor_mm": None if ortho else SENSOR,
                "clip": [cd.clip_start, cd.clip_end],
                "matrix_world": [list(r) for r in self.cam.matrix_world]}

    def turn_dir(self, az_deg, el_deg):
        az, el = math.radians(az_deg), math.radians(el_deg)
        return (math.sin(az) * math.cos(el), -math.cos(az) * math.cos(el), math.sin(el))


# ---------------------------------------------------------------- looks
def _clay_material():
    m = bpy.data.materials.new("hx_clay")
    m.use_nodes = True
    b = m.node_tree.nodes["Principled BSDF"]
    b.inputs["Base Color"].default_value = (0.62, 0.62, 0.64, 1)
    b.inputs["Roughness"].default_value = 0.6
    m.diffuse_color = (0.62, 0.62, 0.64, 1)
    return m


def _emission_material(name, color_socket_builder):
    m = bpy.data.materials.new(name)
    m.use_nodes = True
    nt = m.node_tree
    for n in list(nt.nodes):
        nt.nodes.remove(n)
    out = nt.nodes.new("ShaderNodeOutputMaterial")
    em = nt.nodes.new("ShaderNodeEmission")
    nt.links.new(color_socket_builder(nt), em.inputs["Color"])
    nt.links.new(em.outputs["Emission"], out.inputs["Surface"])
    return m


def _wire_material():
    m = bpy.data.materials.new("hx_wire")
    m.use_nodes = True
    b = m.node_tree.nodes["Principled BSDF"]
    b.inputs["Base Color"].default_value = (0.02, 0.02, 0.025, 1)
    b.inputs["Roughness"].default_value = 0.9
    m.diffuse_color = (0.02, 0.02, 0.025, 1)
    return m


class Looks:
    def __init__(self, meshes):
        self.meshes = meshes
        self.orig = {o.name: [s.material for s in o.material_slots] for o in meshes}
        self.mode = "textured"

    def apply(self, mode, mat=None):
        self.mode = mode
        for o in self.meshes:
            o.data.materials.clear()
            if mode == "textured":
                for m in self.orig[o.name]:
                    o.data.materials.append(m)
            else:
                o.data.materials.append(mat)


def thickness_colors(obj, max_t, thin_below):
    """Per-vertex wall thickness (ray inward from each vertex) -> colour attribute. Returns stats dict."""
    from mathutils.bvhtree import BVHTree
    dg = bpy.context.evaluated_depsgraph_get()
    bvh = BVHTree.FromObject(obj, dg)
    me = obj.data
    diag = _lib.diag([obj])
    eps = diag * 1e-5
    n = len(me.vertices)
    th = np.empty(n)
    for i, v in enumerate(me.vertices):
        nrm = -v.normal
        hit = bvh.ray_cast(v.co + nrm * eps, nrm)
        th[i] = hit[3] + eps if hit[0] is not None else np.nan
    finite = th[np.isfinite(th)]
    if not len(finite):
        raise OpError("bad_input", "thickness: no inward ray hit any surface (open or single-sided mesh)")
    if not max_t:
        max_t = float(np.percentile(finite, 95)) or float(finite.max())
    f = np.clip(np.nan_to_num(th, nan=max_t) / max_t, 0, 1)
    # red (thin) -> yellow -> green (thick)
    r = np.clip(2 - 2 * f, 0, 1)
    g = np.clip(2 * f, 0, 1)
    col = np.stack([r, g, np.zeros(n), np.ones(n)], 1)
    if thin_below:
        col[np.nan_to_num(th, nan=1e30) < thin_below] = (1, 0, 0, 1)
    attr = me.color_attributes.new("hx_thick", "FLOAT_COLOR", "POINT")
    attr.data.foreach_set("color", col.astype(np.float32).ravel())
    me.color_attributes.active_color = attr
    me.color_attributes.render_color_index = list(me.color_attributes.keys()).index("hx_thick")
    return {"min": float(finite.min()), "p05": float(np.percentile(finite, 5)),
            "median": float(np.median(finite)), "range_max": float(max_t),
            "open_pct": round(100.0 * float(np.isnan(th).mean()), 2), "samples": int(n)}


# ---------------------------------------------------------------- renderer
class Renderer:
    def __init__(self, scene, P, req):
        self.scene, self.P, self.req = scene, P, req
        self.name = None
        self.device = None
        self.notes = []
        self.samples = None

    def candidates(self):
        r, q = self.P["renderer"], self.P["quality"]
        cpu_op = self.req.get("device") == "cpu" or os.environ.get("CUDA_VISIBLE_DEVICES") == ""
        if r != "auto":
            return [r]
        c = ["cycles", "workbench"] if q == "final" else ["eevee", "cycles", "workbench"]
        if cpu_op and "eevee" in c:
            c.remove("eevee")
            self.notes.append("eevee skipped: CPU op (no GPU)")
        return c

    def setup(self, name):
        s, P = self.scene, self.P
        final = P["quality"] == "final"
        self.name, self.device = name, None
        s.render.film_transparent = False
        s.view_settings.view_transform = "Standard"
        s.render.image_settings.file_format = "PNG"
        s.render.image_settings.color_mode = "RGB"
        s.render.image_settings.color_depth = "8"
        if name == "eevee":
            s.render.engine = "BLENDER_EEVEE"
            self.samples = 64 if final else 16
            s.eevee.taa_render_samples = self.samples
            self.device = "GPU (Eevee)"
        elif name == "cycles":
            label, notes = _lib.setup_cycles_device(s, P["cycles_device"])
            self.notes += notes
            self.device = label
            self.samples = P["samples"] or (64 if final else 24)
            s.cycles.samples = self.samples
            s.cycles.use_adaptive_sampling = True
            s.cycles.use_denoising = True
            s.cycles.denoiser = "OPTIX" if label.startswith("OPTIX") else "OPENIMAGEDENOISE"
            s.cycles.max_bounces = 4
        else:
            s.render.engine = "BLENDER_WORKBENCH"
            sh = s.display.shading
            sh.light, sh.color_type = "STUDIO", "MATERIAL"
            s.display.render_aa = "8"
            self.samples = 8
            self.device = "GPU/CPU (Workbench)"

    def workbench_color(self, color_type):
        if self.name == "workbench":
            self.scene.display.shading.color_type = color_type

    def render(self, path):
        self.scene.render.filepath = path
        try:
            bpy.ops.render.render(write_still=True)
        except RuntimeError as e:
            if self.name == "cycles" and self.scene.cycles.device == "GPU":
                self.notes.append("Cycles GPU failed (%s): retrying on CPU" % str(e).strip()[:120])
                self.scene.cycles.device = "CPU"
                self.scene.cycles.denoiser = "OPENIMAGEDENOISE"
                self.device = "CPU (after GPU failure)"
                bpy.ops.render.render(write_still=True)
            else:
                raise
        if not os.path.isfile(path):
            raise RuntimeError("renderer wrote no file")


def _is_blank(path):
    img = bpy.data.images.load(path, check_existing=False)
    try:
        img.colorspace_settings.name = "Non-Color"
        px = np.empty(len(img.pixels), dtype=np.float32)
        img.pixels.foreach_get(px)
        return float(px.std()) < 1e-4
    finally:
        bpy.data.images.remove(img)


def _read_rgba(path):
    img = bpy.data.images.load(path, check_existing=False)
    img.colorspace_settings.name = "Non-Color"
    w, h = img.size
    px = np.empty(w * h * 4, dtype=np.float32)
    img.pixels.foreach_get(px)
    bpy.data.images.remove(img)
    return px.reshape(h, w, 4)


def contact_sheet(frame_paths, tile, cols, rows, path):
    sheet = np.zeros((rows * tile, cols * tile, 4), dtype=np.float32)
    sheet[..., 3] = 1
    for i, p in enumerate(frame_paths[:cols * rows]):
        a = _read_rgba(p)
        r, c = divmod(i, cols)
        y0 = (rows - 1 - r) * tile  # image rows are bottom-up
        sheet[y0:y0 + tile, c * tile:(c + 1) * tile] = a[:tile, :tile]
    img = bpy.data.images.new("hx_contact", cols * tile, rows * tile, alpha=False, float_buffer=False)
    img.colorspace_settings.name = "Non-Color"
    img.pixels.foreach_set(sheet.ravel())
    img.filepath_raw = path
    img.file_format = "PNG"
    img.save()
    bpy.data.images.remove(img)


# ---------------------------------------------------------------- op
def run(req, P):
    t_start = time.time()
    prev = req["dirs"]["previews"]
    work = req["dirs"].get("work") or tempfile.gettempdir()
    os.makedirs(prev, exist_ok=True)
    tmp = os.path.join(work, ".hx_render_tmp")
    os.makedirs(tmp, exist_ok=True)
    for v in P["views"]:
        if v not in VIEW_DIRS:
            raise OpError("bad_input", "unknown view %r (views: %s)" % (v, ", ".join(VIEW_DIRS)))

    _lib.reset_scene()
    _, meshes = _lib.load_mesh_input(req)
    if len(meshes) > 1:
        obj = _lib.join_meshes(meshes)
        meshes = [obj]
    else:
        _lib.apply_modifiers_and_transforms(meshes)
    scene = bpy.context.scene
    st = _lib.stats(meshes)
    lo, hi = _lib.bbox(meshes)
    center = (lo + hi) / 2
    diag = (hi - lo).length
    if diag <= 0:
        raise OpError("bad_input", "mesh has zero size")
    corners = [Vector((x, y, z)) for x in (lo.x, hi.x) for y in (lo.y, hi.y) for z in (lo.z, hi.z)]
    warnings = []

    _lib.ensure_materials(meshes)
    looks = Looks(meshes)
    clay = _clay_material()
    if P["shading"] == "clay":
        looks.apply("clay", clay)
    # world: neutral grey ambient + camera-relative suns
    scene.world.use_nodes = True
    bg = scene.world.node_tree.nodes["Background"]
    bg.inputs["Color"].default_value = (0.2, 0.2, 0.21, 1)
    bg.inputs["Strength"].default_value = 1.0
    rig = Rig(scene, center, corners, diag)

    wire_objs = []
    if P["wire"]:
        if st["faces"] > 400000:
            warnings.append("wire overlay skipped: %d faces is too heavy" % st["faces"])
        else:
            wm = _wire_material()
            for o in meshes:
                w = o.copy()
                w.data = o.data.copy()
                w.data.materials.clear()
                w.data.materials.append(wm)
                md = w.modifiers.new("hx_wire", "WIREFRAME")
                md.thickness = diag * 0.0007
                md.use_replace = True
                md.use_even_offset = True
                scene.collection.objects.link(w)
                wire_objs.append(w)

    rdr = Renderer(scene, P, req)
    size = P["size"]
    scene.render.resolution_percentage = 100

    def set_res(w, h):
        scene.render.resolution_x, scene.render.resolution_y = w, h

    outputs, cams, times = [], {}, {}

    def render_named(name, cam, path_dir=prev, meta=None):
        path = os.path.join(path_dir, name + ".png")
        t0 = time.time()
        rdr.render(path)
        times[name] = round(time.time() - t0, 3)
        return path

    # --- pick a working renderer on the first view
    first = P["views"][0] if P["views"] else "front"
    cands = rdr.candidates()
    chosen, errs = None, []
    for c in cands:
        try:
            if c == "eevee":
                ev = eevee_available(req)
                if not ev["available"]:
                    raise RuntimeError("eevee unavailable: %s" % ev["reason"])
            rdr.setup(c)
            set_res(size, size)
            d, up = VIEW_DIRS[first]
            rig.place(d, up, ortho=first != "iso")
            probe = os.path.join(tmp, "probe_%s.png" % c)
            rdr.render(probe)
            if _is_blank(probe):
                raise RuntimeError("blank image")
            chosen = c
            break
        except Exception as e:
            errs.append("%s: %s" % (c, str(e).strip()[:160]))
    rdr.notes += errs
    if chosen is None:
        raise OpError("engine_error", "no renderer produced an image", errs)
    if P["renderer"] == "auto" and cands[0] != chosen:
        warnings.append("renderer fallback: wanted %s, used %s (%s)" % (cands[0], chosen, "; ".join(errs)))
    rinfo = lambda: {"requested": P["renderer"], "used": rdr.name, "device": rdr.device, "samples": rdr.samples,
                     "quality": P["quality"], "notes": list(rdr.notes)}

    def add_img(name, path, extra=None):
        m = {"renderer": rdr.name, "size": [scene.render.resolution_x, scene.render.resolution_y],
             "seconds": times.get(name)}
        m.update(extra or {})
        outputs.append(_lib.out_item(name, path, "image/png", m))

    # --- the views
    set_res(size, size)
    for v in P["views"]:
        d, up = VIEW_DIRS[v]
        ortho = not (v == "iso" and P["iso_perspective"])
        cams[v] = rig.place(d, up, ortho=ortho)
        cams[v]["resolution"] = [size, size]
        p = render_named(v, cams[v])
        with open(os.path.join(prev, v + ".camera.json"), "w") as f:
            json.dump(cams[v], f, indent=1)
        add_img(v, p, {"projection": cams[v]["type"].lower()})
        _lib_progress((len(outputs)) / max(1, len(P["views"]) + 3), "view %s" % v)

    # --- variants
    var_info = {}
    for var in P["variants"]:
        vviews = P["variant_views"]
        if var == "thickness":
            if st["verts"] > P["thickness_max_verts"]:
                warnings.append("thickness variant skipped: %d vertices > thickness_max_verts" % st["verts"])
                continue
            ts = thickness_colors(meshes[0], P["thickness_range"], P["thickness_threshold"])
            ts["units"] = "scene units (glTF metres), numbers unconverted"
            var_info["thickness"] = ts
            mat = _emission_material("hx_thick", lambda nt: _attr_color(nt, "hx_thick"))
            looks.apply("thickness", mat)
            rdr.workbench_color("VERTEX")
            hide = wire_objs
        elif var == "uv_checker":
            if not st["uv"]:
                warnings.append("uv_checker variant skipped: mesh has no UV map")
                var_info["uv_checker"] = {"skipped": "no UVs"}
                continue
            img = bpy.data.images.new("hx_uvchk", 1024, 1024, generated_type="COLOR_GRID")

            def mk(nt, img=img):
                n = nt.nodes.new("ShaderNodeTexImage")
                n.image = img
                nt.nodes.active = n
                return n.outputs["Color"]
            mat = _emission_material("hx_uvchk", mk)
            looks.apply("uv_checker", mat)
            rdr.workbench_color("TEXTURE")
            hide = wire_objs
        else:
            raise OpError("bad_input", "unknown variant %r (thickness, uv_checker)" % var)
        for w in hide:
            w.hide_render = True
        for v in vviews:
            if v not in VIEW_DIRS:
                raise OpError("bad_input", "unknown variant view %r" % v)
            d, up = VIEW_DIRS[v]
            c = rig.place(d, up, ortho=not (v == "iso" and P["iso_perspective"]))
            c["resolution"] = [size, size]
            nm = "%s_%s" % (var, v)
            p = render_named(nm, c)
            add_img(nm, p, {"variant": var})
        for w in hide:
            w.hide_render = False
        looks.apply("clay" if P["shading"] == "clay" else "textured", clay)
        rdr.workbench_color("MATERIAL")

    # --- turntable contact sheet (12 x 256 px, 4x3 -> 1024x768) and optional mp4
    if P["contact"]:
        tile, n = P["contact_tile"], P["turntable_frames"]
        cols = 4
        rows = int(math.ceil(n / cols))
        frames = []
        set_res(tile, tile)
        D_turn = _turn_distance(rig, n, P["turntable_elevation"])
        for i in range(n):
            az = 360.0 * i / n
            c = rig.place(rig.turn_dir(az, P["turntable_elevation"]), (0, 0, 1), ortho=False, centered=True,
                          distance=D_turn)
            fp = os.path.join(tmp, "turn_%02d.png" % i)
            t0 = time.time()
            rdr.render(fp)
            times["turn_%02d" % i] = round(time.time() - t0, 3)
            frames.append(fp)
            cams.setdefault("turntable", []).append(dict(c, azimuth_deg=az, resolution=[tile, tile]))
        sheet = os.path.join(prev, "contact.png")
        contact_sheet(frames, tile, cols, rows, sheet)
        add_img("contact", sheet, {"frames": n, "tile": tile, "layout": [cols, rows], "size": [cols * tile, rows * tile]})
        if not P["keep_frames"]:
            for fp in frames:
                os.remove(fp)
    if P["turntable_mp4"]:
        try:
            mp4 = _turntable_mp4(scene, rig, rdr, os.path.join(prev, "turntable.mp4"), P)
            outputs.append(_lib.out_item("turntable", mp4, "video/mp4", {"frames": 36, "size": [512, 512], "renderer": rdr.name}))
        except Exception as e:
            warnings.append("turntable_mp4 failed: %s" % str(e)[:200])

    cam_json = os.path.join(prev, "cameras.json")
    with open(cam_json, "w") as f:
        json.dump(cams, f, indent=1)
    outputs.append(_lib.out_item("cameras", cam_json, "data/json"))
    if rdr.notes:
        warnings += ["render: " + n for n in rdr.notes if n not in " ".join(warnings)]
    return {"outputs": outputs, "warnings": warnings,
            "metrics": {"renderer": rinfo(), "mesh": st, "variants": var_info,
                        "view_seconds": times, "render_seconds": round(time.time() - t_start, 3)}}


def _turn_distance(rig, n, el):
    """One camera distance for every turntable frame (the object must not pulse in size)."""
    return max(rig.place(rig.turn_dir(360.0 * i / n, el), (0, 0, 1), ortho=False, centered=True)["distance"]
               for i in range(n))


def _attr_color(nt, name):
    n = nt.nodes.new("ShaderNodeAttribute")
    n.attribute_name = name
    return n.outputs["Color"]


def _lib_progress(f, msg):
    import hx
    hx.progress(f, msg)


def _turntable_mp4(scene, rig, rdr, path, P):
    n = 36
    scene.frame_start, scene.frame_end = 1, n
    scene.render.resolution_x = scene.render.resolution_y = 512
    scene.render.image_settings.file_format = "FFMPEG"
    scene.render.ffmpeg.format = "MPEG4"
    scene.render.ffmpeg.codec = "H264"
    scene.render.ffmpeg.constant_rate_factor = "MEDIUM"
    scene.render.fps = 24
    scene.render.filepath = path[:-4]

    D_turn = _turn_distance(rig, n, P["turntable_elevation"])

    def handler(sc, *a):
        i = sc.frame_current - 1
        rig.place(rig.turn_dir(360.0 * i / n, P["turntable_elevation"]), (0, 0, 1), ortho=False, centered=True,
                  distance=D_turn)

    bpy.app.handlers.frame_change_pre.append(handler)
    try:
        bpy.ops.render.render(animation=True)
    finally:
        bpy.app.handlers.frame_change_pre.remove(handler)
        scene.render.image_settings.file_format = "PNG"
    cand = [path, path[:-4] + "0001-0036.mp4"]
    for c in cand:
        if os.path.isfile(c):
            if c != path:
                os.replace(c, path)
            return path
    raise RuntimeError("ffmpeg output not found")
