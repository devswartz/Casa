"""Jobs (§3, §4, §5): records, the FIFO queue, step execution, pipelines,
open jobs, retry, manifests, retention."""
import base64
import copy
import hashlib
import json
import logging
import os
import random
import re
import shutil
import sqlite3
import stat
import statistics
import threading
import time

from . import util
from .assets import rmtree
from .gpu import Cancelled, DevonBusy
from .spawn import StepProcess
from .util import ApiError

log = logging.getLogger("harnessd.jobs")

ACTIVE = ("queued", "waiting_gpu", "running")
TERMINAL = ("done", "failed", "cancelled", "interrupted")
REF_RE = re.compile(r"^(input:[A-Za-z0-9_.-]+|step:[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+|job:hj_[0-9]{8}_[0-9]{6}_[0-9a-f]{6}/.+"
                    r"|asset:as_[a-z0-9_-]+(/.+)?|library:[0-9a-f]+(@[0-9]+)?)$")
ADAPTER_CODES = ("cuda_oom", "bad_input", "model_missing", "engine_error", "script_error", "outputs_missing",
                 "comfyui_down", "disk_full")
SPEC_KEYS = {"owner", "saved_by", "project", "workflow", "version", "params", "steps", "inputs", "job", "open", "title",
             "save", "wait_for_gpu_s", "reproduce", "allow_drift", "on_oom", "kind"}
STEP_KEYS = {"name", "engine", "op", "params", "inputs", "seed", "gpu", "timeout_s", "continue_on_error", "on_oom",
             "code", "file", "args", "outputs"}


class _Live:
    """In-memory companion of one job record."""

    def __init__(self, doc):
        self.doc = doc
        self.cancel = threading.Event()
        self.proc = None
        self.thread = None
        self.finalize = False
        self.last_save = 0.0
        self.step_n = None


