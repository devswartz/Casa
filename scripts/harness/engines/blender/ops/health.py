"""health: version, Cycles devices, Eevee availability, numpy, optional tools."""
import os

import bpy

from . import _lib

run_raw = True


def run(req, params):
    from . import render_previews as rp
    scene = bpy.context.scene
    info = {"blender": bpy.app.version_string, "python": __import__("sys").version.split()[0]}
    import numpy
    info["numpy"] = numpy.__version__
    prefs = bpy.context.preferences.addons["cycles"].preferences
    devs = {}
    for t in ("OPTIX", "CUDA"):
        try:
            prefs.compute_device_type = t
            prefs.get_devices()
            devs[t] = [d.name for d in prefs.devices if d.type == t]
        except Exception as e:
            devs[t] = "error: %s" % e
    info["cycles_devices"] = devs
    info["eevee"] = rp.eevee_available(req)
    info["instant_meshes"] = _lib_tool()
    info["addons"] = {"rigify": _addon_ok("rigify")}
    return {"outputs": [_write(req, info)], "metrics": info}


def _lib_tool():
    from . import retopo
    return retopo.find_instant_meshes()


def _addon_ok(name):
    try:
        import addon_utils
        addon_utils.enable(name, default_set=False)
        return name in bpy.context.preferences.addons or __import__("importlib").util.find_spec(name) is not None
    except Exception:
        return False


def _write(req, info):
    import json
    p = os.path.join(req["dirs"]["out"], "health.json")
    os.makedirs(req["dirs"]["out"], exist_ok=True)
    with open(p, "w") as f:
        json.dump(info, f, indent=2)
    return _lib.out_item("health", p)
