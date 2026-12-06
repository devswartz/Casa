"""GPU side of the daemon (§3.2/§3.3): NVML sampling, the ComfyUI client, and
the slot manager that serialises GPU work (harness steps and imagegen leases)
and runs CPU steps alongside.

NVML is loaded with ctypes (no extra dependency). When it is absent every GPU
number is reported as null with the reason; nothing is ever made up.
"""
import ctypes
import json
import logging
import os
import re
import statistics
import subprocess
import threading
import time
import urllib.error
import urllib.request

from . import util

log = logging.getLogger("harnessd.gpu")


# ---------------------------------------------------------------- NVML

class _Mem(ctypes.Structure):
    _fields_ = [("total", ctypes.c_ulonglong), ("free", ctypes.c_ulonglong), ("used", ctypes.c_ulonglong)]


class _Util(ctypes.Structure):
    _fields_ = [("gpu", ctypes.c_uint), ("memory", ctypes.c_uint)]


class Nvml:
    """Device 0 through NVML. ``available`` False + ``error`` when it cannot load."""

    def __init__(self):
        self.available = False
        self.error = None
        self._lib = None
        self._dev = None
        self._lock = threading.Lock()
        try:
            if util.IS_WINDOWS:
                cands = ["nvml.dll", os.path.join(os.environ.get("ProgramFiles", r"C:\Program Files"),
                                                  "NVIDIA Corporation", "NVSMI", "nvml.dll")]
            else:
                cands = ["libnvidia-ml.so.1", "libnvidia-ml.so"]
            last = None
            for c in cands:
                try:
                    self._lib = ctypes.CDLL(c)
                    break
                except OSError as e:
                    last = e
            if self._lib is None:
                raise OSError("NVML library not found (%s)" % last)
            self._check(self._lib.nvmlInit_v2(), "nvmlInit")
            dev = ctypes.c_void_p()
            self._check(self._lib.nvmlDeviceGetHandleByIndex_v2(0, ctypes.byref(dev)), "nvmlDeviceGetHandleByIndex")
            self._dev = dev
            self.available = True
        except Exception as e:  # noqa: BLE001 - any failure means "no NVML", reported
            self.error = "NVML unavailable: %s" % e

    def _check(self, rc, what):
        if rc != 0:
            raise OSError("%s failed (NVML error %d)" % (what, rc))

    def static(self):
        if not self.available:
            return None
        with self._lock:
            name = ctypes.create_string_buffer(96)
            self._check(self._lib.nvmlDeviceGetName(self._dev, name, 96), "nvmlDeviceGetName")
            drv = ctypes.create_string_buffer(80)
            self._check(self._lib.nvmlSystemGetDriverVersion(drv, 80), "nvmlSystemGetDriverVersion")
            cuda = ctypes.c_int()
            self._check(self._lib.nvmlSystemGetCudaDriverVersion_v2(ctypes.byref(cuda)), "nvmlSystemGetCudaDriverVersion")
            mem = _Mem()
            self._check(self._lib.nvmlDeviceGetMemoryInfo(self._dev, ctypes.byref(mem)), "nvmlDeviceGetMemoryInfo")
        return {"name": name.value.decode("utf-8", "replace"), "driver": drv.value.decode(),
                "cuda_driver": "%d.%d" % (cuda.value // 1000, (cuda.value % 1000) // 10),
                "vram_total_mb": int(mem.total // (1 << 20))}

    def sample(self):
        """One reading {used_mb, free_mb, total_mb, util_pct}, or None."""
        if not self.available:
            return None
        with self._lock:
            mem = _Mem()
            ut = _Util()
            self._check(self._lib.nvmlDeviceGetMemoryInfo(self._dev, ctypes.byref(mem)), "nvmlDeviceGetMemoryInfo")
            self._check(self._lib.nvmlDeviceGetUtilizationRates(self._dev, ctypes.byref(ut)), "nvmlDeviceGetUtilizationRates")
        return {"used_mb": int(mem.used // (1 << 20)), "free_mb": int(mem.free // (1 << 20)),
                "total_mb": int(mem.total // (1 << 20)), "util_pct": int(ut.gpu)}


_PROC_RE = re.compile(r"^\|\s+\d+\s+\S+\s+\S+\s+(\d+)\s+(C\+G|C|G)\s+(.+?)\s+(\S+)\s*\|$")


def gpu_processes():
    """GPU processes from `nvidia-smi`, compute users first; [] if unavailable."""
    try:
        out = subprocess.run(["nvidia-smi"], capture_output=True, text=True, timeout=10,
                             creationflags=0x08000000 if util.IS_WINDOWS else 0).stdout
    except (OSError, subprocess.SubprocessError):
        return []
    procs = []
    for line in out.splitlines():
        m = _PROC_RE.match(line.strip())
        if m:
            name = re.split(r"[\\/]", m.group(3))[-1]
            procs.append({"pid": int(m.group(1)), "type": m.group(2), "name": name, "mem": m.group(4)})
    # WDDM reports no per-process memory ("N/A"), and nvidia-smi lists every desktop app as a
    # graphics (G) client in pid order: put compute users (C, C+G: ComfyUI, games, torch) first so the
    # names in a gpu_busy_devon reason are the likely culprits, not the first three windows.
    procs.sort(key=lambda p: p["type"] == "G")
    return procs


class GpuMonitor:
    """Wraps Nvml with the baseline and the 'is Devon using the GPU' check (§3.3)."""

    def __init__(self, cfg, nvml=None):
        self.cfg = cfg
        self.nvml = nvml if nvml is not None else Nvml()
        self._baseline_path = os.path.join(cfg.state_dir, "gpu.json")
        st = util.read_json(self._baseline_path, {}) or {}
        self.baseline_mb = st.get("baseline_mb")
        self.baseline_at = st.get("baseline_at", 0)
        self.devon_busy = None          # last check result; None = never checked / unknown
        self.devon_reason = None
        self._static = None

    @property
    def available(self):
        return self.nvml.available

    @property
    def error(self):
        return self.nvml.error

    def static(self):
        if self._static is None and self.available:
            try:
                self._static = self.nvml.static()
            except OSError as e:
                self.nvml.error = str(e)
        return self._static

    def sample(self):
        try:
            return self.nvml.sample()
        except OSError as e:
            self.nvml.error = str(e)
            return None

    def note_idle(self, s):
        """Called with a sample taken while no harness/ComfyUI work runs: keeps the baseline current."""
        if not s or s["util_pct"] >= 5:
            return
        stale = time.time() - (self.baseline_at or 0) > 86400
        if self.baseline_mb is None or s["used_mb"] < self.baseline_mb or stale:
            self.baseline_mb, self.baseline_at = s["used_mb"], time.time()
            util.write_json_atomic(self._baseline_path, {"baseline_mb": self.baseline_mb, "baseline_at": self.baseline_at})

    def instant_busy(self, s):
        """Single-reading view for status pages (the grant check samples for devon_sample_s)."""
        busy = s["util_pct"] >= self.cfg["devon_util_pct"]
        if self.baseline_mb is not None:
            busy = busy or s["used_mb"] - self.baseline_mb >= self.cfg["devon_vram_over_baseline_mb"]
        return busy

    def check_devon(self):
        """Sample for devon_sample_s. Returns (busy: bool|None, reason). None = cannot tell (no NVML)."""
        if not self.available:
            self.devon_busy, self.devon_reason = None, self.error
            return None, self.error
        n = max(1, int(float(self.cfg["devon_sample_s"]) / 0.25))
        samples = []
        for i in range(n):
            s = self.sample()
            if s:
                samples.append(s)
            if i < n - 1:
                time.sleep(0.25)
        if not samples:
            self.devon_busy, self.devon_reason = None, self.error
            return None, self.error
        utilm = statistics.mean(x["util_pct"] for x in samples)
        used = max(x["used_mb"] for x in samples)
        busy = utilm >= self.cfg["devon_util_pct"]
        over = None
        if self.baseline_mb is not None:
            over = used - self.baseline_mb
            busy = busy or over >= self.cfg["devon_vram_over_baseline_mb"]
        if busy:
            procs = [p["name"] for p in gpu_processes()][:3]
            reason = "GPU %d%% busy, %d MB used%s%s" % (
                round(utilm), used, "" if over is None else " (+%d MB over idle)" % over,
                (": " + ", ".join(procs)) if procs else "")
        else:
            reason = None
            self.note_idle(samples[-1])
        self.devon_busy, self.devon_reason = busy, reason
        return busy, reason


# ---------------------------------------------------------------- ComfyUI

class ComfyClient:
    """Minimal stdlib client for the existing ComfyUI on 127.0.0.1:8188."""

    def __init__(self, cfg):
        self.url = cfg["comfyui_url"].rstrip("/")
        self.timeout = float(cfg["comfyui_timeout_s"])
        self.last_free = None   # {"at", "ok", "error"}
        self._up_cache = (0.0, None, None)

    def _req(self, method, path, body=None):
        data = json.dumps(body).encode() if body is not None else None
        req = urllib.request.Request(self.url + path, data=data, method=method,
                                     headers={"Content-Type": "application/json"} if data else {})
        with urllib.request.urlopen(req, timeout=self.timeout) as r:
            raw = r.read()
        return json.loads(raw) if raw.strip() else {}

    def queue(self):
        """(up, running_count, error)."""
        try:
            q = self._req("GET", "/queue")
            return True, len(q.get("queue_running") or []), None
        except (OSError, ValueError, urllib.error.URLError) as e:
            return False, 0, "ComfyUI not answering at %s: %s" % (self.url, e)

    def up(self, max_age=5.0):
        t, up, err = self._up_cache
        if time.time() - t > max_age:
            up, _n, err = self.queue()
            self._up_cache = (time.time(), up, err)
        return up, err

    def free(self):
        try:
            self._req("POST", "/free", {"unload_models": True, "free_memory": True})
            self.last_free = {"at": util.now_iso(), "ok": True, "error": None}
        except (OSError, ValueError, urllib.error.URLError) as e:
            self.last_free = {"at": util.now_iso(), "ok": False,
                              "error": "ComfyUI /free failed at %s: %s" % (self.url, e)}
        return self.last_free

    def interrupt(self):
        try:
            self._req("POST", "/interrupt", {})
            return None
        except (OSError, ValueError, urllib.error.URLError) as e:
            return str(e)


# ---------------------------------------------------------------- slots

class Cancelled(Exception):
    pass


class DevonBusy(Exception):
    pass


class _Waiter:
    __slots__ = ("seq", "cls", "holder", "label", "engine", "is_lease", "last_seen", "note", "reserved")

    def __init__(self, seq, cls, holder, label, engine, is_lease):
        self.seq, self.cls, self.holder, self.label, self.engine = seq, cls, holder, label, engine
        self.is_lease = is_lease
        self.last_seen = time.monotonic()
        self.note = None
        self.reserved = False


class SlotManager:
    """FIFO slots per lock class. GPU holders are harness steps/jobs and imagegen
    leases; before a harness GPU grant the manager checks ComfyUI's own queue
    (an unleased run = `comfyui:external`) and whether Devon is using the GPU.
    """

    def __init__(self, cfg, monitor, comfy, logger=None):
        self.cfg = cfg
        self.monitor = monitor
        self.comfy = comfy
        self.log = logger or log
        self.cv = threading.Condition()
        self.cap = {"gpu": int(cfg["gpu_slots"]), "cpu": int(cfg["cpu_slots"])}
        self.holders = {}      # holder -> dict(cls, label, since, since_iso, engine, lease_expires)
        self.waiters = []      # FIFO list of _Waiter
        self._seq = 0
        self.last_gpu_engine = None   # engine id of the previous GPU holder ("comfyui" for imagegen)
        self.events = []       # short history of lease drops etc. (for /v1/lock)

    # -- helpers (call with cv held)
    def _used(self, cls):
        return sum(1 for h in self.holders.values() if h["cls"] == cls)

    def _first(self, cls):
        for w in self.waiters:
            if w.cls == cls:
                return w
        return None

    def _gpu_holder_label(self):
        hs = [h for h in self.holders.values() if h["cls"] == "gpu"]
        return hs[0]["label"] if hs else None

    def _expire(self):
        now = time.monotonic()
        for k, h in list(self.holders.items()):
            if h.get("lease_expires") is not None and h["lease_expires"] < now:
                del self.holders[k]
                self._event("lease %s expired after %ds without renew; dropped" % (k, h["ttl_s"]))
                self.cv.notify_all()
        for w in list(self.waiters):
            if w.is_lease and now - w.last_seen > float(self.cfg["lease_waiter_s"]):
                self.waiters.remove(w)
                self.cv.notify_all()

    def _event(self, msg):
        self.log.info(msg)
        self.events = (self.events + [{"at": util.now_iso(), "msg": msg}])[-20:]

    def _grant(self, w, lease_ttl=None):
        self.waiters.remove(w)
        h = {"cls": w.cls, "label": w.label, "since": time.monotonic(), "since_iso": util.now_iso(),
             "engine": w.engine, "lease_expires": None}
        if lease_ttl is not None:
            h["lease_expires"] = time.monotonic() + lease_ttl
            h["ttl_s"] = lease_ttl
        self.holders[w.holder] = h
        if w.cls == "gpu":
            self.last_gpu_engine = w.engine
        self.cv.notify_all()

    def position(self, holder):
        with self.cv:
            for w in self.waiters:
                if w.holder == holder:
                    return sum(1 for x in self.waiters if x.cls == w.cls and x.seq < w.seq)
        return None

    # -- harness steps
    def acquire(self, cls, holder, label, engine=None, cancel=None, status=None,
                check_gpu=True, wait_for_gpu_s=0, devon_strict=False):
        """Block until a `cls` slot is granted to `holder`.

        status(state, position, holder_ahead) is called whenever the wait changes.
        Raises Cancelled (cancel event set) or DevonBusy (GPU is Devon's and
        the caller did not ask to wait, or the wait ran out).
        """
        with self.cv:
            self._seq += 1
            w = _Waiter(self._seq, cls, holder, label, engine, False)
            self.waiters.append(w)
        wait_state = "waiting_gpu" if cls == "gpu" else "queued"
        deadline = time.monotonic() + max(0, int(wait_for_gpu_s or 0))
        last = None
        next_check = 0.0
        try:
            while True:
                with self.cv:
                    self._expire()
                    if cancel is not None and cancel.is_set():
                        raise Cancelled()
                    first = self._first(cls) is w
                    free = self._used(cls) < self.cap[cls]
                    if not (first and free and time.monotonic() >= next_check):
                        pos = sum(1 for x in self.waiters if x.cls == cls and x.seq < w.seq)
                        ahead = w.note or (self._gpu_holder_label() if cls == "gpu" else None)
                        if not ahead and cls == "gpu" and not first:
                            ahead = self._first(cls).label
                        cur = (wait_state, pos, ahead)
                        if cur != last and status:
                            status(*cur)
                        last = cur
                        self.cv.wait(0.5)
                        continue
                    if cls == "cpu" or not check_gpu:
                        self._grant(w)
                        break
                    w.reserved = True
                # GPU pre-grant checks run outside the condition lock while this
                # waiter stays first in line (nobody behind it can pass).
                note = None
                if engine != "comfyui":
                    up, running, _err = self.comfy.queue()
                    if up and running and not any(h.get("lease_expires") is not None for h in self.holders.values()):
                        note = "comfyui:external (a ComfyUI run no lease accounts for)"
                if note is None:
                    busy, reason = self.monitor.check_devon()
                    if busy:
                        note = "Devon (%s)" % reason
                        if devon_strict or not wait_for_gpu_s or time.monotonic() >= deadline:
                            raise DevonBusy(reason)
                with self.cv:
                    w.reserved = False
                    if note is None and self._used("gpu") < self.cap["gpu"]:
                        self._free_before(engine)
                        self._grant(w)
                        break
                    w.note = note
                    recheck = float(self.cfg["devon_recheck_s"] if note and note.startswith("Devon")
                                    else self.cfg["external_comfy_recheck_s"])
                    next_check = time.monotonic() + recheck
                    if status:
                        pos = sum(1 for x in self.waiters if x.cls == cls and x.seq < w.seq)
                        status(wait_state, pos, note)
                        last = (wait_state, pos, note)
        except BaseException:
            with self.cv:
                if w in self.waiters:
                    self.waiters.remove(w)
                self.cv.notify_all()
            raise
        if status:
            status("running", None, None)

    def _free_before(self, engine):
        """VRAM release (§3.3): ComfyUI keeps models after its runs; free them before
        a non-ComfyUI step. Warm reuse: comfyui after comfyui/imagegen skips /free."""
        if engine == "comfyui":
            return
        if self.last_gpu_engine == "comfyui":
            r = self.comfy.free()
            if not r["ok"]:
                self._event(r["error"] + " (continuing: a down ComfyUI holds no VRAM worth freeing)")

    def release(self, holder):
        with self.cv:
            self.holders.pop(holder, None)
            self.cv.notify_all()

    # -- imagegen leases (§3.3)
    def lease_acquire(self, holder, ttl_s):
        with self.cv:
            self._expire()
            if holder in self.holders:
                h = self.holders[holder]
                h["lease_expires"] = time.monotonic() + ttl_s
                h["ttl_s"] = ttl_s
                return self._lease_view(holder, True)
            w = next((x for x in self.waiters if x.holder == holder), None)
            if w is None:
                self._seq += 1
                w = _Waiter(self._seq, "gpu", holder, "imagegen job %s" % holder.split(":", 1)[1], "comfyui", True)
                self.waiters.append(w)
            w.last_seen = time.monotonic()
            if self._first("gpu") is w and not w.reserved and self._used("gpu") < self.cap["gpu"]:
                self._grant(w, lease_ttl=ttl_s)
                self._event("lease granted to %s (ttl %ds)" % (holder, ttl_s))
                return self._lease_view(holder, True)
            return self._lease_view(holder, False, w)

    def lease_renew(self, holder, ttl_s):
        with self.cv:
            self._expire()
            h = self.holders.get(holder)
            if h is None or h.get("lease_expires") is None:
                return None
            h["lease_expires"] = time.monotonic() + ttl_s
            h["ttl_s"] = ttl_s
            return self._lease_view(holder, True)

    def lease_release(self, holder):
        with self.cv:
            h = self.holders.get(holder)
            released = h is not None and h.get("lease_expires") is not None
            if released:
                del self.holders[holder]
            self.waiters = [w for w in self.waiters if w.holder != holder]
            self.cv.notify_all()
            return released

    def _lease_view(self, holder, granted, w=None):
        h = self.holders.get(holder)
        v = {"holder": holder, "granted": granted, "position": None, "holder_ahead": None, "expires_in_s": None}
        if granted:
            v["expires_in_s"] = round(h["lease_expires"] - time.monotonic(), 1)
        else:
            v["position"] = sum(1 for x in self.waiters if x.cls == "gpu" and x.seq < w.seq)
            ahead = self._gpu_holder_label()
            if not ahead:
                f = self._first("gpu")
                ahead = f.label if f is not None and f is not w else None
            v["holder_ahead"] = ahead
        return v

    # -- status
    def snapshot(self):
        with self.cv:
            self._expire()
            gpu = [(k, h) for k, h in self.holders.items() if h["cls"] == "gpu"]
            return {
                "holder": gpu[0][1]["label"] if gpu else None,
                "since": gpu[0][1]["since_iso"] if gpu else None,
                "queue": sum(1 for w in self.waiters if w.cls == "gpu"),
                "holders": [{"holder": k, "class": h["cls"], "label": h["label"], "since": h["since_iso"],
                             "lease": h.get("lease_expires") is not None} for k, h in self.holders.items()],
                "waiting": [{"holder": w.holder, "class": w.cls, "label": w.label, "note": w.note}
                            for w in self.waiters],
                "last_free": self.comfy.last_free,
                "events": list(self.events),
            }

    def busy(self):
        with self.cv:
            self._expire()
            return bool(self.holders or self.waiters)
