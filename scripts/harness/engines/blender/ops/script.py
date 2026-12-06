"""script: run an agent-supplied Blender Python file. The scene starts EMPTY (factory, no cube/camera/light).

The script sees ``bpy`` and ``hx`` (hx.inputs, hx.args, hx.out_dir, hx.seed, hx.progress). It must write the
files named in ``declared_outputs`` (relative to dirs.out). Without declared outputs every file it leaves in
dirs.out is returned. Source, in order: request ``script`` (daemon-written script.py), params.file, params.code.
"""
import os
import sys
import traceback

import bpy
import hx

from . import _lib

run_raw = True


def run(req, params):
    src_path = req.get("script") or params.get("file")
    if src_path:
        if not os.path.isfile(src_path):
            raise _lib.OpError("bad_input", "script file not found: %s" % src_path)
        with open(src_path, "r", encoding="utf-8") as f:
            code = f.read()
        fname = src_path
    elif params.get("code"):
        code, fname = params["code"], "<script>"
    else:
        raise _lib.OpError("bad_input", "script op needs request.script, params.file or params.code")
    if "args" in params and not hx.args:
        hx.args = params["args"]
    out_dir = req["dirs"]["out"]
    os.makedirs(out_dir, exist_ok=True)
    before = set(os.listdir(out_dir))
    if not params.get("keep_scene"):
        _lib.reset_scene()
    glb = {"bpy": bpy, "hx": hx, "__name__": "__main__", "__file__": fname}
    sys.path.insert(0, os.path.dirname(os.path.abspath(fname)) if src_path else req["dirs"]["work"])
    os.chdir(req["dirs"]["work"]) if os.path.isdir(req["dirs"]["work"]) else None
    try:
        exec(compile(code, fname, "exec"), glb)
    except SystemExit as e:
        if e.code not in (0, None):
            raise _lib.OpError("script_error", "script exited with %r" % (e.code,))
    except Exception as e:
        tb = traceback.format_exc()
        sys.stderr.write(tb)
        raise _lib.OpError("script_error", "%s: %s" % (type(e).__name__, e), tb.splitlines()[-15:])
    declared = req.get("declared_outputs") or params.get("outputs") or []
    names = list(declared) if declared else sorted(set(os.listdir(out_dir)) - before)
    missing = [n for n in declared if not os.path.isfile(os.path.join(out_dir, n))]
    if missing:
        raise _lib.OpError("outputs_missing", "script did not write declared outputs: %s" % ", ".join(missing))
    if not names:
        raise _lib.OpError("outputs_missing", "script wrote no files to %s and declared none" % out_dir)
    outs = []
    for n in names:
        p = os.path.join(out_dir, n)
        outs.append(_lib.out_item(os.path.splitext(n)[0], p))
    return {"outputs": outs}
