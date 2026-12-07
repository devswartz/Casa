"""harnessd HTTP server (§10.1). 127.0.0.1 only, bearer token from
<root>/state/daemon.token, refuses any Origin header and any Host other than
127.0.0.1:<port>."""
import argparse
import hmac
import ipaddress
import json
import logging
import logging.handlers
import os
import re
import secrets
import sys
import threading
import time
import urllib.parse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

from . import API, EXIT_UPDATE, VERSION, util
from .assets import Assets
from .capabilities import Capabilities
from .config import Config
from .engines import Models, Registry
from .gpu import ComfyClient, GpuMonitor, SlotManager
from .hashcache import HashCache
from .hostinfo import HostInfo, head_commit
from .jobs import JobManager
from .power import SleepDetector
from .selfupdate import SelfUpdater
from .uploads import Uploads
from .util import ApiError
from .workflows import Workflows

log = logging.getLogger("harnessd")
MAX_BODY = 16 * 1024 * 1024
JID = r"(hj_[0-9]{8}_[0-9]{6}_[0-9a-f]{6})"


def ensure_token(path):
    if not os.path.isfile(path) or not open(path, encoding="utf-8").read().strip():
        tok = secrets.token_urlsafe(32)
        fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            f.write(tok + "\n")
    with open(path, encoding="utf-8") as f:
        return f.read().strip()


class Daemon:
    """Wires every part together. Tests build one with injected monitor/comfy."""

    def __init__(self, root=None, overrides=None, nvml=None, comfy=None, start_threads=True):
        self.cfg = Config(root, overrides)
        host = self.cfg["host"]
        if not ipaddress.ip_address(host).is_loopback:
            raise SystemExit("harnessd listens on loopback only; refusing host %s" % host)
        self.token = ensure_token(self.cfg.token_file)
        self.started_at = util.now_iso()
        self.hc = HashCache(self.cfg.hashcache_path)
        self.reg = Registry(self.cfg)
        self.models = Models(self.cfg)
        self.workflows = Workflows(self.cfg)
        self.monitor = GpuMonitor(self.cfg, nvml)
        self.comfy = comfy or ComfyClient(self.cfg)
        self.slots = SlotManager(self.cfg, self.monitor, self.comfy)
        self.uploads = Uploads(self.cfg)
        self.assets = Assets(self.cfg, self.cfg.db_path, self.hc)
        self.hostinfo = HostInfo(self.cfg, self.monitor)
        self.jobs = JobManager(self.cfg, self.reg, self.models, self.workflows, self.slots, self.monitor, self.comfy,
                               self.hc, self.uploads, self.assets, self.hostinfo)
        self.caps = Capabilities(self.cfg, self.reg, self.models, self.workflows, self.slots, self.monitor, self.comfy,
                                 self.jobs, self.assets, self.hostinfo)
        self.jobs.on_install_done = lambda doc: self.caps.invalidate()
        self.exit_code = 0
        self.httpd = None
        self.sleep = SleepDetector(self.jobs.on_sleep, self.cfg["sleep_jump_s"], self.cfg["sleep_tick_s"])
        self.updater = SelfUpdater(self.hostinfo.commit, lambda: head_commit(self.cfg.repo_dir),
                                   self.is_busy, self.request_update, self.cfg["selfupdate_check_s"])
        self._stop = threading.Event()
        self.last_sweep = 0.0
        self.jobs.recover()
        if start_threads:
            self.sleep.start()
            self.updater.start()
            threading.Thread(target=self._housekeeping, daemon=True, name="housekeeping").start()
            if self.cfg["health_at_startup"]:
                threading.Thread(target=self.startup_health, daemon=True, name="health").start()

    # -- lifecycle
    def is_busy(self):
        return self.jobs.busy() or self.slots.busy()

    def request_update(self):
        self.exit_code = EXIT_UPDATE
        self.shutdown()

    def shutdown(self):
        self._stop.set()
        self.sleep.stop()
        self.updater.stop()
        if self.httpd is not None:
            threading.Thread(target=self.httpd.shutdown, daemon=True).start()

    def _housekeeping(self):
        while not self._stop.wait(min(60.0, float(self.cfg["retention_check_s"]))):
            try:
                if not self.is_busy() and time.time() - self.last_sweep > 86400:
                    self.gc()
                else:
                    self.uploads.sweep()
            except Exception:  # noqa: BLE001
                log.exception("housekeeping failed")

    def gc(self):
        self.last_sweep = time.time()
        r = self.jobs.sweep()
        log.info("retention sweep: %s", r)
        return r

    def startup_health(self):
        """CPU health ops of installed engines run at start (GPU ones keep the install-time result)."""
        import tempfile
        from .spawn import StepProcess
        for e in list(self.reg.engines.values()):
            h = e.doc.get("health")
            if not h or not e.status()["installed"]:
                continue
            op = e.op(h["op"]) or {}
            if op.get("gpu"):
                continue
            holder = "health:%s" % e.id
            self.slots.acquire("cpu", holder, "health check %s" % e.id)
            try:
                d = tempfile.mkdtemp(prefix="health-%s-" % e.id.replace("/", "_"), dir=self.cfg.tmp_dir)
                req = {"schema": "harness.step-request/1", "job_id": "hj_00000000_000000_000000", "step": 1,
                       "name": "health", "engine": e.id, "op": h["op"], "params": {}, "inputs": {}, "models": {},
                       "dirs": {"work": d, "out": d, "previews": d}, "device": "cpu", "timeout_s": h["timeout_s"]}
                rp = os.path.join(d, "request.json")
                util.write_json_atomic(rp, req)
                env = self.jobs._env(d, False)
                p = StepProcess(e.argv(rp, h["op"]), d, env, os.path.join(d, "stdout.txt"), os.path.join(d, "stderr.txt"))
                res = p.wait(deadline=time.monotonic() + h["timeout_s"])
                resp = util.read_json(os.path.join(d, "response.json"))
                ok = bool(resp and resp.get("ok"))
                err = None if ok else ((resp or {}).get("error") or {}).get("message") or "health exited %s (%s)" % (
                    res["exit_code"], "; ".join(util.tail_lines(os.path.join(d, "stderr.txt"), 5)))
                self.reg.health[e.id] = {"ok": ok, "error": err, "at": util.now_iso()}
                from .assets import rmtree
                rmtree(d)
            except Exception as ex:  # noqa: BLE001
                self.reg.health[e.id] = {"ok": False, "error": "health check could not run: %s" % ex, "at": util.now_iso()}
            finally:
                self.slots.release(holder)
        self.caps.invalidate()

    # -- HTTP
    def serve(self, port=None):
        port = self.cfg["port"] if port is None else port
        handler = make_handler(self)
        self.httpd = ThreadingHTTPServer((self.cfg["host"], port), handler)
        self.httpd.daemon_threads = True
        self.port = self.httpd.server_address[1]
        log.info("harnessd %s listening on %s:%d (root %s, commit %s)", VERSION, self.cfg["host"], self.port,
                 self.cfg.root, (self.hostinfo.commit or "?")[:12])
        return self.httpd

    def health(self):
        return {"ok": True, "api": API, "version": VERSION, "commit": self.hostinfo.commit, "pid": os.getpid(),
                "started_at": self.started_at, "root": self.cfg.root, "update_pending": self.updater.pending,
                "busy": self.is_busy()}


