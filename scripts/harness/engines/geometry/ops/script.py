"""op script: run request.script in this interpreter with hx.inputs/args/out_dir set (cwd = work dir).

`import pymeshlab` inside the script is made safe first (_backends.guard_script_imports): where the probe found
plugins blocked by Windows App Control it gets only the plugins that loaded, or a clear ImportError."""
import os
import runpy

from . import _backends as B
from . import _io


def run(ctx):
    req = ctx.req
    script = req.get("script")
    if not script or not os.path.isfile(script):
        raise _io.OpError("bad_input", "script step needs request.script (file)")
    import hx
    note = B.guard_script_imports()
    try:
        runpy.run_path(script, run_name="__main__")
    except SystemExit as e:
        if e.code not in (None, 0):
            raise _io.OpError("script_error", "script exited with %r" % (e.code,))
    except Exception as e:
        import traceback
        raise _io.OpError("script_error", "%s: %s" % (type(e).__name__, e), traceback.format_exc()[-4000:])
    outs = []
    declared = req.get("declared_outputs") or []
    for rel in declared:
        p = rel if os.path.isabs(rel) else os.path.join(ctx.out, rel)
        if not os.path.isfile(p):
            raise _io.OpError("outputs_missing", "script did not create declared output %s" % rel)
        ext = os.path.splitext(p)[1].lstrip(".").lower()
        outs.append({"name": os.path.splitext(os.path.basename(p))[0], "path": os.path.abspath(p),
                     "kind": ("mesh/" + ext) if ext in ("stl", "ply", "obj", "glb", "3mf") else
                             ("image/" + ext) if ext in ("png", "jpg") else "file/" + (ext or "bin")})
    metrics = {"declared": len(declared)}
    if note:
        metrics["pymeshlab"] = note
        with open(script, encoding="utf-8", errors="replace") as f:
            if "pymeshlab" in f.read():
                ctx.warnings.append("script: %s" % note)
    return outs, metrics
