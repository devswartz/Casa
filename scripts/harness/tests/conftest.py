"""Fixtures for the WP1 daemon tests: a real harnessd on 127.0.0.1:<ephemeral>
with a temp root, the fake engine, and injected NVML / ComfyUI doubles."""
import ctypes
import http.client
import json
import os
import sys
import threading
import time
from pathlib import Path

import pytest
from jsonschema import Draft202012Validator
from referencing import Registry, Resource

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

SCHEMAS = ROOT / "schemas"
_schemas = {p.name: json.loads(p.read_text(encoding="utf-8")) for p in SCHEMAS.glob("*.schema.json")}
REGISTRY = Registry().with_resources(
    [(s["$id"], Resource.from_contents(s)) for s in _schemas.values()]
    + [(n, Resource.from_contents(s)) for n, s in _schemas.items()])


def pid_alive(pid):
    """True while process `pid` runs. Windows: os.kill(pid, 0) would TerminateProcess it, so ask
    OpenProcess + WaitForSingleObject. Linux: signal 0, and a zombie counts as dead."""
    if os.name == "nt":
        k32 = ctypes.WinDLL("kernel32", use_last_error=True)
        k32.OpenProcess.restype = ctypes.c_void_p
        h = k32.OpenProcess(0x00100000 | 0x1000, False, int(pid))   # SYNCHRONIZE | QUERY_LIMITED_INFORMATION
        if not h:
            return False
        try:
            return k32.WaitForSingleObject(ctypes.c_void_p(h), 0) == 0x102   # WAIT_TIMEOUT: still running
        finally:
            k32.CloseHandle(ctypes.c_void_p(h))
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    try:
        return open("/proc/%d/stat" % pid).read().split()[2] != "Z"
    except OSError:
        return False


def schema_validator(name):
    """'job' -> job.schema.json; 'api.<def>' -> api.schema.json#/$defs/<def>."""
    if name.startswith("api."):
        return Draft202012Validator({"$ref": "api.schema.json#/$defs/" + name[4:]}, registry=REGISTRY)
    return Draft202012Validator(_schemas[name + ".schema.json"], registry=REGISTRY)


def assert_valid(name, doc):
    errs = sorted(schema_validator(name).iter_errors(doc), key=lambda e: list(e.path))
    assert not errs, "\n".join("%s: %s" % (list(e.path), e.message) for e in errs[:10])


class FakeNvml:
    def __init__(self):
        self.available = True
        self.error = None
        self.used_mb = 800
        self.util_pct = 2
        self.samples = 0

    def static(self):
        return {"name": "Fake RTX 12GB", "driver": "596.51", "cuda_driver": "13.2", "vram_total_mb": 12282}

    def sample(self):
        self.samples += 1
        return {"used_mb": self.used_mb, "free_mb": 12282 - self.used_mb, "total_mb": 12282, "util_pct": self.util_pct}


class NoNvml:
    available = False
    error = "NVML unavailable: libnvidia-ml.so.1 not found (test)"

    def static(self):
        return None

    def sample(self):
        return None


class FakeComfy:
    def __init__(self):
        self.is_up = False
        self.running = 0
        self.frees = []
        self.interrupts = 0
        self.last_free = None

    def queue(self):
        if not self.is_up:
            return False, 0, "ComfyUI not answering (test)"
        return True, self.running, None

    def up(self, max_age=5.0):
        return self.is_up, None if self.is_up else "ComfyUI not answering (test)"

    def free(self):
        self.frees.append(time.time())
        from harnessd import util
        self.last_free = {"at": util.now_iso(), "ok": self.is_up,
                          "error": None if self.is_up else "ComfyUI /free failed (test: down)"}
        return self.last_free

    def interrupt(self):
        self.interrupts += 1
        return None


BASE_OVERRIDES = {"devon_sample_s": 0.0, "devon_recheck_s": 0.2, "external_comfy_recheck_s": 0.2,
                  "disabled_engines": [], "disk_floor_gb": 0, "selfupdate_check_s": 3600,
                  "health_at_startup": False, "lease_waiter_s": 5.0, "machine": "testbox"}


class Client:
    def __init__(self, port, token):
        self.port, self.token = port, token

    def req(self, method, path, body=None, headers=None, raw=None, token=True):
        c = http.client.HTTPConnection("127.0.0.1", self.port, timeout=60)
        h = {"Host": "127.0.0.1:%d" % self.port}
        if token:
            h["Authorization"] = "Bearer " + (self.token if token is True else token)
        data = raw
        if body is not None:
            data = json.dumps(body).encode()
            h["Content-Type"] = "application/json"
        h.update(headers or {})
        c.request(method, path, body=data, headers=h)
        r = c.getresponse()
        txt = r.read()
        c.close()
        return r.status, (json.loads(txt) if txt else None)

    def get(self, path, **kw):
        return self.req("GET", path, **kw)

    def post(self, path, body=None, **kw):
        return self.req("POST", path, body if body is not None else {}, **kw)

    def submit(self, steps=None, **spec):
        body = {"owner": "runner:ct105/0a1b2c3d", "saved_by": "test", "project": "Tests"}
        if steps is not None:
            body["steps"] = steps
        body.update(spec)
        return self.post("/v1/jobs", body)

    def wait(self, jid, states=("done", "failed", "cancelled", "interrupted", "idle"), timeout=30):
        t0 = time.time()
        while time.time() - t0 < timeout:
            s, j = self.get("/v1/jobs/" + jid)
            assert s == 200, j
            if j["state"] in states:
                return j
            time.sleep(0.05)
        raise AssertionError("job %s still %s after %ss" % (jid, j["state"], timeout))


class Harness:
    """A running daemon; restart() builds a fresh Daemon on the same root."""

    def __init__(self, root, overrides=None, nvml=None):
        self.root = str(root)
        self.overrides = dict(BASE_OVERRIDES, **(overrides or {}))
        self.nvml = nvml or FakeNvml()
        self.comfy = FakeComfy()
        self.d = None
        self.start()

    def start(self):
        from harnessd.server import Daemon
        self.d = Daemon(self.root, self.overrides, nvml=self.nvml, comfy=self.comfy)
        self.httpd = self.d.serve(port=0)
        self.t = threading.Thread(target=self.httpd.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True)
        self.t.start()
        self.c = Client(self.d.port, self.d.token)

    def stop(self):
        self.d.shutdown()
        self.httpd.server_close()
        self.t.join(5)

    def crash(self):
        """Simulate the daemon dying: the old JobManager stops writing (a dead process
        writes nothing), then its step trees die (the Job Object does that on Windows)."""
        jm = self.d.jobs
        jm._save = lambda *a, **k: None
        jm._manifest_step = lambda *a, **k: None
        jm._log = lambda *a, **k: None
        jm.on_install_done = None
        for lv in list(jm.live.values()):
            if lv.proc is not None:
                lv.proc.kill_tree()
        self.stop()

    def restart(self):
        self.crash()
        self.start()


@pytest.fixture
def harness(tmp_path):
    h = Harness(tmp_path / "root")
    yield h
    h.stop()


@pytest.fixture
def make_harness(tmp_path):
    made = []

    def mk(overrides=None, nvml=None, name="root"):
        h = Harness(tmp_path / name, overrides, nvml)
        made.append(h)
        return h
    yield mk
    for h in made:
        try:
            h.stop()
        except Exception:
            pass
