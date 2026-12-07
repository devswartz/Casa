"""Install hook for the comfyui engine (the daemon runs it in an install job, GPU lock held:
`python -I install.py <request.json>`; params: root, install_dir, engine_dir, models_dir, plus optional
  comfy_dir   (default C:\\ComfyUI\\ComfyUI_windows_portable)
  clone_missing_nodes (bool, default false)  git clone + checkout the pinned commit of any missing custom node
  download_models (bool, default false)       fetch missing ungated models from models.json
                                              (gated ones need C:\\harness\\secrets\\hf_token)

ComfyUI itself is NOT installed here: it is the existing install of casa's imagegen (docs/image-gen.md). This hook
RECORDS it and brings the harness additions in line, idempotently:
  1. extra_model_paths.yaml (from extra_model_paths.yaml.tmpl; a different existing file is kept as .bak)
  2. hx_nodes copied into custom_nodes
  3. every pinned custom node: present? at the pinned commit? (mismatch is a warning, never a reset)
  4. model files from models.json (engine comfyui): present, size matches
Writes <install_dir>/installed.json. Anything that needs a ComfyUI restart is said so; the hook never restarts it.
"""
import hashlib
import json
import os
import shutil
import subprocess
import sys
import time
import urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, "..", "_common"))
import hx  # noqa: E402