class JobManager:
    def __init__(self, cfg, registry, models, workflows, slots, monitor, comfy, hashcache, uploads, assets, hostinfo):
        self.cfg = cfg
        self.reg = registry
        self.models = models
        self.workflows = workflows
        self.slots = slots
        self.monitor = monitor
        self.comfy = comfy
        self.hc = hashcache
        self.uploads = uploads
        self.assets = assets
        self.hostinfo = hostinfo          # callable -> manifest host + harness dicts
        self.lock = threading.RLock()
        self.live = {}
        self.disk = {"free_gb": None, "harness_gb": None, "at": 0}
        self.on_install_done = None
        self._db_init()

    # ------------------------------------------------------------ persistence
    def _conn(self):
        return sqlite3.connect(self.cfg.db_path, timeout=30)

    def _db_init(self):
        c = self._conn()
        try:
            with c:
                c.execute("CREATE TABLE IF NOT EXISTS jobs (id TEXT PRIMARY KEY, owner TEXT, state TEXT, created_at TEXT, "
                          "updated REAL, finished_at TEXT, pinned INTEGER, doc TEXT)")
        finally:
            c.close()

    def job_dir(self, jid):
        return os.path.join(self.cfg.jobs_dir, jid)

    def _save(self, lv, force=True):
        doc = lv.doc
        now = time.time()
        if not force and now - lv.last_save < 1.0:
            return
        lv.last_save = now
        d = self.job_dir(doc["id"])
        util.write_json_atomic(os.path.join(d, "job.json"), doc)
        c = self._conn()
        try:
            with c:
                c.execute("INSERT OR REPLACE INTO jobs VALUES (?,?,?,?,?,?,?,?)",
                          (doc["id"], doc["owner"], doc["state"], doc["created_at"], now, doc.get("finished_at"),
                           int(doc["pinned"]), json.dumps(doc)))
        finally:
            c.close()

    def _log(self, jid, msg):
        try:
            with open(os.path.join(self.job_dir(jid), "log.txt"), "a", encoding="utf-8") as f:
                f.write("%s %s\n" % (util.now_iso(), msg))
        except OSError:
            pass

    def _load(self, jid):
        if not util.JOB_ID_RE.match(jid or ""):
            raise ApiError(400, "invalid", "bad job id %r" % (jid,))
        with self.lock:
            lv = self.live.get(jid)
            if lv:
                return lv
            doc = util.read_json(os.path.join(self.job_dir(jid), "job.json"))
            if doc is None:
                raise ApiError(404, "not_found", "no job %s" % jid)
            lv = _Live(doc)
            self.live[jid] = lv
            return lv

    # ------------------------------------------------------------ startup
    def recover(self):
        """Daemon start: running -> interrupted, waiting_gpu -> queued, queued jobs resume (§3.4)."""
        c = self._conn()
        try:
            rows = c.execute("SELECT id FROM jobs WHERE state IN ('queued','waiting_gpu','running') ORDER BY created_at").fetchall()
        finally:
            c.close()
        at = util.hhmm(time.time())
        resume = []
        for (jid,) in rows:
            try:
                lv = self._load(jid)
            except ApiError:
                continue
            doc = lv.doc
            if doc["state"] == "running" or any(s["state"] == "running" for s in doc["steps"]):
                st = next((s for s in doc["steps"] if s["state"] == "running"), None)
                where = ("during step %d %s" % (st["n"], st["name"])) if st else "between steps"
                reason = "harnessd restarted at %s %s" % (at, where)
                if st:
                    st.update(state="interrupted", finished_at=util.now_iso(), progress_msg=reason)
                doc.update(state="interrupted", state_reason=reason, position=None, holder_ahead=None)
                self._log(jid, reason)
                self._save(lv)
            else:
                for s in doc["steps"]:
                    if s["state"] == "waiting_gpu":
                        s["state"] = "queued"
                doc.update(state="queued", position=None, holder_ahead=None)
                self._save(lv)
                resume.append(lv)
        for lv in resume:
            self._start(lv)

    # ------------------------------------------------------------ queries
    def get(self, jid):
        lv = self._load(jid)
        with self.lock:
            return copy.deepcopy(lv.doc)

    def list(self, owner=None, state=None, limit=50):
        q, a = "SELECT id, doc FROM jobs", []
        conds = []
        if owner:
            conds.append("owner=?")
            a.append(owner)
        if state:
            conds.append("state=?")
            a.append(state)
        if conds:
            q += " WHERE " + " AND ".join(conds)
        q += " ORDER BY created_at DESC, id DESC LIMIT ?"
        a.append(int(limit))
        c = self._conn()
        try:
            rows = c.execute(q, a).fetchall()
        finally:
            c.close()
        out = []
        with self.lock:
            for jid, d in rows:
                doc = copy.deepcopy(self.live[jid].doc) if jid in self.live else json.loads(d)
                doc.pop("spec", None)
                out.append(doc)
        return out

    def count_waiting(self):
        c = self._conn()
        try:
            return c.execute("SELECT COUNT(*) FROM jobs WHERE state IN ('queued','waiting_gpu')").fetchone()[0]
        finally:
            c.close()

    def busy(self):
        with self.lock:
            return any(lv.doc["state"] in ACTIVE for lv in self.live.values())

    # ------------------------------------------------------------ submit
    def _check_admission(self):
        if self.count_waiting() >= self.cfg["max_queue"]:
            raise ApiError(429, "busy", "%d jobs already queued (max %d)" % (self.count_waiting(), self.cfg["max_queue"]))
        free = shutil.disk_usage(self.cfg.root).free / 1e9
        if free < self.cfg["disk_floor_gb"]:
            raise ApiError(507, "disk_low", "%.1f GB free on the harness drive, below the %s GB floor" % (free, self.cfg["disk_floor_gb"]))
        hg = self.disk.get("harness_gb")
        if hg is not None and hg > self.cfg["disk_cap_gb"]:
            raise ApiError(507, "disk_low", "%s uses %.1f GB, over the %s GB cap: prune first (harnessctl gc)" % (self.cfg.root, hg, self.cfg["disk_cap_gb"]))

    def _norm_steps(self, raw_steps, kind, existing_names, job_seed, on_oom):
        if not isinstance(raw_steps, list) or not raw_steps:
            raise ApiError(400, "invalid", "steps must be a non-empty list")
        out = []
        names = set(existing_names)
        for i, s in enumerate(raw_steps):
            if not isinstance(s, dict):
                raise ApiError(400, "invalid", "step %d is not an object" % (i + 1))
            extra = set(s) - STEP_KEYS
            if extra:
                raise ApiError(400, "invalid", "step %d: unknown keys %s" % (i + 1, sorted(extra)))
            eid, op = s.get("engine"), s.get("op")
            if not isinstance(eid, str) or not util.ENGINE_ID_RE.match(eid) or not isinstance(op, str) or not util.OP_RE.match(op):
                raise ApiError(400, "invalid", "step %d needs a valid engine and op" % (i + 1))
            eng = self.reg.get(eid)
            if eng is None:
                raise ApiError(400, "engine_not_installed", "unknown engine %r (installed: %s)" % (eid, ", ".join(self.reg.installed_ids()) or "none"))
            if op == "install":
                if kind != "install":
                    raise ApiError(400, "invalid", "op install only runs in an install job")
                opdef = {"gpu": False, "timeout_s": 7200}
            else:
                ok, why = eng.usable()
                if kind != "install" and not ok:
                    raise ApiError(400, "engine_not_installed", "engine %s: %s (installed engines: %s)" % (
                        eid, why, ", ".join(self.reg.installed_ids()) or "none"))
                opdef = eng.op(op)
                if opdef is None:
                    raise ApiError(400, "invalid", "engine %s has no op %r (ops: %s)" % (eid, op, ", ".join(sorted(eng.doc["ops"]))))
            name = s.get("name") or op
            if not util.NAME_RE.match(name):
                raise ApiError(400, "invalid", "bad step name %r" % name)
            base, k = name, 2
            while name in names:
                name, k = "%s-%d" % (base, k), k + 1
            names.add(name)
            inputs = s.get("inputs") or {}
            if not isinstance(inputs, dict):
                raise ApiError(400, "invalid", "step %s: inputs must be an object" % name)
            for n_, ref in inputs.items():
                if not isinstance(ref, str) or not REF_RE.match(ref):
                    raise ApiError(400, "invalid", "step %s input %s: bad ref %r" % (name, n_, ref))
                if ref.startswith("library:"):
                    raise ApiError(400, "invalid", "library: refs are resolved by casa into job inputs before submit")
                if ref.startswith("job:"):
                    util.check_relpath(ref.split("/", 1)[1])
            is_script = op == "script"
            dflt_timeout = self.cfg["script_timeout_s"] if is_script else opdef["timeout_s"]
            timeout = s.get("timeout_s", dflt_timeout)
            if not isinstance(timeout, int) or timeout < 1 or timeout > self.cfg["step_timeout_max_s"]:
                raise ApiError(400, "invalid", "step %s: timeout_s must be 1..%d" % (name, self.cfg["step_timeout_max_s"]))
            if is_script:
                if bool(s.get("code")) == bool(s.get("file")):
                    raise ApiError(400, "invalid", "script step %s needs exactly one of code or file" % name)
                if s.get("file"):
                    util.check_relpath(s["file"])
                for o in s.get("outputs") or []:
                    util.check_relpath(o)
            seed = s.get("seed", job_seed)
            if seed is not None and not isinstance(seed, int):
                raise ApiError(400, "invalid", "step %s: seed must be an integer" % name)
            gpu = s.get("gpu", opdef["gpu"])
            out.append({"name": name, "engine": eid, "op": op, "params": s.get("params") or {}, "inputs": inputs,
                        "seed": seed, "gpu": bool(gpu), "timeout_s": timeout,
                        "continue_on_error": bool(s.get("continue_on_error", False)),
                        "on_oom": s.get("on_oom", on_oom or "fail"),
                        "code": s.get("code"), "file": s.get("file"), "args": s.get("args") or {},
                        "outputs": list(s.get("outputs") or [])})
        return out

    def _step_record(self, n, sp):
        r = {"n": n, "name": sp["name"], "engine": sp["engine"], "op": sp["op"], "state": "queued",
             "started_at": None, "finished_at": None, "progress": 0.0, "error": None, "outputs": []}
        if sp["continue_on_error"]:
            r["continue_on_error"] = True
        return r

    def submit(self, spec):
        if not isinstance(spec, dict):
            raise ApiError(400, "invalid", "body must be a JSON object")
        extra = set(spec) - SPEC_KEYS
        if extra:
            raise ApiError(400, "invalid", "unknown keys %s" % sorted(extra))
        owner = spec.get("owner")
        if not isinstance(owner, str) or not util.OWNER_RE.match(owner):
            raise ApiError(400, "invalid", "owner must be runner:<r>/<sid8> or admin")
        for k in ("saved_by", "project"):
            if not isinstance(spec.get(k), str) or not spec[k]:
                raise ApiError(400, "invalid", "%s is required" % k)
        if spec.get("job"):
            return self.append_steps(spec["job"], spec)
        self._check_admission()
        kind = spec.get("kind")
        modes = [m for m in ("workflow", "steps", "reproduce") if spec.get(m)]
        if len(modes) != 1 and kind != "install":
            raise ApiError(400, "invalid", "give exactly one of workflow, steps or reproduce")
        wait = spec.get("wait_for_gpu_s", 0)
        if not isinstance(wait, int) or wait < 0 or wait > self.cfg["wait_for_gpu_max_s"]:
            raise ApiError(400, "invalid", "wait_for_gpu_s must be 0..%d" % self.cfg["wait_for_gpu_max_s"])
        on_oom = spec.get("on_oom", "fail")
        if on_oom not in ("fail", "low_vram"):
            raise ApiError(400, "invalid", "on_oom must be fail or low_vram")
        save = spec.get("save", "finals")
        params = spec.get("params") or {}
        if not isinstance(params, dict):
            raise ApiError(400, "invalid", "params must be an object")
        seed = params.get("seed") if isinstance(params.get("seed"), int) else random.randint(0, 2**31 - 1)
        wf_info, raw_steps, finals, parents, repro_inputs = None, None, None, [], None
        if kind == "install":
            eid = params.get("engine")
            eng = self.reg.get(eid) if isinstance(eid, str) else None
            if eng is None:
                raise ApiError(400, "invalid", "install job needs params.engine, a known engine (%s)" % ", ".join(sorted(self.reg.engines)))
            if not os.path.isfile(os.path.join(eng.src_dir, "install.py")):
                raise ApiError(400, "invalid", "engine %s has no install.py" % eid)
            raw_steps = [{"name": "install", "engine": eid, "op": "install", "params": params}]
            if eng.doc.get("health"):
                raw_steps.append({"name": "health", "engine": eid, "op": eng.doc["health"]["op"],
                                  "timeout_s": eng.doc["health"]["timeout_s"]})
        elif spec.get("reproduce"):
            raw_steps, wf_info, parents, repro_inputs, finals, seed = self._reproduce_plan(spec)
            kind = kind or ("workflow" if wf_info else "steps")
        elif spec.get("workflow"):
            wf = self.workflows.get(spec["workflow"], spec.get("version"))
            missing = self.workflows.availability(wf, self.reg)
            if missing:
                raise ApiError(400, "engine_not_installed", "workflow %s@%s cannot run: %s" % (wf["id"], wf["version"], "; ".join(missing)))
            for name, d in (wf.get("inputs") or {}).items():
                if d.get("required") and name not in (spec.get("inputs") or {}):
                    raise ApiError(400, "invalid", "workflow %s needs input %r (%s)" % (wf["id"], name, d.get("kind")))
            rparams, raw_steps = self.workflows.resolve(wf, params, seed)
            wf_info = {"id": wf["id"], "version": wf["version"], "sha256": wf["_sha256"], "params": rparams}
            finals = list(wf.get("finals") or [])
            kind = "workflow"
        else:
            raw_steps = spec["steps"]
            kind = kind or "steps"
        if kind not in ("workflow", "steps", "script", "install", "benchmark"):
            raise ApiError(400, "invalid", "bad kind %r" % kind)
        if len(raw_steps) > self.cfg["max_steps"]:
            raise ApiError(400, "invalid", "at most %d steps" % self.cfg["max_steps"])
        steps = self._norm_steps(raw_steps, kind, [], seed, on_oom)
        if kind == "script" and (len(steps) != 1 or steps[0]["op"] != "script"):
            raise ApiError(400, "invalid", "a script job is exactly one step with op script")
        # Inputs are validated before anything is consumed.
        in_specs = spec.get("inputs") or {}
        if not isinstance(in_specs, dict):
            raise ApiError(400, "invalid", "inputs must be an object")
        for name, isp in in_specs.items():
            self._check_input_spec(name, isp, owner)
        for sp in steps:
            for ref in sp["inputs"].values():
                if ref.startswith("input:") and ref[6:] not in in_specs and not (repro_inputs and ref[6:] in repro_inputs):
                    raise ApiError(400, "invalid", "step %s refers to %s, which is not a job input" % (sp["name"], ref))
                if ref.startswith("job:"):
                    self._check_job_ref(ref, owner)
                if ref.startswith("asset:"):
                    aid, _, f = ref[6:].partition("/")
                    self.assets.file_path(aid, f or None)
        jid = util.new_job_id()
        while os.path.exists(self.job_dir(jid)):
            jid = util.new_job_id()
        jd = self.job_dir(jid)
        for sub in ("inputs", "work/.tmp", "steps", "outputs", "previews", "validation"):
            os.makedirs(os.path.join(jd, *sub.split("/")), exist_ok=True)
        whole_gpu = kind in ("install", "benchmark")
        doc = {"schema": "harness.job/1", "id": jid, "kind": kind, "state": "queued", "open": bool(spec.get("open")),
               "attempt": 1, "owner": owner, "saved_by": spec["saved_by"], "project": spec["project"],
               "lock_class": "gpu" if whole_gpu or any(s["gpu"] for s in steps) else "cpu",
               "position": None, "holder_ahead": None,
               "steps": [self._step_record(i + 1, s) for i, s in enumerate(steps)],
               "outputs": [], "validation": None, "previews": [], "error": None,
               "created_at": util.now_iso(), "started_at": None, "finished_at": None,
               "parents": list(parents), "pinned": False, "state_reason": None,
               "spec": {"steps": steps, "save": save, "wait_for_gpu_s": wait, "on_oom": on_oom, "seed": seed,
                        "finals": finals, "whole_gpu": whole_gpu}}
        if spec.get("title"):
            doc["title"] = spec["title"]
        if wf_info:
            doc["workflow"] = {"id": wf_info["id"], "version": wf_info["version"]}
        manifest_inputs = []
        try:
            for name, isp in in_specs.items():
                manifest_inputs.append(self._materialise_input(jd, name, isp, doc))
            for name, src in (repro_inputs or {}).items():
                if name in in_specs:
                    continue
                dest = os.path.join(jd, "inputs", os.path.basename(src["path"]))
                util.link_or_copy(src["abs"], dest)
                manifest_inputs.append({"name": name, "path": util.relposix(dest, jd), "sha256": self.hc.sha256(dest),
                                        "bytes": os.path.getsize(dest), "origin": {"job": src["job"]}})
        except BaseException:
            rmtree(jd)
            raise
        for mi in manifest_inputs:
            try:
                os.chmod(os.path.join(jd, *mi["path"].split("/")), stat.S_IREAD)
            except OSError:
                pass
        doc["spec"]["inputs"] = {mi["name"]: mi["path"] for mi in manifest_inputs}
        h, host = self.hostinfo()
        manifest = {"schema": "harness.manifest/1", "job_id": jid, "kind": kind, "harness": h, "host": host,
                    "parents": doc["parents"], "inputs": manifest_inputs, "steps": [], "outputs": [],
                    "created_at": doc["created_at"], "finished_at": None}
        if wf_info:
            manifest["workflow"] = wf_info
        util.write_json_atomic(os.path.join(jd, "manifest.json"), manifest)
        lv = _Live(doc)
        with self.lock:
            self.live[jid] = lv
            self._save(lv)
        self._log(jid, "submitted kind=%s owner=%s steps=%s" % (kind, owner, [s["name"] for s in steps]))
        self._start(lv)
        return self.get(jid)

    def _check_input_spec(self, name, isp, owner):
        if not util.NAME_RE.match(name):
            raise ApiError(400, "invalid", "bad input name %r" % name)
        if not isinstance(isp, dict) or len(isp) == 0:
            raise ApiError(400, "invalid", "input %s must be an object" % name)
        if "upload" in isp:
            self.uploads.peek(isp["upload"])
        elif "job" in isp:
            self._check_job_ref("job:%s/%s" % (isp["job"], isp.get("path")), owner)
        elif "asset" in isp:
            self.assets.file_path(isp["asset"])
        elif "library_id" in isp:
            raise ApiError(400, "invalid", "input %s: casa resolves library inputs into uploads before submit" % name)
        else:
            raise ApiError(400, "invalid", "input %s: give upload, job+path or asset" % name)

    def _check_job_ref(self, ref, owner):
        jid, _, rel = ref[4:].partition("/")
        other = self._load(jid).doc
        if owner != "admin" and other["owner"] != "admin" and other["owner"].split("/")[0] != owner.split("/")[0]:
            raise ApiError(403, "forbidden", "job %s belongs to another runner" % jid)
        p = util.safe_join(self.job_dir(jid), rel)
        if not os.path.isfile(p):
            raise ApiError(404, "not_found", "job %s has no file %s" % (jid, rel))
        return jid, p

    def _materialise_input(self, jd, name, isp, doc):
        if "upload" in isp:
            m = self.uploads.peek(isp["upload"])
            dest = os.path.join(jd, "inputs", name + os.path.splitext(m["name"])[1])
            self.uploads.consume(isp["upload"], dest)
            origin = {"upload": isp["upload"]}
        elif "job" in isp:
            jid, src = self._check_job_ref("job:%s/%s" % (isp["job"], isp["path"]), doc["owner"])
            dest = os.path.join(jd, "inputs", name + os.path.splitext(src)[1])
            util.link_or_copy(src, dest)
            origin = {"job": jid}
            if jid not in doc["parents"]:
                doc["parents"].append(jid)
        else:
            src = self.assets.file_path(isp["asset"])
            dest = os.path.join(jd, "inputs", name + os.path.splitext(src)[1])
            shutil.copy2(src, dest)
            origin = {"asset": isp["asset"]}
        return {"name": name, "path": util.relposix(dest, jd), "sha256": self.hc.sha256(dest),
                "bytes": os.path.getsize(dest), "origin": origin}

    def _reproduce_plan(self, spec):
        old = self._load(spec["reproduce"]).doc
        if spec["owner"] != "admin" and old["owner"].split("/")[0] != spec["owner"].split("/")[0]:
            raise ApiError(403, "forbidden", "job %s belongs to another runner" % old["id"])
        man = util.read_json(os.path.join(self.job_dir(old["id"]), "manifest.json")) or {}
        drift = []
        for ms in man.get("steps", []):
            eng = self.reg.get(ms["engine"])
            if eng is None:
                drift.append("step %s: engine %s no longer exists" % (ms["name"], ms["engine"]))
                continue
            if eng.doc["version"] != ms["engine_version"]:
                drift.append("step %s: engine %s %s -> %s" % (ms["name"], ms["engine"], ms["engine_version"], eng.doc["version"]))
            info = eng.installed_info() or {}
            if ms.get("env_lock_sha256") and info.get("lock_sha256") != ms["env_lock_sha256"]:
                drift.append("step %s: engine %s environment lock changed" % (ms["name"], ms["engine"]))
            for m in ms.get("models", []):
                if not os.path.isfile(m["file"]) or self.hc.sha256(m["file"]) != m["sha256"]:
                    drift.append("step %s: model %s changed or missing" % (ms["name"], m["id"]))
        if drift and not spec.get("allow_drift"):
            raise ApiError(400, "invalid", "reproduce refused (allow_drift:true overrides): " + "; ".join(drift))
        steps = [{k: v for k, v in s.items() if k in STEP_KEYS and v is not None} for s in old["spec"]["steps"]]
        inputs = {}
        for mi in man.get("inputs", []):
            p = os.path.join(self.job_dir(old["id"]), *mi["path"].split("/"))
            if not os.path.isfile(p) or self.hc.sha256(p) != mi["sha256"]:
                raise ApiError(400, "invalid", "reproduce: input %s of %s is missing or changed" % (mi["name"], old["id"]))
            inputs[mi["name"]] = {"abs": p, "path": mi["path"], "job": old["id"]}
        return steps, man.get("workflow"), [old["id"]], inputs, old["spec"].get("finals"), old["spec"].get("seed")

    # ------------------------------------------------------------ actions
    def append_steps(self, jid, body):
        lv = self._load(jid)
        with self.lock:
            doc = lv.doc
            if not doc["open"]:
                raise ApiError(400, "invalid", "job %s is not open" % jid)
            if doc["state"] in ("done", "cancelled"):
                raise ApiError(400, "invalid", "job %s is %s" % (jid, doc["state"]))
            if body.get("owner") and body["owner"] != doc["owner"] and body["owner"] != "admin":
                raise ApiError(403, "forbidden", "job %s belongs to %s" % (jid, doc["owner"]))
            if body.get("inputs"):
                raise ApiError(400, "invalid", "inputs are fixed at submit; refer to earlier outputs with step:/job:/asset:")
            raw = body.get("steps")
            if len(doc["steps"]) + len(raw or []) > self.cfg["max_steps"]:
                raise ApiError(400, "invalid", "at most %d steps per job" % self.cfg["max_steps"])
            steps = self._norm_steps(raw, doc["kind"], [s["name"] for s in doc["steps"]], doc["spec"]["seed"],
                                     doc["spec"]["on_oom"])
            n0 = len(doc["steps"])
            for i, sp in enumerate(steps):
                doc["spec"]["steps"].append(sp)
                doc["steps"].append(self._step_record(n0 + i + 1, sp))
                if sp["gpu"]:
                    doc["lock_class"] = "gpu"
            self._log(jid, "appended steps %s" % [s["name"] for s in steps])
            if doc["state"] in ("idle", "failed", "interrupted"):
                doc.update(state="queued", error=None, state_reason=None, finished_at=None)
            self._save(lv)
            if lv.thread is None or not lv.thread.is_alive():
                self._start(lv)
        return self.get(jid)

    def cancel(self, jid):
        lv = self._load(jid)
        with self.lock:
            doc = lv.doc
            if doc["state"] in TERMINAL and doc["state"] != "interrupted":
                return copy.deepcopy(doc)
            lv.cancel.set()
            running = lv.thread is not None and lv.thread.is_alive()
            if not running:
                for s in doc["steps"]:
                    if s["state"] in ("queued", "waiting_gpu", "interrupted"):
                        s["state"] = "cancelled"
                doc.update(state="cancelled", finished_at=util.now_iso(), position=None, holder_ahead=None,
                           state_reason="cancelled by request")
                self._save(lv)
            self._log(jid, "cancel requested")
            if lv.proc is not None:
                lv.proc.stop("cancelled")
        if running:
            lv.thread.join(30)
        return self.get(jid)

    def retry(self, jid):
        lv = self._load(jid)
        with self.lock:
            doc = lv.doc
            if doc["state"] not in ("failed", "interrupted", "cancelled"):
                raise ApiError(400, "invalid", "job %s is %s; only failed, interrupted or cancelled jobs retry" % (jid, doc["state"]))
            if lv.thread is not None and lv.thread.is_alive():
                raise ApiError(400, "invalid", "job %s is still stopping" % jid)
            self._check_admission()
            for s in doc["steps"]:
                if s["state"] not in ("done", "skipped"):
                    s.update(state="queued", error=None, progress=0.0, started_at=None, finished_at=None, outputs=[])
                    s.pop("progress_msg", None)
            doc.update(state="queued", attempt=doc["attempt"] + 1, error=None, state_reason=None, finished_at=None)
            lv.cancel = threading.Event()
            self._log(jid, "retry: attempt %d from step %s" % (doc["attempt"], next(
                (s["name"] for s in doc["steps"] if s["state"] == "queued"), "-")))
            self._save(lv)
            self._start(lv)
        return self.get(jid)

    def finalize(self, jid):
        lv = self._load(jid)
        with self.lock:
            doc = lv.doc
            if not doc["open"]:
                raise ApiError(400, "invalid", "job %s is not open" % jid)
            doc["open"] = False
            if doc["state"] in ("idle", "failed"):
                self._finish_done(lv)
            self._save(lv)
        return self.get(jid)

    def pin(self, jid, pinned=True):
        lv = self._load(jid)
        with self.lock:
            lv.doc["pinned"] = bool(pinned)
            self._save(lv)
        return self.get(jid)

    def set_library(self, jid, body):
        """casa writes back the result of a Library save for one output (§9)."""
        lv = self._load(jid)
        name = body.get("output")
        with self.lock:
            out = next((o for o in lv.doc["outputs"] if o["name"] == name), None)
            if out is None:
                raise ApiError(404, "not_found", "job %s has no output %r" % (jid, name))
            if isinstance(body.get("item_id"), str) and isinstance(body.get("rev"), int) and body["rev"] >= 1:
                out["library"] = {"item_id": body["item_id"], "rev": body["rev"]}
            elif isinstance(body.get("error"), str) and body["error"]:
                out["library"] = {"error": body["error"]}
            else:
                raise ApiError(400, "invalid", "give item_id+rev or error")
            self._save(lv)
            mp = os.path.join(self.job_dir(jid), "manifest.json")
            man = util.read_json(mp)
            if man:
                for mo in man["outputs"]:
                    if mo["name"] == name:
                        mo["library"] = out["library"]
                util.write_json_atomic(mp, man)
        return self.get(jid)

    # ------------------------------------------------------------ sleep
    def on_sleep(self, t0, t1):
        with self.lock:
            for lv in self.live.values():
                if lv.proc is not None and lv.step_n is not None:
                    st = lv.doc["steps"][lv.step_n - 1]
                    lv.proc.stop("interrupted", "PC slept %s-%s during step %d %s" % (util.hhmm(t0), util.hhmm(t1), st["n"], st["name"]))

    # ------------------------------------------------------------ execution
    def _start(self, lv):
        lv.thread = threading.Thread(target=self._run_job, args=(lv,), daemon=True, name="job-" + lv.doc["id"])
        lv.thread.start()

    def _set(self, lv, **kw):
        with self.lock:
            lv.doc.update(kw)
            self._save(lv)

    def _run_job(self, lv):
        doc = lv.doc
        jid = doc["id"]
        spec = doc["spec"]
        whole = spec.get("whole_gpu")
        attempt_start = time.monotonic()
        try:
            if whole:
                if not self._acquire(lv, None, "gpu", jid, "job %s (%s)" % (jid, doc["kind"]), None,
                                     devon_strict=doc["kind"] == "benchmark"):
                    return
            while True:
                with self.lock:
                    idx = next((i for i, s in enumerate(doc["steps"]) if s["state"] in ("queued", "waiting_gpu")), None)
                if idx is None:
                    break
                if lv.cancel.is_set():
                    self._end_cancelled(lv)
                    return
                outcome = self._run_step(lv, idx, whole, attempt_start)
                if outcome in ("cancelled", "interrupted", "devon"):
                    return
                if outcome == "failed" and not doc["steps"][idx].get("continue_on_error"):
                    with self.lock:
                        if doc["open"] and not lv.finalize:
                            doc.update(state="idle", position=None, holder_ahead=None)
                            self._log(jid, "step %s failed; open job idle" % doc["steps"][idx]["name"])
                            self._save(lv)
                            return
                        for s in doc["steps"]:
                            if s["state"] == "queued":
                                s["state"] = "skipped"
                        doc.update(state="failed", finished_at=util.now_iso(), position=None, holder_ahead=None)
                        self._finalise_outputs(lv)
                        self._log(jid, "failed at step %s: %s" % (doc["steps"][idx]["name"], doc["error"]))
                        self._save(lv)
                    return
            with self.lock:
                if doc["open"]:
                    doc.update(state="idle", position=None, holder_ahead=None)
                    self._finalise_outputs(lv)
                    self._log(jid, "idle (open job)")
                    self._save(lv)
                else:
                    self._finish_done(lv)
                    self._save(lv)
            if doc["kind"] == "benchmark" and doc["state"] == "done":
                self._record_benchmarks(lv)
        except Exception as e:  # noqa: BLE001 - a daemon bug must still end the job visibly
            log.exception("job %s crashed in the daemon", jid)
            with self.lock:
                doc.update(state="failed", finished_at=util.now_iso(),
                           error={"code": "engine_error", "message": "harnessd internal error: %r" % (e,)})
                self._save(lv)
        finally:
            if whole:
                self.slots.release(jid)
            if doc["kind"] == "install" and self.on_install_done:
                self.on_install_done(doc)

    def _finish_done(self, lv):
        doc = lv.doc
        doc.update(state="done", finished_at=util.now_iso(), position=None, holder_ahead=None, error=None)
        self._finalise_outputs(lv)
        self._log(doc["id"], "done")

    def _end_cancelled(self, lv):
        with self.lock:
            doc = lv.doc
            for s in doc["steps"]:
                if s["state"] in ("queued", "waiting_gpu", "running"):
                    s["state"] = "cancelled"
            doc.update(state="cancelled", finished_at=util.now_iso(), position=None, holder_ahead=None,
                       state_reason="cancelled by request")
            self._log(doc["id"], "cancelled")
            self._save(lv)

    def _acquire(self, lv, st, cls, holder, label, engine, devon_strict=False):
        """True when granted; False when the job ended (cancelled / Devon busy)."""
        doc = lv.doc

        def status(state, pos, ahead):
            with self.lock:
                if st is not None:
                    st["state"] = state
                doc.update(state=state, position=pos, holder_ahead=ahead)
                if state == "running" and doc["started_at"] is None:
                    doc["started_at"] = util.now_iso()
                self._save(lv, force=state == "running" or pos is None)
        try:
            self.slots.acquire(cls, holder, label, engine=engine, cancel=lv.cancel, status=status,
                               wait_for_gpu_s=doc["spec"].get("wait_for_gpu_s", 0), devon_strict=devon_strict)
            return True
        except Cancelled:
            self._end_cancelled(lv)
            return False
        except DevonBusy as e:
            with self.lock:
                if st is not None:
                    st["state"] = "queued"
                doc.update(state="failed", finished_at=util.now_iso(), position=None, holder_ahead=None,
                           error={"code": "gpu_busy_devon",
                                  "message": "Devon is using the GPU (%s); nothing ran. Retry later or pass wait_for_gpu_s." % e,
                                  **({"step": st["n"]} if st else {})})
                self._log(doc["id"], "gpu_busy_devon: %s" % e)
                self._save(lv)
            return False

    def _resolve_ref(self, lv, ref):
        jd = self.job_dir(lv.doc["id"])
        if ref.startswith("input:"):
            rel = lv.doc["spec"]["inputs"].get(ref[6:])
            if not rel:
                raise ApiError(400, "invalid", "no job input %s" % ref[6:])
            return os.path.join(jd, *rel.split("/"))
        if ref.startswith("step:"):
            sname, oname = ref[5:].split("/", 1)
            st = next((s for s in lv.doc["steps"] if s["name"] == sname), None)
            if st is None:
                raise ApiError(400, "invalid", "no step %s" % sname)
            o = next((o for o in st["outputs"] if o["name"] == oname), None)
            if o is None:
                raise ApiError(400, "invalid", "step %s (%s) has no output %s" % (sname, st["state"], oname))
            return os.path.join(jd, *o["path"].split("/"))
        if ref.startswith("job:"):
            ojid, p = self._check_job_ref(ref, lv.doc["owner"])
            with self.lock:
                if ojid not in lv.doc["parents"]:
                    lv.doc["parents"].append(ojid)
            return p
        if ref.startswith("asset:"):
            aid, _, f = ref[6:].partition("/")
            return self.assets.file_path(aid, f or None)
        raise ApiError(400, "invalid", "unsupported ref %s" % ref)

    def _env(self, work, gpu):
        env = dict(os.environ)
        tmp = os.path.join(work, ".tmp")
        os.makedirs(tmp, exist_ok=True)
        threads = str(self.cfg["cpu_threads"])
        env.update({"TEMP": tmp, "TMP": tmp, "TMPDIR": tmp, "HOME": tmp, "USERPROFILE": tmp,
                    "HF_HOME": os.path.join(self.cfg.models_dir, "hf"), "HF_HUB_OFFLINE": "1",
                    "CUDA_VISIBLE_DEVICES": "0" if gpu else "", "PYTHONNOUSERSITE": "1",
                    "PYTHONUNBUFFERED": "1", "PYTHONIOENCODING": "utf-8",
                    "OMP_NUM_THREADS": threads, "MKL_NUM_THREADS": threads, "NUMEXPR_NUM_THREADS": threads,
                    "OPENBLAS_NUM_THREADS": threads, "HARNESS_ROOT": self.cfg.root})
        if util.IS_WINDOWS:
            # Windows needs these to start many programs; keep the real values.
            for k in ("SYSTEMROOT", "WINDIR", "PATH"):
                if k in os.environ:
                    env[k] = os.environ[k]
        return env

    def _run_step(self, lv, idx, whole, attempt_start, params_override=None):
        doc = lv.doc
        jid = doc["id"]
        st = doc["steps"][idx]
        sp = doc["spec"]["steps"][idx]
        eng = self.reg.get(sp["engine"])
        cls = "gpu" if (sp["gpu"] or whole) else "cpu"
        holder = "%s/%s" % (jid, st["name"])
        t_queued = time.time()
        if eng is None:
            return self._fail_step(lv, st, "engine_error", "engine %s is no longer registered" % sp["engine"])
        if sp["op"] != "install":
            es = eng.status()
            if not es["installed"] or es["needs_install"]:
                return self._fail_step(lv, st, "engine_error", "engine %s: %s" % (sp["engine"], es["health_error"]))
        if not whole:
            if not self._acquire(lv, st, cls, holder, "job %s/step %s" % (jid, st["name"]), sp["engine"]):
                return "devon" if doc["state"] == "failed" else "cancelled"
        else:
            with self.lock:
                doc.update(state="running", position=None, holder_ahead=None)
                if doc["started_at"] is None:
                    doc["started_at"] = util.now_iso()
        t_granted = time.time()
        try:
            return self._exec_step(lv, idx, eng, cls, attempt_start, t_queued, t_granted, params_override)
        finally:
            if not whole:
                self.slots.release(holder)

    def _next_gpu_engine(self, lv, idx):
        """Engine id of the GPU step that will run after step idx: the rest of this job first, else the earliest
        job still waiting for the GPU. None when nothing GPU-bound is known to follow."""
        with self.lock:
            spec = lv.doc["spec"]
            for sp, st in zip(spec["steps"][idx + 1:], lv.doc["steps"][idx + 1:]):
                if st["state"] in ("queued", "waiting_gpu") and sp["gpu"]:
                    return sp["engine"]
            others = sorted((o.doc for o in self.live.values()
                             if o is not lv and o.doc["state"] in ("queued", "waiting_gpu")
                             and not o.doc["spec"].get("whole_gpu")),
                            key=lambda d: d["created_at"])
            for d in others:
                for sp, st in zip(d["spec"]["steps"], d["steps"]):
                    if st["state"] in ("queued", "waiting_gpu") and sp["gpu"]:
                        return sp["engine"]
        return None

    def _exec_step(self, lv, idx, eng, cls, attempt_start, t_queued, t_granted, params_override):
        doc = lv.doc
        jid = doc["id"]
        jd = self.job_dir(jid)
        st = doc["steps"][idx]
        sp = doc["spec"]["steps"][idx]
        params = dict(sp["params"])
        if params_override:
            params.update(params_override)
        if (cls == "gpu" and sp["engine"] == "comfyui" and "free" not in params
                and self._next_gpu_engine(lv, idx) == "comfyui"):
            # warm reuse (§3.3): the next GPU step is ComfyUI too, so keep its models loaded. Any other engine
            # that takes the GPU later still triggers /free first (GpuScheduler._free_before).
            params["free"] = False
        sdir = os.path.join(jd, "steps", "%03d-%s" % (st["n"], st["name"]))
        if os.path.isdir(sdir):   # a retried step starts clean; the earlier attempt's log is kept
            for fn in ("response.json", "request.json"):
                try:
                    os.unlink(os.path.join(sdir, fn))
                except FileNotFoundError:
                    pass
            for sub in ("outputs", "previews"):
                rmtree(os.path.join(sdir, sub))
        out_dir, prev_dir = os.path.join(sdir, "outputs"), os.path.join(sdir, "previews")
        os.makedirs(out_dir, exist_ok=True)
        os.makedirs(prev_dir, exist_ok=True)
        work = os.path.join(jd, "work")
        with self.lock:
            st.update(state="running", started_at=util.now_iso(), finished_at=None, progress=0.0, error=None, outputs=[])
            st.pop("progress_msg", None)
            lv.step_n = st["n"]
            self._save(lv)
        try:
            inputs = {k: self._resolve_ref(lv, ref) for k, ref in sp["inputs"].items()}
        except ApiError as e:
            return self._fail_step(lv, st, "bad_input", e.reason)
        in_manifest = [{"name": k, "ref": sp["inputs"][k], "sha256": self.hc.sha256(p)}
                       for k, p in inputs.items() if os.path.isfile(p)]
        models = self.models.resolve(eng.doc.get("models"))
        gpu = cls == "gpu"
        vram_budget = None
        s0 = self.monitor.sample() if gpu else None
        if s0:
            vram_budget = s0["free_mb"]
        remaining = self.cfg["job_timeout_max_s"] - (time.monotonic() - attempt_start)
        timeout = max(1, int(min(sp["timeout_s"], remaining)))
        req = {"schema": "harness.step-request/1", "job_id": jid, "step": st["n"], "name": st["name"],
               "engine": sp["engine"], "op": sp["op"], "params": params, "seed": sp["seed"], "inputs": inputs,
               "models": models, "dirs": {"work": work, "out": out_dir, "previews": prev_dir},
               "device": "cuda:0" if gpu else "cpu", "vram_budget_mb": vram_budget, "timeout_s": timeout}
        script_sha = None
        if sp["op"] == "script":
            spath = os.path.join(sdir, "script.py")
            if sp.get("code"):
                # newline="": Windows text mode would write CRLF, so the file (and script_sha256, which
                # reproduce compares) would differ from the code the caller sent.
                with open(spath, "w", encoding="utf-8", newline="") as f:
                    f.write(sp["code"])
            else:
                try:
                    src = util.safe_join(jd, sp["file"])
                    shutil.copyfile(src, spath)
                except (ApiError, OSError) as e:
                    return self._fail_step(lv, st, "bad_input", "script file %s: %s" % (sp["file"], e))
            script_sha = util.sha256_file(spath)
            req.update(script=spath, args=sp.get("args") or {}, declared_outputs=sp.get("outputs") or [])
        if sp["op"] == "install":
            req["params"] = dict(params, root=self.cfg.root, install_dir=eng.install_dir,
                                 engine_dir=eng.src_dir, models_dir=self.cfg.models_dir)
        rpath = os.path.join(sdir, "request.json")
        util.write_json_atomic(rpath, req)
        argv = eng.argv(rpath, sp["op"])
        mem_cap = self.cfg["mem_cap_mb"]["gpu" if gpu else "cpu"]
        self._log(jid, "step %d %s: %s" % (st["n"], st["name"], " ".join(argv)))

        def on_progress(msg):
            with self.lock:
                if "progress" in msg:
                    try:
                        st["progress"] = max(0.0, min(1.0, float(msg["progress"])))
                    except (TypeError, ValueError):
                        pass
                if msg.get("msg"):
                    st["progress_msg"] = str(msg["msg"])[:500]
                self._save(lv, force=False)

        peak = {"mb": None}
        stop_sampler = threading.Event()
        if gpu and self.monitor.available:
            def sampler():
                while not stop_sampler.is_set():
                    s = self.monitor.sample()
                    if s and (peak["mb"] is None or s["used_mb"] > peak["mb"]):
                        peak["mb"] = s["used_mb"]
                    stop_sampler.wait(0.25)
            threading.Thread(target=sampler, daemon=True).start()
        t_start = time.time()
        try:
            proc = StepProcess(argv, work, self._env(work, gpu), os.path.join(sdir, "stdout.txt"),
                               os.path.join(sdir, "stderr.txt"), mem_cap_mb=mem_cap, on_progress=on_progress)
        except OSError as e:
            stop_sampler.set()
            return self._fail_step(lv, st, "engine_error", "could not start %s: %s" % (argv[0], e))
        with self.lock:
            lv.proc = proc
            if lv.cancel.is_set():
                proc.stop("cancelled")
        res = proc.wait(deadline=time.monotonic() + timeout, cancel=lv.cancel)
        with self.lock:
            lv.proc = None
        stop_sampler.set()
        t_end = time.time()
        self._log(jid, "step %d %s exited %s%s" % (st["n"], st["name"], res["exit_code"],
                                                   " (%s)" % res["reason"] if res["reason"] else ""))
        for w in res["warnings"]:
            self._log(jid, "warning: " + w)
        tails = 200 if sp["op"] == "script" else 40
        with self.lock:
            st["stdout_tail"] = util.tail_lines(os.path.join(sdir, "stdout.txt"), tails)
            st["stderr_tail"] = util.tail_lines(os.path.join(sdir, "stderr.txt"), tails)
        if sp["engine"] == "comfyui" and res["reason"] in ("timeout", "cancelled", "interrupted"):
            err = self.comfy.interrupt()
            self._log(jid, "ComfyUI /interrupt: %s" % (err or "ok"))
        resp = None
        outcome, error = None, None
        if res["reason"] == "cancelled":
            outcome = "cancelled"
        elif res["reason"] == "interrupted":
            outcome = "interrupted"
        elif res["reason"] == "timeout":
            outcome, error = "failed", {"code": "timeout", "message": "step %s exceeded its %d s timeout; process tree killed, partial outputs kept" % (st["name"], timeout)}
        else:
            resp = util.read_json(os.path.join(sdir, "response.json")) if os.path.isfile(os.path.join(sdir, "response.json")) else None
            cap_hit = res["ram_peak_mb"] is not None and mem_cap and res["exit_code"] != 0 and res["ram_peak_mb"] >= mem_cap * 0.98
            if cap_hit:
                outcome, error = "failed", {"code": "engine_error", "message": "memory cap exceeded (%d MB, cap %d MB)" % (res["ram_peak_mb"], mem_cap)}
            elif not isinstance(resp, dict) or resp.get("schema") != "harness.step-response/1" or not isinstance(resp.get("ok"), bool):
                tail = util.tail_lines(os.path.join(sdir, "stderr.txt"), 40)
                outcome, error = "failed", {"code": "engine_crashed",
                                            "message": "engine exited with code %s and %s response.json. stderr tail:\n%s" % (
                                                res["exit_code"], "no" if resp is None else "an unparsable", "\n".join(tail)),
                                            "detail": {"exit_code": res["exit_code"], "stderr_tail": tail}}
            elif not resp["ok"]:
                e = resp.get("error") or {}
                code = e.get("code") if e.get("code") in ADAPTER_CODES else "engine_error"
                error = {"code": code, "message": str(e.get("message") or "adapter reported failure")}
                if "detail" in e:
                    error["detail"] = e["detail"]
                outcome = "failed"
            else:
                outcome = "done"
        outputs = []
        if outcome == "done":
            try:
                outputs = self._collect_outputs(jd, out_dir, resp, sp)
            except ApiError as e:
                outcome, error = "failed", {"code": "outputs_missing", "message": e.reason}
        # OOM -> one retry with the op's low_vram variant, only when the caller asked (§13).
        opdef = eng.op(sp["op"]) or {}
        if (outcome == "failed" and error["code"] == "cuda_oom" and sp.get("on_oom") == "low_vram"
                and opdef.get("low_vram") and not params_override):
            self._log(jid, "step %s: cuda_oom, retrying once with low_vram params %s" % (st["name"], opdef["low_vram"]["params"]))
            with self.lock:
                st.setdefault("progress_msg", "")
                st["progress_msg"] = "cuda_oom: retrying with low_vram"
            return self._exec_step(lv, idx, eng, cls, attempt_start, t_queued, time.time(), opdef["low_vram"]["params"])
        # manifest
        info = eng.installed_info() or {}
        mstep = {"n": st["n"], "name": st["name"], "engine": sp["engine"], "engine_version": eng.doc["version"],
                 "engine_commit": eng.doc.get("source", {}).get("commit"),
                 "env_lock_sha256": info.get("lock_sha256") if eng.kind != "daemon-venv" else None,
                 "packages": {k: str(v) for k, v in ((resp or {}).get("versions") or {}).items()},
                 "op": sp["op"], "params": params, "seed": sp["seed"],
                 "deterministic": bool(opdef.get("deterministic", False)), "lock_class": cls,
                 "models": [], "inputs": in_manifest,
                 "outputs": [{k: o[k] for k in ("name", "path", "kind", "sha256", "bytes")} for o in outputs],
                 "timings_s": {"queued": round(max(0.0, t_granted - t_queued), 3), "run": round(t_end - t_start, 3),
                               "total": round(t_end - t_queued, 3)},
                 "ram_peak_mb": res["ram_peak_mb"], "exit_code": res["exit_code"] if res["exit_code"] is not None else -1,
                 "attempt": doc["attempt"], "script_sha256": script_sha}
        if cls == "gpu":
            mstep["timings_s"]["waited_gpu"] = mstep["timings_s"]["queued"]
        secs = ((resp or {}).get("metrics") or {}).get("seconds") or {}
        if isinstance(secs, (int, float)):
            secs = {"run": secs}       # a bare number is the run time, not a contract violation
        elif not isinstance(secs, dict):
            secs = {}
        for k in ("load", "run"):
            if isinstance(secs.get(k), (int, float)) and secs[k] >= 0:
                mstep["timings_s"][k] = secs[k]
        if peak["mb"] is not None:
            mstep["vram_mb"] = {"device_peak": peak["mb"]}
            if self.monitor.baseline_mb is not None:
                mstep["vram_mb"]["baseline"] = int(self.monitor.baseline_mb)
            tp = ((resp or {}).get("metrics") or {}).get("torch_peak_alloc_mb")
            if isinstance(tp, (int, float)):
                mstep["vram_mb"]["torch_peak_alloc"] = int(tp)
        for mid, path in models.items():
            if os.path.isfile(path):
                mstep["models"].append({"id": mid, "file": path, "sha256": self.hc.sha256(path), "bytes": os.path.getsize(path)})
        if os.path.isfile(os.path.join(sdir, "graph.json")):
            mstep["graph"] = util.relposix(os.path.join(sdir, "graph.json"), jd)
        if params_override:
            mstep["params"] = dict(params, _low_vram_retry=True)
        self._manifest_step(jid, mstep)
        with self.lock:
            st["finished_at"] = util.now_iso()
            lv.step_n = None
            if outcome == "done":
                st.update(state="done", progress=1.0, outputs=outputs, error=None)
                if resp.get("warnings"):
                    st["progress_msg"] = "; ".join(str(w) for w in resp["warnings"])[:500]
            elif outcome == "cancelled":
                st.update(state="cancelled")
                doc.update(state="cancelled", finished_at=util.now_iso(), position=None, holder_ahead=None,
                           state_reason="cancelled by request during step %d %s" % (st["n"], st["name"]))
                self._log(jid, doc["state_reason"])
            elif outcome == "interrupted":
                st.update(state="interrupted", progress_msg=res["reason_msg"] or "interrupted")
                doc.update(state="interrupted", position=None, holder_ahead=None, state_reason=res["reason_msg"])
                self._log(jid, "interrupted: %s" % res["reason_msg"])
            else:
                st.update(state="failed", error=error)
                if not st.get("continue_on_error"):
                    doc["error"] = dict(error, step=st["n"])
                self._log(jid, "step %s failed: %s %s" % (st["name"], error["code"], error["message"][:300]))
            self._save(lv)
            if sp["op"] == "install" or (doc["kind"] == "install" and eng.doc.get("health", {}).get("op") == sp["op"]):
                if sp["op"] != "install":
                    self.reg.health[eng.id] = {"ok": outcome == "done", "at": util.now_iso(),
                                               "error": None if outcome == "done" else (error or {}).get("message", outcome)}
                    ip = os.path.join(eng.install_dir, "installed.json")
                    info = util.read_json(ip)
                    if info is not None:
                        info["health"] = self.reg.health[eng.id]
                        util.write_json_atomic(ip, info)
        return outcome

    def _fail_step(self, lv, st, code, msg):
        with self.lock:
            st.update(state="failed", finished_at=util.now_iso(), error={"code": code, "message": msg})
            if not st.get("continue_on_error"):
                lv.doc["error"] = {"code": code, "message": msg, "step": st["n"]}
            lv.step_n = None
            self._log(lv.doc["id"], "step %s failed: %s %s" % (st["name"], code, msg))
            self._save(lv)
        return "failed"

    def _collect_outputs(self, jd, out_dir, resp, sp):
        outs = []
        real_out = os.path.realpath(out_dir)
        # outputs may live under the step's outputs\ or previews\ (render_previews writes views there)
        real_prev = os.path.realpath(os.path.join(os.path.dirname(out_dir), "previews"))
        seen = set()
        for o in resp.get("outputs") or []:
            if not isinstance(o, dict) or not isinstance(o.get("path"), str) or not isinstance(o.get("name"), str):
                raise ApiError(400, "outputs_missing", "malformed output entry %r" % (o,))
            p = o["path"] if os.path.isabs(o["path"]) else os.path.join(out_dir, o["path"])
            rp = os.path.realpath(p)
            if not (rp.startswith(real_out + os.sep) or rp.startswith(real_prev + os.sep)):
                raise ApiError(400, "outputs_missing", "output %s (%s) is not under the step's outputs or previews dir" % (o["name"], o["path"]))
            if not os.path.isfile(rp):
                raise ApiError(400, "outputs_missing", "output %s was reported but %s does not exist" % (o["name"], o["path"]))
            if o["name"] in seen:
                raise ApiError(400, "outputs_missing", "duplicate output name %s" % o["name"])
            seen.add(o["name"])
            ref = self.hc.file_ref(rp, jd, o.get("kind"))
            ref["name"] = o["name"]
            outs.append(ref)
        for d in sp.get("outputs") or []:
            p = util.safe_join(out_dir, d)
            if not os.path.isfile(p):
                raise ApiError(400, "outputs_missing", "the script did not write declared output %s" % d)
            if not any(os.path.realpath(p) == os.path.realpath(os.path.join(jd, *x["path"].split("/"))) for x in outs):
                ref = self.hc.file_ref(p, jd)
                ref["name"] = d.replace("\\", "/")
                outs.append(ref)
        return outs

    def _manifest_step(self, jid, mstep):
        mp = os.path.join(self.job_dir(jid), "manifest.json")
        with self.lock:
            man = util.read_json(mp)
            man["steps"] = [s for s in man["steps"] if s["n"] != mstep["n"]] + [mstep]
            man["steps"].sort(key=lambda s: s["n"])
            man["parents"] = list(self.live[jid].doc["parents"])
            util.write_json_atomic(mp, man)

    def _finalise_outputs(self, lv):
        """Finals into outputs/ (hardlinks), previews/, validation/; manifest outputs (call with lock)."""
        doc = lv.doc
        jd = self.job_dir(doc["id"])
        finals = doc["spec"].get("finals")
        chosen = []
        if finals:
            for f in finals:
                sname, oname = f.split("/", 1)
                st = next((s for s in doc["steps"] if s["name"] == sname), None)
                o = next((o for o in (st or {}).get("outputs", []) if o["name"] == oname), None)
                if o:
                    chosen.append((st, o))
        else:
            last = next((s for s in reversed(doc["steps"]) if s["state"] == "done" and s["outputs"]), None)
            chosen = [(last, o) for o in last["outputs"]] if last else []
        names = set()
        outs = []
        old = {o["name"]: o for o in doc["outputs"]}
        for st, o in chosen:
            name = o["name"] if o["name"] not in names else "%s_%s" % (st["name"], o["name"])
            names.add(name)
            fn = os.path.basename(o["path"])
            if any(x["path"] == "outputs/" + fn for x in outs):
                fn = "%s_%s" % (st["name"], fn)
            src = os.path.join(jd, *o["path"].split("/"))
            dst = os.path.join(jd, "outputs", fn)
            util.link_or_copy(src, dst)
            entry = {"name": name, "path": "outputs/" + fn, "kind": o["kind"], "final": True,
                     "library": (old.get(name) or {}).get("library")}
            outs.append(dict(entry, sha256=o["sha256"]))
            if o["kind"] in ("validation/json", "json/validation") or o["kind"].startswith("report/validation"):
                vdst = os.path.join(jd, "validation", "%s.json" % st["name"])
                util.link_or_copy(src, vdst)
                doc["validation"] = util.relposix(vdst, jd)
        doc["outputs"] = [{k: v for k, v in e.items() if k != "sha256"} for e in outs]
        previews = []
        for st in doc["steps"]:
            pdir = os.path.join(jd, "steps", "%03d-%s" % (st["n"], st["name"]), "previews")
            if st["state"] == "done" and os.path.isdir(pdir):
                files = sorted(os.listdir(pdir))
                if files:
                    previews = [(pdir, f) for f in files]
        doc["previews"] = []
        for pdir, f in previews:
            dst = os.path.join(jd, "previews", f)
            util.link_or_copy(os.path.join(pdir, f), dst)
            doc["previews"].append("previews/" + f)
        mp = os.path.join(jd, "manifest.json")
        man = util.read_json(mp)
        if man is not None:
            man["outputs"] = [{"name": e["name"], "path": e["path"], "sha256": e["sha256"], "kind": e["kind"],
                               "final": True, "library": e["library"]} for e in outs]
            man["finished_at"] = doc.get("finished_at")
            man["parents"] = list(doc["parents"])
            util.write_json_atomic(mp, man)

    def _record_benchmarks(self, lv):
        man = util.read_json(os.path.join(self.job_dir(lv.doc["id"]), "manifest.json")) or {}
        for ms in man.get("steps", []):
            d = os.path.join(self.cfg.bench_dir, ms["engine"].replace("/", "_"), ms["op"])
            os.makedirs(d, exist_ok=True)
            rec = {"job": lv.doc["id"], "step": ms["name"], "at": util.now_iso(), "params": ms["params"],
                   "seconds": ms["timings_s"].get("run"), "cold": bool(ms["params"].get("cold", False)),
                   "vram_mb": ms.get("vram_mb"), "ram_peak_mb": ms.get("ram_peak_mb")}
            util.write_json_atomic(os.path.join(d, "%s-%s.json" % (time.strftime("%Y%m%dT%H%M%S"), ms["name"])), rec)

    # ------------------------------------------------------------ files
    def files(self, jid, d=None):
        self._load(jid)
        jd = self.job_dir(jid)
        base = util.safe_join(jd, d) if d else jd
        if not os.path.isdir(base):
            raise ApiError(404, "not_found", "job %s has no directory %s" % (jid, d))
        out = []
        for dp, dns, fns in os.walk(base):
            dns[:] = [x for x in dns if x != ".tmp"]
            for fn in sorted(fns):
                if fn.endswith(".part") or fn.startswith(".tmp-"):
                    continue
                p = os.path.join(dp, fn)
                try:
                    out.append(self.hc.file_ref(p, jd))
                except OSError:
                    pass
        out.sort(key=lambda r: r["path"])
        return out

    def file_chunk(self, jid, rel, offset=0, length=None):
        self._load(jid)
        p = util.safe_join(self.job_dir(jid), rel)
        if not os.path.isfile(p):
            raise ApiError(404, "not_found", "job %s has no file %s" % (jid, rel))
        cb = self.cfg["chunk_bytes"]
        length = cb if length is None else length
        if offset < 0 or length < 1 or length > cb:
            raise ApiError(400, "invalid", "offset >= 0 and 1 <= length <= %d" % cb)
        total = os.path.getsize(p)
        with open(p, "rb") as f:
            f.seek(offset)
            data = f.read(length)
        return {"b64": base64.b64encode(data).decode(), "sha256": hashlib.sha256(data).hexdigest(),
                "offset": offset, "length": len(data), "total_bytes": total}

    def log_text(self, jid, offset=0):
        self._load(jid)
        p = os.path.join(self.job_dir(jid), "log.txt")
        try:
            with open(p, "rb") as f:
                f.seek(offset)
                data = f.read(1 << 20)
        except FileNotFoundError:
            data = b""
        return {"offset": offset + len(data), "text": data.decode("utf-8", "replace")}

    # ------------------------------------------------------------ retention (§4.3)
    def sweep(self, now=None):
        now = now or time.time()
        report = {"finalized": [], "deleted": []}
        keep = self.assets.source_jobs()
        c = self._conn()
        try:
            rows = c.execute("SELECT id, state, updated, finished_at, pinned FROM jobs").fetchall()
        finally:
            c.close()
        for jid, state, updated, finished_at, pinned in rows:
            if state == "idle" and now - (updated or now) > self.cfg["open_idle_s"]:
                lv = self._load(jid)
                with self.lock:
                    lv.doc["open"] = False
                    self._finish_done(lv)
                    lv.doc["state_reason"] = "open job idle over %d h: finalized" % (self.cfg["open_idle_s"] // 3600)
                    self._save(lv)
                report["finalized"].append(jid)
                continue
            if state not in TERMINAL or pinned or jid in keep:
                continue
            ended = util.parse_iso(finished_at) if finished_at else updated
            if ended and now - ended > self.cfg["retention_days"] * 86400:
                with self.lock:
                    self.live.pop(jid, None)
                    rmtree(self.job_dir(jid))
                    c = self._conn()
                    try:
                        with c:
                            c.execute("DELETE FROM jobs WHERE id=?", (jid,))
                    finally:
                        c.close()
                report["deleted"].append(jid)
        self.uploads.sweep()
        return report

    # ------------------------------------------------------------ estimates
    def estimates(self, eid, op):
        d = os.path.join(self.cfg.bench_dir, eid.replace("/", "_"), op)
        recs = []
        if os.path.isdir(d):
            for fn in sorted(os.listdir(d)):
                r = util.read_json(os.path.join(d, fn))
                if r and isinstance(r.get("seconds"), (int, float)):
                    recs.append(r)
        if not recs:
            return {"cold": None, "warm": None, "typical": None, "basis": "no benchmark"}
        last = recs[-5:]
        cold = [r["seconds"] for r in recs if r.get("cold")][-5:]
        warm = [r["seconds"] for r in recs if not r.get("cold")][-5:]
        return {"cold": statistics.median(cold) if cold else None, "warm": statistics.median(warm) if warm else None,
                "typical": statistics.median(r["seconds"] for r in last),
                "basis": "benchmark %s, %d runs" % (last[-1]["at"][:10], len(last))}
