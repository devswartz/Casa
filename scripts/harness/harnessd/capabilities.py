"""GET /v1/capabilities (§7). Static part (engines, models, workflows) is cached
and recomputed after installs; GPU, lock and disk are live."""
import os
import shutil
import threading
import time

from . import API, util


class Capabilities:
    def __init__(self, cfg, reg, models, workflows, slots, monitor, comfy, jobs, assets, hostinfo):
        self.cfg, self.reg, self.models, self.workflows = cfg, reg, models, workflows
        self.slots, self.monitor, self.comfy, self.jobs, self.assets, self.hostinfo = slots, monitor, comfy, jobs, assets, hostinfo
        self._static = None
        self._lock = threading.Lock()

    def invalidate(self):
        with self._lock:
            self._static = None

    def static(self):
        with self._lock:
            if self._static is None:
                self.reg.reload()
                self.workflows.reload()
                engines = []
                for e in sorted(self.reg.engines.values(), key=lambda e: e.id):
                    st = e.status()
                    ops = {}
                    for name, od in e.doc["ops"].items():
                        ops[name] = {"vram_mb": od.get("vram_mb"), "est_s": self.jobs.estimates(e.id, name),
                                     "params_schema": e.params_schema(name), "gpu": od["gpu"],
                                     "timeout_s": od["timeout_s"], "inputs": od.get("inputs", {}),
                                     "outputs": od.get("outputs", {})}
                    engines.append({"id": e.id, "version": e.doc["version"], "title": e.doc["title"],
                                    "installed": st["installed"], "healthy": st["healthy"],
                                    "needs_install": st["needs_install"], "health_error": st["health_error"],
                                    "gpu": e.gpu_default(), "ops": ops, "limits": e.doc.get("limits", []),
                                    "licence": e.doc["licence"], "runtime": e.kind})
                models = []
                for m in self.models.doc.get("models", []):
                    files = []
                    for f in m["files"]:
                        p = self.models.path(f)
                        files.append({"path": f["file"], "bytes": os.path.getsize(p) if os.path.isfile(p) else (f.get("size") or 0)})
                    d = {"id": m["id"], "engine": m["engine"], "files": files, "installed": self.models.installed(m),
                         "gated": m["gated"], "licence": m["licence"], "vram_mb": m.get("vram_mb")}
                    for k in ("commercial", "notes"):
                        if k in m:
                            d[k] = m[k]
                    models.append(d)
                wfs = []
                for wf in sorted(self.workflows.latest_all(), key=lambda w: w["id"]):
                    missing = self.workflows.availability(wf, self.reg)
                    ests = [self.jobs.estimates(s["engine"], s["op"])["typical"] for s in wf["steps"]]
                    wfs.append({"id": wf["id"], "version": wf["version"], "summary": wf["summary"],
                                "params_schema": wf["params_schema"], "engines": sorted({s["engine"] for s in wf["steps"]}),
                                "est_s": {"typical": sum(ests) if ests and all(x is not None for x in ests) else None},
                                "available": not missing, "missing": missing})
                self._static = {"engines": engines, "models": models, "workflows": wfs,
                                "registry_errors": dict(self.reg.errors, **self.workflows.errors)}
            return self._static

    def gpu(self):
        lock = self.slots.snapshot()
        up, cerr = self.comfy.up()
        g = {"name": None, "vram_total_mb": None, "vram_free_mb": None, "baseline_mb": self.monitor.baseline_mb,
             "util_pct": None, "lock": {"holder": lock["holder"], "since": lock["since"], "queue": lock["queue"]},
             "devon_busy": self.monitor.devon_busy, "comfyui": {"up": up, "loaded_models": []}}
        errors = {}
        st = self.monitor.static()
        s = self.monitor.sample()
        if st and s:
            g.update(name=st["name"], vram_total_mb=st["vram_total_mb"], vram_free_mb=s["free_mb"], util_pct=s["util_pct"])
            if not self.slots.busy() and not self.jobs.busy():
                self.monitor.note_idle(s)
                g["baseline_mb"] = self.monitor.baseline_mb
                if g["devon_busy"] is None:
                    # never checked before a grant yet: one live reading, labelled as such
                    g["devon_busy"] = self.monitor.instant_busy(s)
                    errors["devon_busy_basis"] = "single reading (no GPU grant check yet)"
        else:
            errors["gpu"] = self.monitor.error or "no GPU reading"
        if g["devon_busy"] is None:
            errors["devon_busy"] = self.monitor.devon_reason or "not checked yet (checked before each GPU grant)"
        if g["baseline_mb"] is None:
            errors["baseline_mb"] = "no idle reading yet"
        if not up:
            errors["comfyui"] = cerr
        return g, errors

    def disk(self):
        d = self.jobs.disk
        if time.time() - d.get("at", 0) > self.cfg["disk_refresh_s"] or d.get("harness_gb") is None:
            d["harness_gb"] = round(util.dir_size(self.cfg.root) / 1e9, 2)
            d["at"] = time.time()
        return {"free_gb": round(shutil.disk_usage(self.cfg.root).free / 1e9, 1), "harness_gb": d["harness_gb"],
                "floor_gb": self.cfg["disk_floor_gb"], "cap_gb": self.cfg["disk_cap_gb"]}

    def degraded(self, engines):
        """Copies of the cached engine entries with live backend degradation (engines.Engine.degradation)."""
        out = []
        for ent in engines:
            e = self.reg.get(ent["id"])
            deg = e.degradation() if e is not None else {"backends": {}, "ops": {}}
            ent = dict(ent, degraded=bool(deg["ops"]), degraded_ops=sorted(deg["ops"]))
            if deg["backends"]:
                ent["backends"] = deg["backends"]
            if deg["ops"]:
                ent["degraded_reason"] = "; ".join(sorted({"%s %s: %s" % (n, b["status"], b["reason"])
                                                           for n, b in deg["backends"].items() if b["status"] != "ok"}))
                ops = {}
                for name, od in ent["ops"].items():
                    d = deg["ops"].get(name)
                    ops[name] = dict(od, degraded=True, fallback=d["fallback"], degraded_reason=d["reason"]) if d else od
                ent["ops"] = ops
            out.append(ent)
        return out

    def build(self):
        s = self.static()
        g, errs = self.gpu()
        doc = {"schema": "harness.capabilities/1", "generated_at": util.now_iso(),
               "harness_commit": self.hostinfo.commit, "harness_dirty": self.hostinfo.dirty, "api": API,
               "gpu": g, "disk": self.disk(), "engines": self.degraded(s["engines"]), "models": s["models"],
               "workflows": s["workflows"], "assets": self.assets.counts(),
               "limits": {k: self.cfg[k] for k in ("max_upload_bytes", "chunk_bytes", "max_steps", "max_queue",
                                                   "step_timeout_max_s", "job_timeout_max_s", "cpu_slots", "gpu_slots",
                                                   "cpu_threads", "mem_cap_mb")},
               "unavailable": errs}
        if not self.hostinfo.commit:
            errs["harness_commit"] = "git rev-parse HEAD failed for %s" % self.cfg.repo_dir
        if s["registry_errors"]:
            doc["registry_errors"] = s["registry_errors"]
        return doc