def _int(qs, k, default=None):
    v = qs.get(k, [None])[0]
    if v is None or v == "":
        return default
    try:
        return int(v)
    except ValueError:
        raise ApiError(400, "invalid", "%s must be an integer" % k)


def make_handler(d):
    routes = []

    def route(method, pattern):
        def deco(fn):
            routes.append((method, re.compile("^" + pattern + "$"), fn))
            return fn
        return deco

    @route("GET", r"/v1/health")
    def _health(h, m, qs, body):
        return 200, d.health()

    @route("GET", r"/v1/capabilities")
    def _caps(h, m, qs, body):
        if qs.get("refresh", ["0"])[0] in ("1", "true"):
            d.caps.invalidate()
        return 200, d.caps.build()

    @route("GET", r"/v1/lock")
    def _lock(h, m, qs, body):
        return 200, d.slots.snapshot()

    @route("POST", r"/v1/lock/acquire")
    def _lacq(h, m, qs, body):
        holder, ttl = _lease_body(body)
        return 200, d.slots.lease_acquire(holder, ttl)

    @route("POST", r"/v1/lock/renew")
    def _lren(h, m, qs, body):
        holder, ttl = _lease_body(body)
        v = d.slots.lease_renew(holder, ttl)
        if v is None:
            raise ApiError(404, "not_found", "%s holds no lease (expired or never granted): acquire again" % holder)
        return 200, v

    @route("POST", r"/v1/lock/release")
    def _lrel(h, m, qs, body):
        holder = (body or {}).get("holder")
        if not isinstance(holder, str) or not util.HOLDER_RE.match(holder):
            raise ApiError(400, "invalid", "holder must be imagegen:<job id>")
        return 200, {"holder": holder, "released": d.slots.lease_release(holder)}

    def _lease_body(body):
        body = body or {}
        holder, ttl = body.get("holder"), body.get("ttl_s")
        if not isinstance(holder, str) or not util.HOLDER_RE.match(holder):
            raise ApiError(400, "invalid", "holder must be imagegen:<job id>")
        if not isinstance(ttl, int) or not 1 <= ttl <= d.cfg["lease_ttl_max_s"]:
            raise ApiError(400, "invalid", "ttl_s must be 1..%d" % d.cfg["lease_ttl_max_s"])
        return holder, ttl

    @route("GET", r"/v1/jobs")
    def _jobs(h, m, qs, body):
        owner = qs.get("owner", [None])[0]
        state = qs.get("state", [None])[0]
        limit = _int(qs, "limit", 50)
        if not 1 <= limit <= 200:
            raise ApiError(400, "invalid", "limit must be 1..200")
        return 200, d.jobs.list(owner, state, limit)

    @route("POST", r"/v1/jobs")
    def _submit(h, m, qs, body):
        return 201, d.jobs.submit(body)

    @route("GET", r"/v1/jobs/" + JID)
    def _job(h, m, qs, body):
        return 200, d.jobs.get(m.group(1))

    @route("POST", r"/v1/jobs/" + JID + r"/steps")
    def _steps(h, m, qs, body):
        return 200, d.jobs.append_steps(m.group(1), body or {})

    @route("POST", r"/v1/jobs/" + JID + r"/(cancel|retry|finalize|pin|unpin)")
    def _action(h, m, qs, body):
        jid, a = m.group(1), m.group(2)
        if a == "cancel":
            return 200, d.jobs.cancel(jid)
        if a == "retry":
            return 200, d.jobs.retry(jid)
        if a == "finalize":
            return 200, d.jobs.finalize(jid)
        return 200, d.jobs.pin(jid, a == "pin")

    @route("POST", r"/v1/jobs/" + JID + r"/library")
    def _library(h, m, qs, body):
        return 200, d.jobs.set_library(m.group(1), body or {})

    @route("GET", r"/v1/jobs/" + JID + r"/files")
    def _files(h, m, qs, body):
        return 200, d.jobs.files(m.group(1), qs.get("dir", [None])[0])

    @route("GET", r"/v1/jobs/" + JID + r"/file")
    def _file(h, m, qs, body):
        path = qs.get("path", [None])[0]
        if not path:
            raise ApiError(400, "invalid", "path is required")
        return 200, d.jobs.file_chunk(m.group(1), path, _int(qs, "offset", 0), _int(qs, "length"))

    @route("GET", r"/v1/jobs/" + JID + r"/manifest")
    def _manifest(h, m, qs, body):
        d.jobs.get(m.group(1))
        return 200, util.read_json(os.path.join(d.jobs.job_dir(m.group(1)), "manifest.json"))

    @route("GET", r"/v1/jobs/" + JID + r"/log")
    def _log(h, m, qs, body):
        return 200, d.jobs.log_text(m.group(1), _int(qs, "offset", 0))

    @route("POST", r"/v1/uploads")
    def _up(h, m, qs, body):
        return 201, d.uploads.create(body or {})

    @route("PUT", r"/v1/uploads/(up_[0-9a-f]{16})")
    def _put(h, m, qs, body):
        data = d.uploads.decode_body(h._raw, h.headers.get("Content-Type"))
        return 200, d.uploads.put(m.group(1), _int(qs, "offset"), data)

    @route("POST", r"/v1/uploads/(up_[0-9a-f]{16})/finish")
    def _fin(h, m, qs, body):
        return 200, d.uploads.finish(m.group(1), (body or {}).get("sha256"))

    @route("GET", r"/v1/assets")
    def _assets(h, m, qs, body):
        return 200, d.assets.list(qs.get("kind", [None])[0], qs.get("q", [None])[0])

    @route("GET", r"/v1/assets/(as_[a-z0-9_-]+)")
    def _asset(h, m, qs, body):
        return 200, d.assets.get(m.group(1))

    @route("POST", r"/v1/assets")
    def _asset_add(h, m, qs, body):
        body = body or {}
        jid = body.get("from_job") or body.get("job")
        if not isinstance(jid, str):
            raise ApiError(400, "invalid", "from_job is required")
        job = d.jobs.get(jid)
        doc = d.assets.add(d.jobs.job_dir(jid), jid, body, body.get("created_by") or job["saved_by"])
        d.caps.invalidate()
        return 201, doc

    @route("DELETE", r"/v1/assets/(as_[a-z0-9_-]+)")
    def _asset_rm(h, m, qs, body):
        return 200, d.assets.remove(m.group(1))

    @route("POST", r"/v1/admin/gc")
    def _gc(h, m, qs, body):
        return 200, d.gc()

    class Handler(BaseHTTPRequestHandler):
        server_version = "harnessd/" + VERSION
        protocol_version = "HTTP/1.1"

        def log_message(self, fmt, *args):
            log.debug("%s %s", self.address_string(), fmt % args)

        def _send(self, status, obj):
            raw = json.dumps(obj).encode()
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(raw)))
            self.end_headers()
            self.wfile.write(raw)

        def _guard(self):
            if self.headers.get("Origin") is not None:
                raise ApiError(403, "forbidden", "requests with an Origin header are refused (browsers may not call harnessd)")
            want = "127.0.0.1:%d" % d.port
            if self.headers.get("Host") != want:
                raise ApiError(403, "forbidden", "Host must be %s" % want)
            auth = self.headers.get("Authorization") or ""
            tok = auth[7:].strip() if auth.startswith("Bearer ") else ""
            if not tok or not hmac.compare_digest(tok.encode(), d.token.encode()):
                raise ApiError(401, "forbidden", "missing or wrong bearer token (%s)" % d.cfg.token_file)

        def _handle(self, method):
            try:
                self._guard()
                n = int(self.headers.get("Content-Length") or 0)
                if n > MAX_BODY:
                    raise ApiError(413, "too_large", "body over %d bytes" % MAX_BODY)
                self._raw = self.rfile.read(n) if n else b""
                u = urllib.parse.urlsplit(self.path)
                qs = urllib.parse.parse_qs(u.query)
                body = None
                if self._raw and method != "PUT":
                    try:
                        body = json.loads(self._raw)
                    except ValueError:
                        raise ApiError(400, "invalid", "body is not JSON")
                for meth, rx, fn in routes:
                    mm = rx.match(u.path)
                    if mm and meth == method:
                        status, obj = fn(self, mm, qs, body)
                        return self._send(status, obj)
                if any(rx.match(u.path) for _m, rx, _f in routes):
                    raise ApiError(405, "invalid", "method %s not allowed on %s" % (method, u.path))
                raise ApiError(404, "not_found", "no route %s %s" % (method, u.path))
            except ApiError as e:
                return self._send(e.status, e.body())
            except Exception as e:  # noqa: BLE001
                log.exception("request failed")
                return self._send(500, {"error": "invalid", "reason": "harnessd internal error: %r" % (e,)})

        def do_GET(self):
            self._handle("GET")

        def do_POST(self):
            self._handle("POST")

        def do_PUT(self):
            self._handle("PUT")

        def do_DELETE(self):
            self._handle("DELETE")

    return Handler


