"""Shared install helper for the 3D generator engines (WP5): hunyuan3d21, sf3d, spar3d, candidates/*.

Stdlib only: it runs in the daemon's Python inside an install job (docs/image-3d-harness.md §11), as
``install.py <request.json>``. Each engine's install.py builds an ``Installer`` and calls, in order:

* ``require_*``      preconditions that fail visibly with exactly what is missing (token, licence, MSVC)
* ``clone``          pinned git checkout of the upstream repo into <install_dir>\\src
* ``uv_sync``        ``uv sync --frozen`` of the engine's pyproject/uv.lock into <install_dir>\\venv
* ``fetch_weights``  every file of the engine's ``weights.json`` into <models_dir>, sha256-verified, then renamed
* ``finish``         writes <install_dir>\\installed.json (python path, lock_sha256, commits, wheels, weights)

Nothing is written into the runner checkout (the engine dir is only read). Weights land under
``C:\\harness\\models\\<engine>\\…``; Hugging Face caches (dinov2 etc.) under ``models\\hf``.
"""
import hashlib
import json
import os
import shutil
import subprocess
import sys
import time
import urllib.error
import urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, "..", "..", "_common"))
import hx  # noqa: E402

IS_WINDOWS = os.name == "nt"
CHUNK = 8 * 1024 * 1024


class InstallError(Exception):
    def __init__(self, code, msg, detail=None):
        super().__init__(msg)
        self.code, self.msg, self.detail = code, msg, detail


def sha256_file(path):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for b in iter(lambda: f.read(CHUNK), b""):
            h.update(b)
    return h.hexdigest()


def git_blob_sha1(path):
    """The git object id of a file (what the HF tree API reports as ``oid`` for non-LFS files)."""
    size = os.path.getsize(path)
    h = hashlib.sha1(b"blob %d\0" % size)
    with open(path, "rb") as f:
        for b in iter(lambda: f.read(CHUNK), b""):
            h.update(b)
    return h.hexdigest()


