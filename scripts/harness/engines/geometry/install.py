"""Install hook for the geometry engine (docs/image-3d-harness.md §11).

The daemon runs this with its own Python as `install.py <request.json>` inside an
install job. It builds <install_dir>/venv with `uv sync --frozen` from this
directory's uv.lock (Python 3.12, no `meshopt` extra: meshoptimizer has no
Windows wheel and homepc has no compiler; `decimate` falls back to pymeshlab, then fast_simplification),
probes the optional backends ONCE (ops/_pml_probe.py in a child process: which PyMeshLab plugins load or are
blocked by Windows App Control, which filters work) and writes <install_dir>/installed.json with that record
under `backends`. Ops read the record and never load a plugin it did not prove loadable, so Devon sees App
Control notifications at most once, here. The daemon runs the `health` op next.

uv: <root>/bin/uv(.exe) if present, else `uv` on PATH (dev boxes). Its cache and
managed Pythons stay under <root> (UV_CACHE_DIR / UV_PYTHON_INSTALL_DIR are
kept when the supervisor already set them).
"""
import hashlib
import json
import os
import shutil
import subprocess
import sys
import time

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, "..", "_common"))
import hx  # noqa: E402

sys.path.insert(0, os.path.join(HERE, "ops"))
import _pml_probe  # noqa: E402  (stdlib-only parent half)

WIN = os.name == "nt"


def sha256(path):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for b in iter(lambda: f.read(1 << 20), b""):
            h.update(b)
    return h.hexdigest()


def find_uv(root):
    p = os.path.join(root, "bin", "uv.exe" if WIN else "uv")
    if os.path.isfile(p):
        return p
    return shutil.which("uv")


def main():
    req = hx.read_request()
    p = req["params"]
    root, install_dir = p["root"], p["install_dir"]
    src = p.get("engine_dir") or HERE
    out = req["dirs"]["out"]
    os.makedirs(install_dir, exist_ok=True)
    log_path = os.path.join(out, "install.log")
    uv = find_uv(root)
    if not uv:
        hx.fail("engine_error", "uv not found (%s, or on PATH)" % os.path.join(root, "bin"))
    venv = os.path.join(install_dir, "venv")
    env = dict(os.environ)
    env.setdefault("UV_CACHE_DIR", os.path.join(root, "cache", "uv"))
    env.setdefault("UV_PYTHON_INSTALL_DIR", os.path.join(root, "python"))
    env["UV_PROJECT_ENVIRONMENT"] = venv
    env.pop("VIRTUAL_ENV", None)
    # The step's HOME/USERPROFILE point at the job's scratch dir; uv only needs its cache and Pythons.
    # --compile-bytecode: without .pyc files the first import of cadquery/OCP/vtk compiles thousands
    # of modules (and Defender scans each new file); on homepc that pushed the first health op past
    # its 120 s timeout. Compile once here, under the install job's own timeout.
    argv = [uv, "sync", "--frozen", "--compile-bytecode", "--python", "3.12", "--project", src]
    t0 = time.monotonic()
    hx.progress(0.05, "uv sync --frozen (geometry venv)")
    with open(log_path, "w", encoding="utf-8") as log:
        log.write("$ %s\nUV_CACHE_DIR=%s\nUV_PYTHON_INSTALL_DIR=%s\nUV_PROJECT_ENVIRONMENT=%s\n" % (
            " ".join(argv), env["UV_CACHE_DIR"], env["UV_PYTHON_INSTALL_DIR"], venv))
        log.flush()
        r = subprocess.run(argv, cwd=src, env=env, stdin=subprocess.DEVNULL, stdout=log, stderr=subprocess.STDOUT,
                           creationflags=0x08000000 if WIN else 0)
        log.write("exit %d after %.1f s\n" % (r.returncode, time.monotonic() - t0))
    if r.returncode != 0:
        with open(log_path, "r", encoding="utf-8", errors="replace") as f:
            tail = f.read()[-1500:]
        hx.fail("engine_error", "uv sync failed (exit %d): %s" % (r.returncode, tail))
    python = os.path.join(venv, "Scripts", "python.exe") if WIN else os.path.join(venv, "bin", "python")
    if not os.path.isfile(python):
        hx.fail("engine_error", "uv sync finished but %s is missing" % python)
    hx.progress(0.85, "warming imports")
    # First import of the native libraries (DLL loads, AV scan) also happens here, timed and logged,
    # so the health op that follows measures a warm engine. Not pymeshlab: its stock import loads every
    # plugin DLL (App Control prompts); the probe below loads each one exactly once instead.
    t1 = time.monotonic()
    warm = subprocess.run([python, "-I", "-c", "import trimesh, manifold3d, coacd, lib3mf, cadquery"],
                          cwd=out, env=env, stdin=subprocess.DEVNULL, capture_output=True, text=True,
                          creationflags=0x08000000 if WIN else 0)
    warm_s = round(time.monotonic() - t1, 1)
    with open(log_path, "a", encoding="utf-8") as log:
        log.write("warm import: exit %d after %.1f s\n%s" % (warm.returncode, warm_s, warm.stderr[-2000:]))
    if warm.returncode != 0:
        hx.fail("engine_error", "venv built but the libraries do not import (exit %d): %s" % (
            warm.returncode, warm.stderr[-1500:]))
    hx.progress(0.9, "probing optional backends (pymeshlab plugins, fast_simplification)")
    t2 = time.monotonic()
    backends = _pml_probe.run_probe(python, cwd=out, env=env, timeout=600)
    pml = backends["pymeshlab"]
    with open(log_path, "a", encoding="utf-8") as log:
        log.write("\nbackend probe after %.1f s:\n%s\n" % (time.monotonic() - t2, json.dumps(backends, indent=1)))
    warnings = []
    if pml["status"] != "ok":
        warnings.append("pymeshlab %s: %s; missing filters: %s (the ops that need them use fallbacks)" % (
            pml["status"], pml.get("reason"), ", ".join(pml.get("missing_filters") or []) or "none"))
    for k in ("fast_simplification",):
        if backends.get(k, {}).get("status") != "ok":
            warnings.append("%s: %s" % (k, backends.get(k, {}).get("reason")))
    hx.progress(0.95, "venv ready")
    info = {"engine": "geometry", "version": json.load(open(os.path.join(src, "engine.json"), encoding="utf-8"))["version"],
            "python": python, "lock_sha256": sha256(os.path.join(src, "uv.lock")), "extras": [],
            "installed_at": time.strftime("%Y-%m-%dT%H:%M:%S%z"), "sync_s": round(t1 - t0, 1), "warm_import_s": warm_s,
            "backends": backends}
    with open(os.path.join(install_dir, "installed.json"), "w", encoding="utf-8") as f:
        json.dump(info, f, indent=1)
    hx.write_response(outputs=[{"name": "log", "path": log_path, "kind": "text"}], metrics={"sync_s": info["sync_s"], "warm_import_s": warm_s,
                               "backends": {k: v.get("status") for k, v in backends.items()},
                               "pymeshlab_blocked_plugins": [b["plugin"] for b in pml.get("blocked_plugins") or []],
                               "pymeshlab_missing_filters": pml.get("missing_filters") or []},
                      versions=hx.versions([]), warnings=warnings)


if __name__ == "__main__":
    main()
