"""hx: stdlib-only adapter helper for harness engines (docs/image-3d-harness.md §2.3).

An adapter does::

    sys.path.insert(0, <dir of this file>)
    import hx
    req = hx.read_request()
    hx.progress(0.1, "loading")
    ...
    hx.write_response(outputs=[{"name": "mesh", "path": p, "kind": "mesh/glb"}],
                      versions=hx.versions(["torch"]))

``read_request()`` also fills ``hx.inputs`` / ``hx.args`` / ``hx.out_dir`` / ``hx.seed``
for script steps. Nothing here imports anything outside the standard library.
"""
import importlib.metadata
import json
import os
import sys

REQUEST_SCHEMA = "harness.step-request/1"
RESPONSE_SCHEMA = "harness.step-response/1"

# Codes an adapter may set. The daemon sets TIMEOUT and ENGINE_CRASHED itself.
ADAPTER_ERROR_CODES = ("cuda_oom", "bad_input", "model_missing", "engine_error", "script_error",
                       "outputs_missing", "comfyui_down", "disk_full")
DAEMON_ERROR_CODES = ("timeout", "engine_crashed")

request = None      # the parsed request.json, after read_request()
request_path = None
inputs = {}
args = {}
out_dir = None
seed = None


def read_request(path=None):
    """Load the step request. ``path`` defaults to the first argument after ``--``
    (Blender style) or else ``sys.argv[1]``."""
    global request, request_path, inputs, args, out_dir, seed
    if path is None:
        argv = sys.argv
        rest = argv[argv.index("--") + 1:] if "--" in argv else argv[1:]
        if not rest:
            raise SystemExit("hx: no request path given")
        path = rest[0]
    with open(path, "r", encoding="utf-8") as f:
        req = json.load(f)
    if req.get("schema") != REQUEST_SCHEMA:
        raise ValueError("hx: not a %s file: %r" % (REQUEST_SCHEMA, req.get("schema")))
    request, request_path = req, os.path.abspath(path)
    inputs = req.get("inputs", {})
    args = req.get("args", {})
    out_dir = req.get("dirs", {}).get("out")
    seed = req.get("seed")
    return req


def progress(fraction, msg=""):
    """Emit one ``@@hx`` progress line (0..1) on stdout for the daemon."""
    line = {"progress": max(0.0, min(1.0, float(fraction)))}
    if msg:
        line["msg"] = str(msg)
    sys.stdout.write("@@hx " + json.dumps(line) + "\n")
    sys.stdout.flush()


def versions(pkgs):
    """Installed version of each distribution name; "not installed" if absent."""
    out = {"python": "%d.%d.%d" % sys.version_info[:3]}
    for p in pkgs:
        try:
            out[p] = importlib.metadata.version(p)
        except importlib.metadata.PackageNotFoundError:
            out[p] = "not installed"
    return out


def _response_path():
    if request_path is None:
        raise RuntimeError("hx: read_request() must run before write_response()")
    return os.path.join(os.path.dirname(request_path), "response.json")


def write_response(outputs=None, metrics=None, versions=None, model_files=None,
                   warnings=None, ok=True, error=None):
    """Write response.json atomically: ``response.json.part`` then rename."""
    doc = {"schema": RESPONSE_SCHEMA, "ok": bool(ok), "outputs": list(outputs or []),
           "metrics": metrics or {}, "versions": versions or {},
           "model_files": list(model_files or []), "warnings": list(warnings or []),
           "error": error}
    final = _response_path()
    part = final + ".part"
    with open(part, "w", encoding="utf-8") as f:
        json.dump(doc, f, indent=2)
        f.flush()
        os.fsync(f.fileno())
    os.replace(part, final)
    return final


def fail(code, msg, detail=None, exit_code=1):
    """Write an ``ok:false`` response and exit the process."""
    if code not in ADAPTER_ERROR_CODES:
        raise ValueError("hx.fail: %r is not an adapter error code %r" % (code, ADAPTER_ERROR_CODES))
    err = {"code": code, "message": str(msg)}
    if detail is not None:
        err["detail"] = detail
    write_response(ok=False, error=err)
    sys.exit(exit_code)
