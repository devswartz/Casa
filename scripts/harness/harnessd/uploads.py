"""Chunked uploads (§10.1): POST /v1/uploads -> PUT parts at offsets -> finish with
the whole-file sha256. A finished upload is consumed by exactly one job input."""
import base64
import hashlib
import os
import secrets
import shutil
import threading
import time

from . import util
from .util import ApiError


class Uploads:
    def __init__(self, cfg):
        self.cfg = cfg
        self.dir = os.path.join(cfg.tmp_dir, "uploads")
        os.makedirs(self.dir, exist_ok=True)
        self.lock = threading.Lock()

    def _meta_path(self, u):
        return os.path.join(self.dir, u + ".json")

    def _data_path(self, u):
        return os.path.join(self.dir, u + ".part")

    def _meta(self, u):
        if not util.UPLOAD_ID_RE.match(u or ""):
            raise ApiError(400, "invalid", "bad upload id %r" % (u,))
        m = util.read_json(self._meta_path(u))
        if m is None:
            raise ApiError(404, "not_found", "no upload %s (expired after %d min idle, consumed, or never made)"
                           % (u, self.cfg["upload_idle_s"] // 60))
        return m

    def create(self, body):
        name = body.get("name")
        size = body.get("bytes")
        owner = body.get("owner") or "admin"
        if not isinstance(name, str) or not name or not util.NAME_RE.match(name):
            raise ApiError(400, "invalid", "upload name must match [A-Za-z0-9_.-]+")
        if not isinstance(size, int) or size < 1:
            raise ApiError(400, "invalid", "bytes must be a positive integer")
        if size > self.cfg["max_upload_bytes"]:
            raise ApiError(413, "too_large", "%d bytes is over the %d byte upload limit" % (size, self.cfg["max_upload_bytes"]))
        with self.lock:
            self.sweep()
            runner = owner.split("/")[0]
            if self._open_runner(runner) >= self.cfg["max_open_uploads"]:
                raise ApiError(429, "busy", "%s already has %d open uploads" % (runner, self.cfg["max_open_uploads"]))
            u = "up_" + secrets.token_hex(8)
            open(self._data_path(u), "wb").close()
            util.write_json_atomic(self._meta_path(u), {"id": u, "name": name, "bytes": size, "owner": owner,
                                                        "received": 0, "finished": False, "sha256": None,
                                                        "touched": time.time()})
        return {"upload": u, "chunk_bytes": self.cfg["chunk_bytes"]}

    def _open_runner(self, runner):
        n = 0
        for fn in os.listdir(self.dir):
            if fn.endswith(".json"):
                m = util.read_json(os.path.join(self.dir, fn)) or {}
                if not m.get("finished") and (m.get("owner") or "admin").split("/")[0] == runner:
                    n += 1
        return n

    def put(self, u, offset, data):
        if len(data) > self.cfg["chunk_bytes"]:
            raise ApiError(413, "too_large", "a part is at most %d bytes" % self.cfg["chunk_bytes"])
        with self.lock:
            m = self._meta(u)
            if m["finished"]:
                raise ApiError(400, "invalid", "upload %s is already finished" % u)
            if offset is None or offset < 0 or offset > m["received"]:
                raise ApiError(400, "invalid", "offset must be <= %d (bytes received so far)" % m["received"])
            if offset + len(data) > m["bytes"]:
                raise ApiError(400, "invalid", "part ends at %d, past the declared %d bytes" % (offset + len(data), m["bytes"]))
            with open(self._data_path(u), "r+b") as f:
                f.truncate(offset)
                f.seek(offset)
                f.write(data)
            m["received"] = offset + len(data)
            m["touched"] = time.time()
            util.write_json_atomic(self._meta_path(u), m)
        return {"upload": u, "received": m["received"], "sha256": hashlib.sha256(data).hexdigest()}

    @staticmethod
    def decode_body(raw, content_type):
        if (content_type or "").startswith("application/json"):
            import json
            try:
                return base64.b64decode(json.loads(raw)["b64"], validate=True)
            except (ValueError, KeyError, TypeError):
                raise ApiError(400, "invalid", "JSON part body must be {\"b64\": \"...\"}")
        return raw

    def finish(self, u, sha):
        if not isinstance(sha, str) or not util.SHA_RE.match(sha):
            raise ApiError(400, "invalid", "sha256 must be 64 lowercase hex chars")
        with self.lock:
            m = self._meta(u)
            if m["finished"]:
                if m["sha256"] == sha:
                    return self._view(m)
                raise ApiError(409, "checksum_mismatch", "upload %s finished with a different sha256" % u)
            if m["received"] != m["bytes"]:
                raise ApiError(400, "invalid", "upload %s has %d of %d bytes" % (u, m["received"], m["bytes"]))
            got = util.sha256_file(self._data_path(u))
            if got != sha:
                self._drop(u)
                raise ApiError(409, "checksum_mismatch", "upload %s: sha256 %s != declared %s; the transfer must restart"
                               % (u, got, sha))
            m.update(finished=True, sha256=got, touched=time.time())
            util.write_json_atomic(self._meta_path(u), m)
            return self._view(m)

    @staticmethod
    def _view(m):
        return {"upload": m["id"], "name": m["name"], "bytes": m["bytes"], "sha256": m["sha256"], "finished": m["finished"]}

    def peek(self, u):
        m = self._meta(u)
        if not m["finished"]:
            raise ApiError(400, "invalid", "upload %s is not finished" % u)
        return m

    def consume(self, u, dest):
        """Move a finished upload to dest (a job input). Returns its meta."""
        with self.lock:
            m = self.peek(u)
            os.makedirs(os.path.dirname(dest), exist_ok=True)
            shutil.move(self._data_path(u), dest)
            os.unlink(self._meta_path(u))
            return m

    def _drop(self, u):
        for p in (self._data_path(u), self._meta_path(u)):
            try:
                os.unlink(p)
            except FileNotFoundError:
                pass

    def sweep(self):
        """Expire uploads idle for upload_idle_s (finished ones too: they wait for a job)."""
        now = time.time()
        for fn in os.listdir(self.dir):
            if fn.endswith(".json"):
                m = util.read_json(os.path.join(self.dir, fn)) or {}
                if now - m.get("touched", 0) > self.cfg["upload_idle_s"]:
                    self._drop(fn[:-5])

    def open_count(self):
        return sum(1 for fn in os.listdir(self.dir) if fn.endswith(".json"))
