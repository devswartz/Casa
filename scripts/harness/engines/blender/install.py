"""Install hook for the blender engine (docs/image-3d-harness.md §2.4, §11).

harnessd runs it with its own Python inside an install job: ``install.py <request.json>``. Params from the
daemon: root, install_dir, engine_dir, models_dir. Optional (dev boxes / offline): ``url`` + ``sha256``
(another build, e.g. the Linux tarball), ``archive`` (a local file instead of downloading), ``mirrors``.

Steps: download engine.json's pinned zip (blender-5.2.1-windows-x64.zip) to <install_dir>, sha256-verify it
before use (a mismatch deletes the file and fails), unpack it with tar.exe (Windows' bsdtar reads zip; no
7-Zip, no admin) into <install_dir>, check ``blender --version``, and write <install_dir>/installed.json
(blender path, lock_sha256 = the archive sha256). The daemon then runs the engine's health op.
download.blender.org sits behind Cloudflare, which refuses some clients: the same file is tried from the
official mirrors, and the sha256 decides, never the server.
"""
import hashlib
import json
import os
import shutil
import subprocess
import sys
import time
import urllib.request

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "_common"))
import hx  # noqa: E402

WIN = os.name == "nt"
MIRRORS = ["https://download.blender.org/release/", "https://mirror.clarkson.edu/blender/release/",
           "https://ftp.nluug.nl/pub/graphics/blender/release/"]


def sha256(path):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for b in iter(lambda: f.read(1 << 20), b""):
            h.update(b)
    return h.hexdigest()


def candidates(url, mirrors):
    out = [url]
    key = "/release/"
    if key in url:
        tail = url.split(key, 1)[1]
        out += [m.rstrip("/") + "/" + tail for m in mirrors]
    return list(dict.fromkeys(out))


def download(urls, dst, want):
    errors = []
    for i, u in enumerate(urls):
        part = dst + ".part"
        try:
            hx.progress(0.05 + 0.02 * i, "downloading %s" % u)
            rq = urllib.request.Request(u, headers={"User-Agent": "casa-harness-install/1.0"})
            with urllib.request.urlopen(rq, timeout=60) as r, open(part, "wb") as f:
                total = int(r.headers.get("Content-Length") or 0)
                got, last = 0, 0.0
                while True:
                    b = r.read(1 << 20)
                    if not b:
                        break
                    f.write(b)
                    got += len(b)
                    if total and got / total - last > 0.05:
                        last = got / total
                        hx.progress(0.1 + 0.6 * last, "downloaded %d / %d MB" % (got >> 20, total >> 20))
            have = sha256(part)
            if have != want:
                os.remove(part)
                errors.append("%s: sha256 %s != pinned %s" % (u, have, want))
                continue
            os.replace(part, dst)
            return u
        except Exception as e:  # noqa: BLE001 - try the next mirror, report all
            errors.append("%s: %s" % (u, e))
            if os.path.exists(part):
                os.remove(part)
    hx.fail("engine_error", "could not download a verified Blender archive", errors)


def tar_exe():
    if WIN:
        t = os.path.join(os.environ.get("SystemRoot", r"C:\Windows"), "System32", "tar.exe")
        if os.path.isfile(t):
            return t
    t = shutil.which("tar")
    if not t:
        hx.fail("engine_error", "tar not found (Windows 10+ ships System32\\tar.exe)")
    return t


def main():
    req = hx.read_request()
    p = req["params"]
    inst = p["install_dir"]
    engine_dir = p.get("engine_dir") or os.path.dirname(os.path.abspath(__file__))
    with open(os.path.join(engine_dir, "engine.json"), encoding="utf-8") as f:
        eng = json.load(f)
    url, want = p.get("url") or eng["source"]["url"], (p.get("sha256") or eng["source"]["sha256"]).lower()
    os.makedirs(inst, exist_ok=True)
    name = os.path.basename(url)
    archive = os.path.join(inst, name)
    t0 = time.time()
    src = None
    if p.get("archive"):
        if sha256(p["archive"]) != want:
            hx.fail("bad_input", "archive %s does not match sha256 %s" % (p["archive"], want))
        archive, src = p["archive"], "local file"
    elif os.path.isfile(archive) and sha256(archive) == want:
        src = "cached"
    else:
        src = download(candidates(url, p.get("mirrors") or MIRRORS), archive, want)
    hx.progress(0.75, "unpacking %s" % name)
    top = name
    for ext in (".zip", ".tar.xz", ".tar.gz"):
        if top.endswith(ext):
            top = top[:-len(ext)]
    dest = os.path.join(inst, top)
    if os.path.isdir(dest):
        shutil.rmtree(dest)
    r = subprocess.run([tar_exe(), "-xf", archive, "-C", inst], capture_output=True, text=True)
    if r.returncode != 0 or not os.path.isdir(dest):
        hx.fail("engine_error", "unpacking %s failed (exit %d)" % (name, r.returncode), (r.stderr or "")[-2000:])
    blender = os.path.join(dest, "blender.exe" if WIN else "blender")
    if not os.path.isfile(blender):
        hx.fail("engine_error", "no %s after unpacking" % blender)
    v = subprocess.run([blender, "-b", "--factory-startup", "--version"], capture_output=True, text=True, timeout=120)
    first = (v.stdout or "").strip().splitlines()[:1]
    if v.returncode != 0 or not first or not first[0].startswith("Blender "):
        hx.fail("engine_error", "blender --version failed (exit %d)" % v.returncode, (v.stderr or v.stdout or "")[-2000:])
    if p.get("delete_archive", True) and not p.get("archive"):
        os.remove(archive)
    info = {"engine": "blender", "version": eng["version"], "blender": blender, "python": None,
            "lock_sha256": want, "source": {"url": url, "from": src}, "blender_version": first[0],
            "installed_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()), "seconds": round(time.time() - t0, 1)}
    tmp = os.path.join(inst, "installed.json.part")
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(info, f, indent=2)
    os.replace(tmp, os.path.join(inst, "installed.json"))
    log = os.path.join(req["dirs"]["out"], "install.json")
    with open(log, "w", encoding="utf-8") as f:
        json.dump(info, f, indent=2)
    hx.progress(1.0, first[0])
    hx.write_response(outputs=[{"name": "log", "path": log, "kind": "data/json"}],
                      metrics={"seconds": {"run": info["seconds"]}}, versions={"blender": first[0]})


if __name__ == "__main__":
    main()