def setup_logging(cfg, verbose=False):
    root = logging.getLogger()
    root.setLevel(logging.DEBUG if verbose else logging.INFO)
    fh = logging.handlers.RotatingFileHandler(os.path.join(cfg.logs_dir, "harnessd.log"), maxBytes=10 * 1024 * 1024,
                                              backupCount=5, encoding="utf-8")
    fmt = logging.Formatter("%(asctime)s %(levelname)s %(name)s: %(message)s")
    fh.setFormatter(fmt)
    root.addHandler(fh)
    sh = logging.StreamHandler(sys.stderr)
    sh.setFormatter(fmt)
    root.addHandler(sh)


def main(argv=None):
    ap = argparse.ArgumentParser(prog="harnessd", description="casa image & 3D harness daemon")
    ap.add_argument("--root", help="harness root (default: $HARNESS_ROOT, C:\\harness on Windows, ~/harness elsewhere)")
    ap.add_argument("--port", type=int)
    ap.add_argument("-v", "--verbose", action="store_true")
    a = ap.parse_args(argv)
    d = Daemon(a.root, {"port": a.port} if a.port else None)
    setup_logging(d.cfg, a.verbose)
    httpd = d.serve()
    try:
        httpd.serve_forever(poll_interval=0.5)
    except KeyboardInterrupt:
        pass
    finally:
        d.shutdown()
        httpd.server_close()
    log.info("harnessd exiting with %d", d.exit_code)
    return d.exit_code
