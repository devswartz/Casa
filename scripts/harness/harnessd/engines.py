"""Engine registry (§2): engines/<id>/engine.json from the checkout plus what
is really installed under <root>/engines/<id>/installed.json."""
import glob
import json
import os
import sys

from . import util


class Engine:
    def __init__(self, reg, doc, src_dir):
        self.reg = reg
        self.doc = doc
        self.id = doc["id"]
        self.src_dir = src_dir
        self.install_dir = os.path.join(reg.cfg.engines_dir, *self.id.split("/"))

    @property
    def kind(self):
        return self.doc["runtime"]["kind"]

    def op(self, name):
        return self.doc["ops"].get(name)

    def installed_info(self):
        return util.read_json(os.path.join(self.install_dir, "installed.json"))

    def lock_sha256(self):
        lock = self.doc["runtime"].get("lock")
        p = os.path.join(self.src_dir, lock) if lock else None
        return util.sha256_file(p) if p and os.path.isfile(p) else None

    def status(self):
        """{installed, healthy, needs_install, health_error}. daemon-venv engines run in
        the daemon's own interpreter and need no install step."""
        info = self.installed_info()
        runtime_health = self.reg.health.get(self.id)
        if self.kind == "daemon-venv":
            installed, needs = True, False
        else:
            installed = info is not None
            lock = self.lock_sha256()
            needs = bool(installed and lock and info.get("lock_sha256") and info.get("lock_sha256") != lock)
        health = runtime_health or (info or {}).get("health")
        if not installed:
            healthy, err = False, "not installed (harnessctl install engine %s)" % self.id
        elif needs:
            healthy, err = False, "needs_install: engine lock changed since install"
        elif health is None:
            healthy = "health" not in self.doc
            err = None if healthy else "health not checked yet"
        else:
            healthy, err = bool(health.get("ok")), health.get("error")
        return {"installed": installed, "healthy": healthy, "needs_install": needs, "health_error": err,
                "health_checked": health is not None}

    def usable(self):
        """(ok, reason): installed, current, and not known to be unhealthy. An engine
        whose health was never checked is usable (its first step is the check)."""
        st = self.status()
        if not st["installed"] or st["needs_install"]:
            return False, st["health_error"]
        if st["health_checked"] and not st["healthy"]:
            return False, "unhealthy: %s" % st["health_error"]
        return True, None

    def argv(self, request_path, op_name):
        if op_name == "install":
            return [sys.executable, "-I", os.path.join(self.src_dir, "install.py"), request_path]
        info = self.installed_info() or {}
        if self.kind == "daemon-venv":
            python = sys.executable
        else:
            python = info.get("python") or os.path.join(
                self.install_dir, "venv", "Scripts" if util.IS_WINDOWS else "bin",
                "python.exe" if util.IS_WINDOWS else "python")
        subs = {"{python}": python, "{blender}": info.get("blender") or "blender",
                "{repo}": self.reg.cfg.repo_dir, "{request}": request_path}
        out = []
        for a in self.doc["entry"]["argv"]:
            had_repo = "{repo}" in a
            for k, v in subs.items():
                a = a.replace(k, v)
            if had_repo and not util.IS_WINDOWS:
                a = a.replace("\\", "/")
            out.append(a)
        return out

    def params_schema(self, op_name):
        rel = (self.op(op_name) or {}).get("params_schema")
        if not rel:
            return None
        return util.read_json(os.path.join(self.src_dir, *rel.split("/")))

    def degradation(self):
        """Optional backends (engine.json `backends`) vs the install-time probe record (installed.json
        `backends.<name>`). -> {"backends": {name: {status, reason, ...}}, "ops": {op: {fallback, reason}}}.
        Read live (not cached): a health probe_backends step rewrites the record without an install."""
        decl = self.doc.get("backends") or {}
        if not decl:
            return {"backends": {}, "ops": {}}
        info = self.installed_info()
        recs = (info or {}).get("backends") or {}
        backends, ops = {}, {}
        for name, d in decl.items():
            r = recs.get(name)
            if info is None:
                continue   # not installed: the engine itself is unavailable, said elsewhere
            if r is None:
                status = "unprobed"
                reason = ("%s not probed on this PC yet (re-install the engine, or run its health op with "
                          "params {\"probe_backends\": true})" % name)
                missing = []
            else:
                status = r.get("status") if r.get("status") in ("ok", "partial", "blocked") else "blocked"
                reason = r.get("reason")
                missing = sorted(r.get("missing_filters") or [])
            backends[name] = {"status": status, "reason": reason, "missing_filters": missing,
                              "blocked_plugins": [b.get("plugin") if isinstance(b, dict) else str(b)
                                                  for b in (r or {}).get("blocked_plugins") or []],
                              "probed_at": (r or {}).get("probed_at")}
            for op, od in (d.get("ops") or {}).items():
                need = od.get("filters") or []
                if status == "ok":
                    continue
                if status == "partial" and need and not set(need) & set(missing):
                    continue
                why = reason or "%s %s" % (name, status)
                if status == "partial" and need:
                    why = "%s; missing here: %s" % (why, ", ".join(sorted(set(need) & set(missing))))
                ops[op] = {"backend": name, "fallback": od["fallback"], "reason": why}
        return {"backends": backends, "ops": ops}

    def gpu_default(self):
        return any(o.get("gpu") for o in self.doc["ops"].values())


class Registry:
    def __init__(self, cfg):
        self.cfg = cfg
        self.health = {}     # engine id -> {"ok", "error", "at"} from runs in this daemon life
        self.engines = {}
        self.errors = {}
        self.reload()

    def reload(self):
        engines, errors = {}, {}
        for p in sorted(glob.glob(os.path.join(self.cfg.engines_src, "**", "engine.json"), recursive=True)):
            try:
                with open(p, "r", encoding="utf-8") as f:
                    doc = json.load(f)
                if doc.get("schema") != "harness.engine/1" or not util.ENGINE_ID_RE.match(doc.get("id", "")):
                    raise ValueError("not a harness.engine/1 document")
                if doc["id"] in (self.cfg["disabled_engines"] or []):
                    continue
                engines[doc["id"]] = Engine(self, doc, os.path.dirname(p))
            except (OSError, ValueError, KeyError) as e:
                errors[p] = str(e)
        self.engines, self.errors = engines, errors

    def get(self, eid):
        return self.engines.get(eid)

    def installed_ids(self):
        return sorted(e.id for e in self.engines.values() if e.status()["installed"])


class Models:
    """models.json + what exists under <root>/models."""

    def __init__(self, cfg):
        self.cfg = cfg
        self.doc = util.read_json(cfg.models_json, {"models": []}) or {"models": []}
        self.by_id = {m["id"]: m for m in self.doc.get("models", [])}

    def path(self, f):
        return os.path.join(self.cfg.models_dir, *f["file"].split("/"))

    def installed(self, m):
        for f in m["files"]:
            p = self.path(f)
            if not os.path.isfile(p) or (f.get("size") and os.path.getsize(p) != f["size"]):
                return False
        return True

    def resolve(self, ids):
        """model id -> absolute path of its first file, for installed models only."""
        out = {}
        for mid in ids or []:
            m = self.by_id.get(mid)
            if m and self.installed(m):
                out[mid] = self.path(m["files"][0])
        return out
