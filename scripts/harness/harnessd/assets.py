"""Harness asset store (§9): <root>/assets/<id>/r<rev>/<files> + asset.json, indexed in SQLite."""
import json
import os
import re
import secrets
import shutil
import sqlite3
import threading

from . import util
from .util import ApiError

KINDS = ("mesh", "texture", "material", "hdri", "image", "blend", "cadquery", "preset")


def _slug(title):
    s = re.sub(r"[^a-z0-9]+", "-", title.lower()).strip("-")
    return (s or "asset")[:40].strip("-") or "asset"


def rmtree(path):
    def onexc(func, p, _exc):
        os.chmod(p, 0o700)
        func(p)
    if os.path.exists(path):
        shutil.rmtree(path, onexc=onexc)


class Assets:
    def __init__(self, cfg, db_path, hashcache):
        self.cfg = cfg
        self.dir = cfg.assets_dir
        self.db_path = db_path
        self.hc = hashcache
        self.lock = threading.Lock()
        with self._conn() as c:
            c.execute("CREATE TABLE IF NOT EXISTS assets (id TEXT PRIMARY KEY, kind TEXT, title TEXT, tags TEXT, "
                      "source_job TEXT, created_at TEXT, doc TEXT)")

    def _conn(self):
        return sqlite3.connect(self.db_path, timeout=30)

    def _save(self, doc):
        util.write_json_atomic(os.path.join(self.dir, doc["id"], "asset.json"), doc)
        src_job = doc["source"].get("job")
        c = self._conn()
        try:
            with c:
                c.execute("INSERT OR REPLACE INTO assets VALUES (?,?,?,?,?,?,?)",
                          (doc["id"], doc["kind"], doc["title"], json.dumps(doc["tags"]), src_job, doc["created_at"],
                           json.dumps(doc)))
        finally:
            c.close()

    def get(self, aid):
        if not util.ASSET_ID_RE.match(aid or ""):
            raise ApiError(400, "invalid", "bad asset id %r" % (aid,))
        c = self._conn()
        try:
            row = c.execute("SELECT doc FROM assets WHERE id=?", (aid,)).fetchone()
        finally:
            c.close()
        if not row:
            raise ApiError(404, "not_found", "no asset %s" % aid)
        return json.loads(row[0])

    def list(self, kind=None, q=None):
        c = self._conn()
        try:
            rows = c.execute("SELECT doc FROM assets ORDER BY created_at DESC").fetchall()
        finally:
            c.close()
        out = []
        for (d,) in rows:
            doc = json.loads(d)
            if kind and doc["kind"] != kind:
                continue
            if q and q.lower() not in (doc["title"] + " " + " ".join(doc["tags"])).lower():
                continue
            out.append(doc)
        return out

    def counts(self):
        kinds = {}
        for a in self.list():
            kinds[a["kind"]] = kinds.get(a["kind"], 0) + 1
        return {"count": sum(kinds.values()), "kinds": kinds}

    def source_jobs(self):
        c = self._conn()
        try:
            return {r[0] for r in c.execute("SELECT source_job FROM assets WHERE source_job IS NOT NULL")}
        finally:
            c.close()

    def add(self, job_dir, job_id, body, created_by):
        """Copy a file (or every file of a directory) from a job into a new asset, or a new
        revision of body["id"]."""
        kind, title = body.get("kind"), body.get("title")
        rel = body.get("path")
        tags = body.get("tags") or []
        if kind not in KINDS:
            raise ApiError(400, "invalid", "kind must be one of %s" % ", ".join(KINDS))
        if not isinstance(title, str) or not title.strip():
            raise ApiError(400, "invalid", "title is required")
        if not isinstance(tags, list) or not all(isinstance(t, str) for t in tags):
            raise ApiError(400, "invalid", "tags must be a list of strings")
        src = util.safe_join(job_dir, rel)
        if not os.path.exists(src):
            raise ApiError(404, "not_found", "job %s has no %s" % (job_id, rel))
        manifest = os.path.join(job_dir, "manifest.json")
        msha = util.sha256_file(manifest) if os.path.isfile(manifest) else None
        if msha is None:
            raise ApiError(400, "invalid", "job %s has no manifest yet" % job_id)
        with self.lock:
            if body.get("id"):
                doc = self.get(body["id"])
                rev = doc["revision"] + 1
            else:
                aid = "as_%s_%s_%s" % (kind, _slug(title), secrets.token_hex(3))
                rev = 1
                doc = {"schema": "harness.asset/1", "id": aid, "kind": kind, "created_by": created_by, "revisions": []}
            dest = os.path.join(self.dir, doc["id"], "r%d" % rev)
            files = [src] if os.path.isfile(src) else [os.path.join(dp, f) for dp, _d, fs in os.walk(src) for f in fs]
            if not files:
                raise ApiError(400, "invalid", "%s holds no files" % rel)
            base = os.path.dirname(src) if os.path.isfile(src) else src
            refs = []
            for f in sorted(files):
                d = os.path.join(dest, os.path.relpath(f, base))
                os.makedirs(os.path.dirname(d), exist_ok=True)
                shutil.copy2(f, d)
                refs.append(self.hc.file_ref(d, dest))
            now = util.now_iso()
            doc.update(title=title, tags=tags, files=refs, revision=rev, created_at=now,
                       source={"job": job_id, "path": rel, "manifest_sha256": msha})
            doc["revisions"] = doc.get("revisions", []) + [{"revision": rev, "created_at": now}]
            self._save(doc)
            return doc

    def file_path(self, aid, name=None):
        doc = self.get(aid)
        root = os.path.join(self.dir, aid, "r%d" % doc["revision"])
        if name:
            return util.safe_join(root, name)
        return os.path.join(root, *doc["files"][0]["path"].split("/"))

    def remove(self, aid):
        self.get(aid)
        with self.lock:
            c = self._conn()
            try:
                with c:
                    c.execute("DELETE FROM assets WHERE id=?", (aid,))
            finally:
                c.close()
            rmtree(os.path.join(self.dir, aid))
        return {"removed": aid}
