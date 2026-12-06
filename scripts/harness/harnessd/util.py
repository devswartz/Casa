"""Small shared helpers: time stamps, ids, atomic JSON, sha256, safe paths."""
import datetime as _dt
import hashlib
import json
import os
import re
import secrets
import shutil
import tempfile

IS_WINDOWS = os.name == "nt"

JOB_ID_RE = re.compile(r"^hj_[0-9]{8}_[0-9]{6}_[0-9a-f]{6}$")
UPLOAD_ID_RE = re.compile(r"^up_[0-9a-f]{16}$")
ASSET_ID_RE = re.compile(r"^as_(mesh|texture|material|hdri|image|blend|cadquery|preset)_[a-z0-9-]+_[0-9a-f]{6}$")
ENGINE_ID_RE = re.compile(r"^[a-z][a-z0-9_]*(/[a-z0-9_]+)?$")
OP_RE = re.compile(r"^[a-z][a-z0-9_]*$")
NAME_RE = re.compile(r"^[A-Za-z0-9_.-]+$")
OWNER_RE = re.compile(r"^(runner:[a-z0-9_-]+/[0-9a-f]{8}|admin)$")
HOLDER_RE = re.compile(r"^imagegen:.+$")
SHA_RE = re.compile(r"^[0-9a-f]{64}$")


class ApiError(Exception):
    """An error with an HTTP status and an api.schema error_response code."""

    def __init__(self, status, error, reason, **extra):
        super().__init__(reason)
        self.status, self.error, self.reason, self.extra = status, error, reason, extra

    def body(self):
        b = {"error": self.error, "reason": self.reason}
        b.update(self.extra)
        return b


def now_iso(t=None):
    d = _dt.datetime.fromtimestamp(t if t is not None else _dt.datetime.now().timestamp()).astimezone()
    return d.isoformat(timespec="seconds")


def parse_iso(s):
    return _dt.datetime.fromisoformat(s).timestamp() if s else None


def hhmm(t):
    return _dt.datetime.fromtimestamp(t).strftime("%H:%M")


def new_job_id():
    return "hj_%s_%s" % (_dt.datetime.now().strftime("%Y%m%d_%H%M%S"), secrets.token_hex(3))


def write_json_atomic(path, doc):
    d = os.path.dirname(path)
    os.makedirs(d, exist_ok=True)
    fd, tmp = tempfile.mkstemp(prefix=".tmp-", suffix=".part", dir=d)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            json.dump(doc, f, indent=1, ensure_ascii=False)
            f.flush()
            os.fsync(f.fileno())
        _replace(tmp, path)
    except BaseException:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise


def _replace(src, dst):
    # Windows: os.replace can fail with a sharing violation while a reader has
    # the target open; retry briefly.
    for i in range(20):
        try:
            os.replace(src, dst)
            return
        except PermissionError:
            if not IS_WINDOWS or i == 19:
                raise
            import time
            time.sleep(0.05)


def read_json(path, default=None):
    try:
        with open(path, "r", encoding="utf-8") as f:
            return json.load(f)
    except FileNotFoundError:
        return default


def sha256_file(path, bufsize=1 << 20):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        while True:
            b = f.read(bufsize)
            if not b:
                break
            h.update(b)
    return h.hexdigest()


_REL_BAD = re.compile(r"(^[/\\])|(^[A-Za-z]:)|(:)|((^|[/\\])\.\.([/\\]|$))")


def check_relpath(rel):
    """The schema's relpath rule: no leading slash, drive letter, ADS colon or '..'."""
    if not isinstance(rel, str) or not rel or _REL_BAD.search(rel) or "\x00" in rel:
        raise ApiError(400, "invalid", "path %r must be relative to the job root, without '..', drive letters or ':'" % (rel,))
    return rel


def safe_join(root, rel):
    """Join a checked relative path to root and re-check the real path stays inside root."""
    check_relpath(rel)
    root_real = os.path.realpath(root)
    p = os.path.realpath(os.path.join(root_real, *re.split(r"[/\\]+", rel)))
    if p != root_real and not p.startswith(root_real + os.sep):
        raise ApiError(400, "invalid", "path %r escapes the job root" % (rel,))
    return p


def relposix(path, root):
    return os.path.relpath(path, root).replace(os.sep, "/")


def link_or_copy(src, dst):
    os.makedirs(os.path.dirname(dst), exist_ok=True)
    if os.path.exists(dst):
        os.unlink(dst)
    try:
        os.link(src, dst)
    except OSError:
        shutil.copy2(src, dst)


def tail_lines(path, n):
    try:
        with open(path, "rb") as f:
            f.seek(0, 2)
            size = f.tell()
            f.seek(max(0, size - 256 * 1024))
            data = f.read().decode("utf-8", "replace")
    except FileNotFoundError:
        return []
    lines = data.splitlines()
    return [l[:2000] for l in lines[-n:]]


KIND_BY_EXT = {".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp",
               ".exr": "image/exr", ".glb": "mesh/glb", ".gltf": "mesh/gltf", ".obj": "mesh/obj",
               ".stl": "mesh/stl", ".ply": "mesh/ply", ".3mf": "mesh/3mf", ".step": "cad/step", ".stp": "cad/step",
               ".blend": "blend", ".json": "json", ".txt": "text", ".py": "script/python", ".mp4": "video/mp4",
               ".hdr": "image/hdr"}


def kind_for(path):
    return KIND_BY_EXT.get(os.path.splitext(path)[1].lower(), "file")


def dir_size(path):
    total = 0
    for dp, _dn, fns in os.walk(path):
        for fn in fns:
            try:
                total += os.lstat(os.path.join(dp, fn)).st_size
            except OSError:
                pass
    return total
