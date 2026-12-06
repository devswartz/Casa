"""op cadquery: run a CadQuery script (param `script` text, or input `script` file) -> STEP + mesh.

The script runs in a child interpreter (python -I), cwd = the step's work dir, TEMP in work/.tmp, with the
step timeout. It sees `cq`, `PARAMS` (= params.vars), `OUT_DIR`, and must assign `result` (or call
show_object). A static check refuses scripts that import subprocess/socket/ctypes/... : a convention
to catch accidents, NOT a sandbox (docs §1: the workspace is not a sandbox).
Output units are mm (CadQuery convention). Params: tolerance (mesh, default 0.01), angular_tolerance (0.1 rad)."""
import ast
import json
import os
import subprocess
import sys

import trimesh

from . import _io

DENY = {"subprocess", "socket", "ctypes", "urllib", "http", "requests", "multiprocessing", "ftplib", "smtplib",
        "shutil", "webbrowser", "asyncio"}
DENY_CALLS = {"system", "popen", "exec", "eval", "__import__"}


def check_script(src):
    try:
        tree = ast.parse(src)
    except SyntaxError as e:
        raise _io.OpError("script_error", "script has a syntax error: %s" % e)
    for n in ast.walk(tree):
        mods = []
        if isinstance(n, ast.Import):
            mods = [a.name for a in n.names]
        elif isinstance(n, ast.ImportFrom) and n.module:
            mods = [n.module]
        for m in mods:
            if m.split(".")[0] in DENY:
                raise _io.OpError("script_error", "import of %r is not allowed in cadquery scripts" % m)
        if isinstance(n, ast.Call):
            f = n.func
            name = f.attr if isinstance(f, ast.Attribute) else getattr(f, "id", "")
            if name in DENY_CALLS:
                raise _io.OpError("script_error", "call to %s() is not allowed in cadquery scripts" % name)


def run(ctx):
    p = ctx.params
    if p.get("script"):
        src = p["script"]
    elif ctx.inputs.get("script"):
        with open(ctx.need("script"), encoding="utf-8") as f:
            src = f.read()
    else:
        raise _io.OpError("bad_input", "cadquery needs params.script (text) or input `script`")
    check_script(src)
    work = ctx.work or ctx.out
    os.makedirs(os.path.join(work, ".tmp"), exist_ok=True)
    sp = os.path.join(work, "cq_script.py")
    with open(sp, "w", encoding="utf-8") as f:
        f.write(src)
    pf = os.path.join(work, "cq_params.json")
    with open(pf, "w", encoding="utf-8") as f:
        json.dump(p.get("vars") or {}, f)
    env = {k: v for k, v in os.environ.items()}
    env.update(TEMP=os.path.join(work, ".tmp"), TMP=os.path.join(work, ".tmp"), TMPDIR=os.path.join(work, ".tmp"),
               PYTHONNOUSERSITE="1")
    timeout = max(10, int(ctx.req.get("timeout_s", 600)) - 20)
    runner = os.path.join(os.path.dirname(os.path.abspath(__file__)), "_cq_runner.py")
    try:
        r = subprocess.run([sys.executable, "-I", runner, sp, pf, ctx.out, str(p.get("tolerance", 0.01)),
                            str(p.get("angular_tolerance", 0.1))], cwd=work, env=env, capture_output=True,
                           text=True, timeout=timeout)
    except subprocess.TimeoutExpired:
        raise _io.OpError("script_error", "cadquery script exceeded %d s" % timeout)
    if r.returncode != 0:
        tail = "\n".join((r.stderr or "").strip().splitlines()[-25:])
        raise _io.OpError("script_error", "cadquery script failed (exit %d): %s" % (r.returncode, tail.splitlines()[-1] if tail else ""), tail)
    info = json.load(open(os.path.join(ctx.out, "info.json")))
    os.remove(os.path.join(ctx.out, "info.json"))
    stl = os.path.join(ctx.out, "part.stl")
    mesh = trimesh.load(stl, process=False, force="mesh")
    mesh.merge_vertices()
    os.remove(stl)
    out = _io.mesh_output(ctx, mesh, "mesh", "mm", extra_meta={"watertight": bool(mesh.is_watertight)})
    step = os.path.join(ctx.out, "part.step")
    if not info["valid"]:
        ctx.warnings.append("OCC reports the resulting shape is not valid (isValid() false)")
    return ([{"name": "step", "path": os.path.abspath(step), "kind": "cad/step", "meta": info}, out],
            {"volume_mm3": info["volume"], "bbox_mm": info["bbox"], "solids": info["solids"], "valid": info["valid"],
             "tris": int(len(mesh.faces))})