def sha256_file(path):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(8 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def git(args, cwd):
    return subprocess.run(["git"] + args, cwd=cwd, capture_output=True, text=True, timeout=600)


def download(url, dest, size, sha, token):
    os.makedirs(os.path.dirname(dest), exist_ok=True)
    part = dest + ".part"
    have = os.path.getsize(part) if os.path.exists(part) else 0
    hdr = {"User-Agent": "harness-install"}
    if token:
        hdr["Authorization"] = "Bearer " + token
    if have:
        hdr["Range"] = "bytes=%d-" % have
    req = urllib.request.Request(url, headers=hdr)
    with urllib.request.urlopen(req, timeout=60) as r, open(part, "ab" if have and r.status == 206 else "wb") as f:
        shutil.copyfileobj(r, f, 1 << 20)
    if size is not None and os.path.getsize(part) != size:
        raise RuntimeError("size mismatch for %s: %d != %d" % (dest, os.path.getsize(part), size))
    if sha and sha256_file(part) != sha:
        raise RuntimeError("sha256 mismatch for %s" % dest)
    os.replace(part, dest)


def main():
    req = hx.read_request()
    p = req["params"]
    comfy = p.get("comfy_dir") or r"C:\ComfyUI\ComfyUI_windows_portable"
    cdir = os.path.join(comfy, "ComfyUI")
    nodes_dir = os.path.join(cdir, "custom_nodes")
    models_dir = p["models_dir"]
    warnings, restart = [], []
    if not os.path.isdir(cdir):
        hx.fail("engine_error", "ComfyUI not found at %s (docs/image-gen.md describes its install)" % cdir)

    # 1. extra_model_paths.yaml
    want = open(os.path.join(HERE, "extra_model_paths.yaml.tmpl"), "rb").read().replace(b"C:/harness/models/comfy", models_dir.replace("\\", "/").encode() + b"/comfy")
    yp = os.path.join(cdir, "extra_model_paths.yaml")
    have = open(yp, "rb").read() if os.path.exists(yp) else None
    if have != want.replace(b"\r\n", b"\n") and have != want:
        if have is not None:
            shutil.copyfile(yp, yp + ".bak")
            warnings.append("existing extra_model_paths.yaml replaced (old copy: extra_model_paths.yaml.bak)")
        with open(yp, "wb") as f:
            f.write(want)
        restart.append("extra_model_paths.yaml changed")
    hx.progress(0.1, "extra_model_paths.yaml ok")

    # 2. hx_nodes
    src = os.path.join(HERE, "nodes", "hx_nodes")
    dst = os.path.join(nodes_dir, "hx_nodes")
    os.makedirs(dst, exist_ok=True)
    for fn in os.listdir(src):
        if fn.endswith(".py"):
            a, b = os.path.join(src, fn), os.path.join(dst, fn)
            if not os.path.exists(b) or open(a, "rb").read() != open(b, "rb").read():
                shutil.copyfile(a, b)
                restart.append("hx_nodes/%s changed" % fn)

    # 3. pinned custom nodes
    with open(os.path.join(HERE, "custom_nodes.json"), "r", encoding="utf-8") as f:
        pins = json.load(f)
    nodes = {}
    for n in pins["nodes"]:
        if n.get("local"):
            continue
        d = os.path.join(nodes_dir, n["id"])
        if not os.path.isdir(d) and n["id"] == "comfyui_controlnet_aux":
            d = os.path.join(nodes_dir, "comfyui_controlnet_aux")
        if not os.path.isdir(d):
            if p.get("clone_missing_nodes"):
                r = git(["clone", "--recursive", n["repo"], d], nodes_dir)
                if r.returncode == 0:
                    git(["checkout", n["commit"]], d)
                    git(["submodule", "update", "--init", "--recursive"], d)
                    restart.append("%s cloned" % n["id"])
                    warnings.append("%s cloned: its pip requirements were NOT installed (use the constrained pip recipe in README)" % n["id"])
                else:
                    warnings.append("%s clone failed: %s" % (n["id"], r.stderr[-200:]))
            else:
                warnings.append("custom node %s missing (rerun with clone_missing_nodes)" % n["id"])
                nodes[n["id"]] = {"present": False}
                continue
        head = git(["rev-parse", "HEAD"], d).stdout.strip()
        nodes[n["id"]] = {"present": True, "commit": head, "pinned": n["commit"], "match": head == n["commit"]}
        if head != n["commit"]:
            warnings.append("custom node %s is at %s, pinned %s" % (n["id"], head[:10], n["commit"][:10]))
    hx.progress(0.4, "custom nodes checked")

    # 4. models
    token = None
    tp = os.path.join(p.get("root") or os.path.dirname(models_dir), "secrets", "hf_token")
    if os.path.exists(tp):
        token = open(tp, "r", encoding="utf-8").read().strip()
    cat = json.load(open(os.path.join(HERE, "..", "..", "models.json"), "r", encoding="utf-8"))
    models, todo = {}, []
    for m in cat["models"]:
        if m["engine"] != "comfyui":
            continue
        st = {"installed": True, "gated": m["gated"], "files": []}
        for f in m["files"]:
            path = os.path.join(models_dir, *f["file"].split("/"))
            ok = os.path.isfile(path) and (f["size"] is None or os.path.getsize(path) == f["size"])
            st["files"].append({"file": f["file"], "present": ok})
            if not ok:
                st["installed"] = False
                todo.append((m, f, path))
        models[m["id"]] = st
    if p.get("download_models"):
        for i, (m, f, path) in enumerate(todo):
            if m["gated"] and not token:
                warnings.append("%s is gated: needs Devon's licence acceptance and C:\\harness\\secrets\\hf_token" % m["id"])
                continue
            hx.progress(0.4 + 0.55 * i / max(1, len(todo)), "downloading %s" % f["file"])
            try:
                download(f["url"], path, f["size"], f["sha256"], token if "huggingface.co" in f["url"] else None)
                models[m["id"]]["files"] = [dict(x, present=True) if x["file"] == f["file"] else x for x in models[m["id"]]["files"]]
            except Exception as e:  # keep going: the report says what is missing
                warnings.append("download of %s failed: %s" % (f["file"], e))
        for m in cat["models"]:
            if m["engine"] == "comfyui":
                models[m["id"]]["installed"] = all(x["present"] for x in models[m["id"]]["files"])
    missing = sorted(k for k, v in models.items() if not v["installed"])
    if missing:
        warnings.append("models not installed: %s" % ", ".join(missing))

    info = {"engine": "comfyui", "version": "1.0.0", "python": sys.executable, "lock_sha256": None,
            "installed_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()), "comfy_dir": comfy,
            "custom_nodes": nodes, "models": models, "restart_needed": restart}
    os.makedirs(p["install_dir"], exist_ok=True)
    with open(os.path.join(p["install_dir"], "installed.json"), "w", encoding="utf-8") as f:
        json.dump(info, f, indent=2)
    out = os.path.join(req["dirs"]["out"], "install.json")
    os.makedirs(req["dirs"]["out"], exist_ok=True)
    with open(out, "w", encoding="utf-8") as f:
        json.dump(info, f, indent=2)
    hx.write_response(outputs=[{"name": "report", "path": out, "kind": "data/json"}], versions=hx.versions([]), warnings=warnings)


if __name__ == "__main__":
    main()