class Installer:
    def __init__(self, engine_id, req=None):
        self.req = req or hx.read_request()
        p = self.req.get("params") or {}
        missing = [k for k in ("root", "install_dir", "engine_dir", "models_dir") if not p.get(k)]
        if missing:
            hx.fail("bad_input", "install request lacks params %s" % ", ".join(missing))
        self.engine_id = engine_id
        self.params = p
        self.root = p["root"]
        self.install_dir = p["install_dir"]
        self.engine_dir = p["engine_dir"]
        self.models_dir = p["models_dir"]
        self.log_path = os.path.join(self.req["dirs"]["out"], "install.log")
        os.makedirs(self.install_dir, exist_ok=True)
        os.makedirs(self.req["dirs"]["out"], exist_ok=True)
        self.info = {"engine": engine_id, "installed_at": None, "python": None, "lock_sha256": None,
                     "src": None, "wheels": [], "weights": [], "warnings": []}
        self.uv = os.path.join(self.root, "bin", "uv.exe" if IS_WINDOWS else "uv")
        if not os.path.isfile(self.uv):
            self.uv = shutil.which("uv") or self.uv
        self.env = dict(os.environ)
        self.env.update({
            "UV_PYTHON_INSTALL_DIR": os.path.join(self.root, "python"),
            "UV_CACHE_DIR": os.path.join(self.root, "cache", "uv"),
            "UV_PYTHON_PREFERENCE": "only-managed",
            "UV_LINK_MODE": "hardlink" if IS_WINDOWS else "copy",
            "HF_HOME": os.path.join(self.models_dir, "hf"),
            "PYTHONNOUSERSITE": "1",
        })
        self.env.pop("HF_HUB_OFFLINE", None)
        self.env.pop("VIRTUAL_ENV", None)
        self._log("install %s: %s" % (engine_id, json.dumps(p)))

    # ---------- logging / progress ----------
    def _log(self, msg):
        line = "%s %s" % (time.strftime("%Y-%m-%d %H:%M:%S"), msg)
        print(line, flush=True)
        with open(self.log_path, "a", encoding="utf-8") as f:
            f.write(line + "\n")

    def progress(self, frac, msg):
        self._log(msg)
        hx.progress(frac, msg)

    def fail(self, code, msg, detail=None):
        self._log("FAILED %s: %s" % (code, msg))
        hx.fail(code, msg, detail)

    # ---------- preconditions ----------
    def hf_token(self):
        p = os.path.join(self.root, "secrets", "hf_token")
        if os.path.isfile(p):
            with open(p, "r", encoding="utf-8") as f:
                tok = f.read().strip()
            return tok or None
        return None

    def require_hf_access(self, repo, licence_url):
        """Gated HF repo: needs Devon's licence acceptance AND a read token. Checks both, reports which."""
        tok = self.hf_token()
        missing = []
        if not tok:
            missing.append("a Hugging Face read token at %s (one line, nothing else)" %
                           os.path.join(self.root, "secrets", "hf_token"))
        else:
            code = self._hf_probe(repo, tok)
            if code in (401, 403):
                missing.append("licence acceptance for %s on Hugging Face by the token's account (%s; HTTP %d)" %
                               (repo, licence_url, code))
            elif code != 200:
                missing.append("Hugging Face access check for %s returned HTTP %s" % (repo, code))
        return missing

    def _hf_probe(self, repo, tok):
        req = urllib.request.Request("https://huggingface.co/api/models/%s/tree/main" % repo,
                                     headers={"Authorization": "Bearer " + tok})
        try:
            with urllib.request.urlopen(req, timeout=30) as r:
                return r.status
        except urllib.error.HTTPError as e:
            return e.code
        except OSError as e:
            return "network error: %s" % e

    def msvc_available(self):
        """True when a C++ compiler for building CPython extensions is present (cl.exe via vswhere)."""
        if not IS_WINDOWS:
            return shutil.which("c++") is not None
        if shutil.which("cl"):
            return True
        vswhere = os.path.join(os.environ.get("ProgramFiles(x86)", r"C:\Program Files (x86)"),
                               "Microsoft Visual Studio", "Installer", "vswhere.exe")
        if not os.path.isfile(vswhere):
            return False
        try:
            out = subprocess.run([vswhere, "-latest", "-products", "*", "-requires",
                                  "Microsoft.VisualStudio.Component.VC.Tools.x86.x64", "-property", "installationPath"],
                                 capture_output=True, text=True, timeout=60).stdout.strip()
        except OSError:
            return False
        return bool(out)

    # ---------- steps ----------
    def run(self, argv, cwd=None, timeout=7200):
        self._log("$ " + " ".join(argv))
        p = subprocess.run(argv, cwd=cwd, env=self.env, capture_output=True, text=True,
                           encoding="utf-8", errors="replace", timeout=timeout)
        out = (p.stdout or "") + (p.stderr or "")
        with open(self.log_path, "a", encoding="utf-8") as f:
            f.write(out[-20000:] + "\n")
        if p.returncode != 0:
            raise InstallError("engine_error", "%s exited %d" % (os.path.basename(argv[0]), p.returncode),
                               out[-4000:])
        return out

    def clone(self, repo, commit, dest=None):
        dest = dest or os.path.join(self.install_dir, "src")
        git = shutil.which("git") or "git"
        if os.path.isdir(os.path.join(dest, ".git")):
            head = self.run([git, "-C", dest, "rev-parse", "HEAD"]).strip().splitlines()[-1]
            if head == commit:
                self._log("src already at %s" % commit)
                self.info["src"] = {"repo": repo, "commit": commit, "path": dest}
                return dest
            self.run([git, "-C", dest, "fetch", "--quiet", "origin"])
        else:
            if os.path.exists(dest):
                shutil.rmtree(dest)
            self.run([git, "-c", "core.longpaths=true", "clone", "--quiet", "--no-checkout", repo, dest])
        self.run([git, "-C", dest, "-c", "advice.detachedHead=false", "checkout", "--quiet", "--force", commit])
        head = self.run([git, "-C", dest, "rev-parse", "HEAD"]).strip().splitlines()[-1]
        if head != commit:
            raise InstallError("engine_error", "checkout of %s gave %s, wanted %s" % (repo, head, commit))
        self.info["src"] = {"repo": repo, "commit": commit, "path": dest}
        return dest

    def venv_python(self):
        v = os.path.join(self.install_dir, "venv")
        return os.path.join(v, "Scripts", "python.exe") if IS_WINDOWS else os.path.join(v, "bin", "python")

    def uv_sync(self, python, extra_args=()):
        lock = os.path.join(self.engine_dir, "uv.lock")
        if not os.path.isfile(lock):
            raise InstallError("engine_error", "no uv.lock in %s" % self.engine_dir)
        env_dir = os.path.join(self.install_dir, "venv")
        self.env["UV_PROJECT_ENVIRONMENT"] = env_dir
        self.run([self.uv, "python", "install", python])
        self.run([self.uv, "sync", "--frozen", "--no-install-project", "--project", self.engine_dir,
                  "--python", python] + list(extra_args), timeout=5400)
        py = self.venv_python()
        if not os.path.isfile(py):
            raise InstallError("engine_error", "uv sync finished but %s is missing" % py)
        self.info["python"] = py
        self.info["lock_sha256"] = sha256_file(lock)
        self.info["wheels"] = self.locked_url_wheels(lock)
        return py

    @staticmethod
    def locked_url_wheels(lock):
        """Direct-URL wheels pinned in uv.lock (prebuilt CUDA/C++ extensions), with their sha256."""
        out, cur = [], None
        with open(lock, "r", encoding="utf-8") as f:
            for line in f:
                s = line.strip()
                if s.startswith("name = "):
                    cur = s.split("=", 1)[1].strip().strip('"')
                if s.startswith("wheels = [") or s.startswith("{ url = "):
                    pass
                if "url = \"" in s and ".whl" in s and "hash = \"sha256:" in s and "files.pythonhosted" not in s \
                        and "download.pytorch.org" not in s:
                    url = s.split("url = \"", 1)[1].split("\"", 1)[0]
                    sha = s.split("hash = \"sha256:", 1)[1].split("\"", 1)[0]
                    out.append({"package": cur, "url": url, "sha256": sha})
        return out

    def weights_doc(self):
        p = os.path.join(self.engine_dir, "weights.json")
        with open(p, "r", encoding="utf-8") as f:
            return json.load(f)

    def fetch_weights(self, ids=None, token=None, frac=(0.5, 0.95)):
        """Download every file of the selected weights.json models (all when ids is None)."""
        doc = self.weights_doc()
        models = [m for m in doc["models"] if ids is None or m["id"] in ids]
        files = [(m, f) for m in models for f in m["files"]]
        total = sum(f.get("size") or 0 for _, f in files) or 1
        done = 0
        for m, f in files:
            dest = os.path.join(self.models_dir, *f["file"].split("/"))
            self.download(f["url"], dest, f.get("sha256"), f.get("size"), f.get("git_sha1"), token=token,
                          frac=(frac[0] + (frac[1] - frac[0]) * done / total,
                                frac[0] + (frac[1] - frac[0]) * (done + (f.get("size") or 0)) / total))
            done += f.get("size") or 0
            self.info["weights"].append({"model": m["id"], "file": dest, "sha256": f.get("sha256"),
                                         "bytes": os.path.getsize(dest)})
        return [os.path.join(self.models_dir, *f["file"].split("/")) for _, f in files]

    def download(self, url, dest, sha256=None, size=None, git_sha1=None, token=None, frac=(0.0, 1.0)):
        """Resumable download to <dest>.part; verify size + sha256 (or git blob sha1), then rename."""
        if os.path.isfile(dest) and (size is None or os.path.getsize(dest) == size):
            if self._verify(dest, sha256, git_sha1, quick=True):
                self._log("have %s" % dest)
                return dest
        os.makedirs(os.path.dirname(dest), exist_ok=True)
        part = dest + ".part"
        for attempt in range(1, 6):
            have = os.path.getsize(part) if os.path.isfile(part) else 0
            if size is not None and have > size:
                os.remove(part)
                have = 0
            if size is not None and have == size:
                break
            headers = {"User-Agent": "casa-harness-install/1"}
            if token and "huggingface.co" in url:
                headers["Authorization"] = "Bearer " + token
            if have:
                headers["Range"] = "bytes=%d-" % have
            try:
                r = urllib.request.urlopen(urllib.request.Request(url, headers=headers), timeout=60)
                mode = "ab" if (have and r.status == 206) else "wb"
                if mode == "wb":
                    have = 0
                last = time.time()
                with r, open(part, mode) as f:
                    while True:
                        b = r.read(CHUNK)
                        if not b:
                            break
                        f.write(b)
                        have += len(b)
                        if time.time() - last > 15:
                            last = time.time()
                            pct = have / size if size else 0
                            hx.progress(frac[0] + (frac[1] - frac[0]) * pct,
                                        "downloading %s %.0f%%" % (os.path.basename(dest), 100 * pct))
                if size is None or have == size:
                    break
            except urllib.error.HTTPError as e:
                if e.code in (401, 403):
                    raise InstallError("model_missing", "HTTP %d for %s: gated or no access (Devon's step)" % (e.code, url))
                if e.code == 416:
                    break
                self._log("download attempt %d of %s: HTTP %d" % (attempt, url, e.code))
            except OSError as e:
                self._log("download attempt %d of %s: %s" % (attempt, url, e))
            time.sleep(min(60, 5 * attempt))
        got = os.path.getsize(part) if os.path.isfile(part) else 0
        if size is not None and got != size:
            raise InstallError("model_missing", "download of %s incomplete: %d of %d bytes" % (url, got, size))
        if not self._verify(part, sha256, git_sha1):
            os.remove(part)
            raise InstallError("model_missing", "checksum mismatch for %s (file discarded)" % url)
        os.replace(part, dest)
        self._log("got %s (%d bytes)" % (dest, os.path.getsize(dest)))
        return dest

    def _verify(self, path, sha256, git_sha1, quick=False):
        if sha256:
            marker = path + ".sha256"
            if quick and os.path.isfile(marker):
                with open(marker) as f:
                    if f.read().strip() == "%s %d %d" % (sha256, os.path.getsize(path), os.stat(path).st_mtime_ns):
                        return True
            ok = sha256_file(path) == sha256
            if ok and path.endswith(".part") is False:
                with open(marker, "w") as f:
                    f.write("%s %d %d" % (sha256, os.path.getsize(path), os.stat(path).st_mtime_ns))
            return ok
        if git_sha1:
            return git_blob_sha1(path) == git_sha1
        return True

    def smoke(self, python, code, timeout=600):
        """Run a short import check inside the new venv (offline, CPU-visible GPU)."""
        env = dict(self.env, HF_HUB_OFFLINE="1")
        self._log("smoke: %s" % code.replace("\n", "; ")[:300])
        p = subprocess.run([python, "-I", "-c", code], env=env, capture_output=True, text=True,
                           encoding="utf-8", errors="replace", timeout=timeout)
        out = (p.stdout or "") + (p.stderr or "")
        with open(self.log_path, "a", encoding="utf-8") as f:
            f.write(out[-8000:] + "\n")
        if p.returncode != 0:
            raise InstallError("engine_error", "import smoke test failed", out[-3000:])
        return out

    def finish(self, version, extra=None):
        self.info.update(version=version, installed_at=time.strftime("%Y-%m-%dT%H:%M:%S%z"))
        if extra:
            self.info.update(extra)
        p = os.path.join(self.install_dir, "installed.json")
        with open(p + ".part", "w", encoding="utf-8") as f:
            json.dump(self.info, f, indent=2)
        os.replace(p + ".part", p)
        self._log("wrote %s" % p)
        hx.write_response(outputs=[{"name": "log", "path": self.log_path, "kind": "text"}],
                          versions=hx.versions([]), warnings=self.info["warnings"],
                          metrics={"installed": {k: self.info[k] for k in ("python", "lock_sha256")}})


def main(engine_id, body):
    """Wrap an engine's install body(inst) with visible failure reporting."""
    inst = Installer(engine_id)
    try:
        body(inst)
    except InstallError as e:
        inst.fail(e.code, e.msg, e.detail)
    except subprocess.TimeoutExpired as e:
        inst.fail("engine_error", "install command timed out: %s" % (e.cmd,))
    except Exception as e:  # noqa: BLE001 - every failure must reach response.json
        import traceback
        inst.fail("engine_error", "%s: %s" % (type(e).__name__, e), traceback.format_exc()[-3000:])
