"""sha256 cache keyed by (path, size, mtime_ns) in state/hashcache.sqlite (§5):
a 16 GB checkpoint is hashed once."""
import os
import sqlite3
import threading

from . import util


class HashCache:
    def __init__(self, path):
        self.path = path
        self._lock = threading.Lock()
        with self._conn() as c:
            c.execute("CREATE TABLE IF NOT EXISTS h (path TEXT PRIMARY KEY, size INTEGER, mtime_ns INTEGER, sha256 TEXT)")

    def _conn(self):
        return sqlite3.connect(self.path, timeout=30)

    def sha256(self, path):
        path = os.path.abspath(path)
        st = os.stat(path)
        key = os.path.normcase(path)
        with self._lock:
            c = self._conn()
            try:
                row = c.execute("SELECT size, mtime_ns, sha256 FROM h WHERE path=?", (key,)).fetchone()
            finally:
                c.close()
        if row and row[0] == st.st_size and row[1] == st.st_mtime_ns:
            return row[2]
        digest = util.sha256_file(path)
        with self._lock:
            c = self._conn()
            try:
                with c:
                    c.execute("INSERT OR REPLACE INTO h VALUES (?,?,?,?)", (key, st.st_size, st.st_mtime_ns, digest))
            finally:
                c.close()
        return digest

    def file_ref(self, path, root, kind=None):
        return {"path": util.relposix(path, root), "bytes": os.path.getsize(path), "sha256": self.sha256(path),
                "kind": kind or util.kind_for(path)}
