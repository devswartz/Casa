"""Smoke test for a live harnessd on Windows (homepc), run with the daemon venv's Python:

    C:\\harness\\daemon\\venv\\Scripts\\python.exe smoke-harness.py [--root C:\\harness] [--only a,b] [--selfupdate]

Needs the fake engine enabled (state\\config.json {"disabled_engines": []}, then restart the task)
and the daemon running under the casa-harness task (the kill test relies on the supervisor).
Never uses the GPU: fake CPU ops only; the Devon check only reads NVML. Prints one
PASS/FAIL line per check plus the readings, and exits 1 if anything failed.

--selfupdate also proves exit 42: it makes an empty commit in the checkout, waits for the daemon
to restart on it, then resets the commit away (which restarts it once more).
"""
import argparse
import glob
import http.client
import json
import os
import subprocess
import sys
import time

HERE = os.path.dirname(os.path.abspath(__file__))
HARNESS = os.path.dirname(HERE)
sys.path.insert(0, HARNESS)
NOWIN = 0x08000000
RESULTS = []


def ps(cmd):
    r = subprocess.run(["powershell.exe", "-NoProfile", "-NonInteractive", "-Command", cmd], capture_output=True,
                       text=True, timeout=60, creationflags=NOWIN)
    return r.stdout.strip()


def procs():
    """pid -> {ppid, name, cmd, prio} for every process (one CIM query)."""
    out = ps("Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,Name,CommandLine,Priority | "
             "ConvertTo-Json -Compress")
    return {p["ProcessId"]: {"ppid": p["ParentProcessId"], "name": p["Name"], "cmd": p["CommandLine"] or "",
                             "prio": p["Priority"]} for p in json.loads(out)}


def prio_class(pid):
    return ps("(Get-Process -Id %d -ErrorAction SilentlyContinue).PriorityClass" % pid) or "gone"


class Api:
    def __init__(self, root, port):
        self.root, self.port = root, port

    def token(self):
        with open(os.path.join(self.root, "state", "daemon.token"), encoding="utf-8") as f:
            return f.read().strip()

    def req(self, method, path, body=None, token=True, headers=None):
        c = http.client.HTTPConnection("127.0.0.1", self.port, timeout=30)
        h = {"Host": "127.0.0.1:%d" % self.port}
        if token:
            h["Authorization"] = "Bearer " + (self.token() if token is True else token)
        data = None
        if body is not None:
            data = json.dumps(body).encode()
            h["Content-Type"] = "application/json"
        h.update(headers or {})
        c.request(method, path, body=data, headers=h)
        r = c.getresponse()
        txt = r.read()
        c.close()
        try:
            return r.status, json.loads(txt) if txt else None
        except ValueError:
            return r.status, txt[:200]

    def get(self, p, **kw):
        return self.req("GET", p, **kw)

    def post(self, p, body=None, **kw):
        return self.req("POST", p, body if body is not None else {}, **kw)

    def submit(self, steps, **spec):
        body = {"owner": "admin", "saved_by": "smoke-harness.py", "project": "Image-3D harness", "title": "smoke",
                "steps": steps}
        body.update(spec)
        s, j = self.post("/v1/jobs", body)
        if s not in (200, 201, 202):
            raise AssertionError("submit -> %s %s" % (s, j))
        return j["id"]

    def job(self, jid):
        return self.get("/v1/jobs/" + jid)[1]

    def wait(self, jid, states=("done", "failed", "cancelled", "interrupted", "idle"), timeout=60):
        t0 = time.time()
        while time.time() - t0 < timeout:
            try:
                j = self.job(jid)
                if j and j.get("state") in states:
                    return j
            except OSError:
                pass
            time.sleep(0.25)
        raise AssertionError("job %s not in %s after %ss (now %s)" % (jid, states, timeout, (j or {}).get("state")))

    def health(self, timeout=5):
        t0 = time.time()
        while True:
            try:
                s, h = self.get("/v1/health")
                if s == 200:
                    return h
            except OSError:
                pass
            if time.time() - t0 > timeout:
                return None
            time.sleep(0.5)


def check(name, fn):
    t0 = time.time()
    try:
        detail = fn()
        RESULTS.append((name, True))
        print("PASS %-14s %5.1fs  %s" % (name, time.time() - t0, detail or ""), flush=True)
    except Exception as e:  # noqa: BLE001
        RESULTS.append((name, False))
        print("FAIL %-14s %5.1fs  %s: %s" % (name, time.time() - t0, type(e).__name__, e), flush=True)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--root", default=r"C:\harness")
    ap.add_argument("--port", type=int, default=8189)
    ap.add_argument("--only", default="")
    ap.add_argument("--selfupdate", action="store_true")
    a = ap.parse_args()
    api = Api(a.root, a.port)
    only = set(filter(None, a.only.split(",")))
    want = (lambda n: not only or n in only)
    ctl = [sys.executable, os.path.join(HARNESS, "harnessctl.py"), "--root", a.root]

    def t_ctl():
        out = []
        for cmd in (["status"], ["caps"]):
            r = subprocess.run(ctl + cmd, capture_output=True, text=True, timeout=60, creationflags=NOWIN)
            assert r.returncode == 0, "harnessctl %s exit %d: %s" % (cmd[0], r.returncode, r.stderr[-500:])
            print("---- harnessctl %s\n%s" % (cmd[0], r.stdout.rstrip()))
            out.append("%s ok" % cmd[0])
        return ", ".join(out)

    def t_auth():
        res = {}
        res["no token"] = api.get("/v1/health", token=False)[0]
        res["bad token"] = api.get("/v1/health", token="x" * 43)[0]
        res["Origin"] = api.get("/v1/health", headers={"Origin": "http://evil.example"})[0]
        res["Host"] = api.get("/v1/health", headers={"Host": "localhost:%d" % a.port})[0]
        res["good"] = api.get("/v1/health")[0]
        assert res == {"no token": 401, "bad token": 401, "Origin": 403, "Host": 403, "good": 200}, res
        return res

    def t_fake_ok():
        t0 = time.time()
        jid = api.submit([{"engine": "fake", "op": "ok", "params": {"msg": "hello from homepc"}}])
        j = api.wait(jid, timeout=60)
        assert j["state"] == "done", j
        s, files = api.get("/v1/jobs/%s/files" % jid)
        s2, man = api.get("/v1/jobs/%s/manifest" % jid)
        assert s == 200 and s2 == 200, (s, s2)
        return "%s done in %.1fs; manifest %s" % (jid, time.time() - t0, man.get("schema") if isinstance(man, dict) else man)

    def t_timeout():
        jid = api.submit([{"engine": "fake", "op": "hang", "timeout_s": 3}])
        j = api.wait(jid, timeout=60)
        assert j["state"] == "failed" and (j.get("error") or {}).get("code") == "timeout", (j["state"], j.get("error"))
        return "%s failed/timeout: %s" % (jid, j["error"]["message"][:120])

    def t_cancel():
        jid = api.submit([{"engine": "fake", "op": "spawn_child"}])
        api.wait(jid, states=("running",), timeout=30)
        time.sleep(2)
        mine = [p for p, v in procs().items() if jid in v["cmd"]]
        s, r = api.post("/v1/jobs/%s/cancel" % jid)
        j = api.wait(jid, states=("cancelled",), timeout=30)
        time.sleep(1)
        alive = [p for p in mine if p in procs()]
        assert not alive, "still alive after cancel: %s" % alive
        return "%s cancelled; %d step processes gone" % (jid, len(mine))

    def t_jobobject():
        """spawn_child -> BELOW_NORMAL, then kill harnessd's python: the whole tree dies, the
        supervisor restarts the daemon, the job is interrupted, retry resumes it."""
        h0 = api.health()
        assert h0, "daemon not answering"
        dpid = h0["pid"]
        jid = api.submit([{"engine": "fake", "op": "spawn_child"}])
        api.wait(jid, states=("running",), timeout=30)
        cp = None
        for _ in range(40):
            f = glob.glob(os.path.join(a.root, "jobs", jid, "steps", "*", "outputs", "child.pid")) + \
                glob.glob(os.path.join(a.root, "jobs", jid, "**", "child.pid"), recursive=True)
            if f:
                cp = int(open(f[0]).read().strip())
                break
            time.sleep(0.25)
        assert cp, "no child.pid written"
        pt = procs()
        tree = sorted(set([p for p, v in pt.items() if jid in v["cmd"]] + [cp]))
        prios = {p: "%s/%s" % (pt.get(p, {}).get("name"), prio_class(p)) for p in tree}
        print("     daemon pid %d (parent %s %s); step tree %s" % (dpid, pt[dpid]["ppid"], pt.get(pt[dpid]["ppid"], {}).get("name"), prios))
        bad = [p for p in tree if "BelowNormal" not in prios[p]]
        assert not bad, "not BELOW_NORMAL: %s" % {p: prios[p] for p in bad}
        RESULTS.append(("below_normal", True))
        print("PASS below_normal          %s" % prios, flush=True)
        t_kill = time.time()
        r = subprocess.run(["taskkill", "/F", "/PID", str(dpid)], capture_output=True, text=True, creationflags=NOWIN)
        print("     taskkill: %s" % (r.stdout.strip() or r.stderr.strip()))
        dead_at = None
        for _ in range(40):
            now = procs()
            alive = [p for p in tree if p in now]
            if not alive:
                dead_at = time.time() - t_kill
                break
            time.sleep(0.25)
        tl = subprocess.run(["tasklist", "/FI", "PID eq %d" % cp], capture_output=True, text=True, creationflags=NOWIN).stdout
        print("     tasklist for grandchild %d: %s" % (cp, " ".join(tl.split())[:160]))
        assert dead_at is not None, "still alive 10 s after the daemon died: %s" % alive
        RESULTS.append(("job_object", True))
        print("PASS job_object            step tree %s dead %.1fs after the daemon was killed" % (tree, dead_at), flush=True)
        # supervisor restart
        h1 = None
        for _ in range(120):
            h1 = api.health(timeout=1)
            if h1 and h1["pid"] != dpid:
                break
            time.sleep(1)
        assert h1 and h1["pid"] != dpid, "supervisor did not restart harnessd within 2 min"
        RESULTS.append(("supervisor", True))
        print("PASS supervisor            new daemon pid %d up %.1fs after the kill" % (h1["pid"], time.time() - t_kill), flush=True)
        j = api.wait(jid, timeout=30)
        assert j["state"] == "interrupted", j["state"]
        print("PASS interrupted           %s: %s" % (jid, j.get("state_reason")), flush=True)
        RESULTS.append(("interrupted", True))
        s, r = api.post("/v1/jobs/%s/retry" % jid)
        assert s in (200, 202), (s, r)
        j = api.wait(jid, states=("running",), timeout=30)
        api.post("/v1/jobs/%s/cancel" % jid)
        j = api.wait(jid, states=("cancelled",), timeout=30)
        return "retry ran (attempt %s) and was cancelled" % j.get("attempt")

    def t_sleep_clocks():
        from harnessd import power
        incl, excl = power._clocks()
        a1, b1 = incl(), excl()
        time.sleep(2)
        a2, b2 = incl(), excl()
        gap = (a2 - a1) - (b2 - b1)
        return ("GetTickCount64 %.1fs, QueryUnbiasedInterruptTime %.1fs, slept since boot %.0fs; "
                "2 s window: +%.3f / +%.3f, gap %.3fs (no sleep -> ~0)" % (a2, b2, a2 - b2, a2 - a1, b2 - b1, gap))

    def t_nvml():
        s, caps = api.get("/v1/capabilities?refresh=1")
        assert s == 200, caps
        g = caps["gpu"]
        assert g["name"] and g["vram_total_mb"] and g["vram_free_mb"] is not None, g
        ap_ = {k: g[k] for k in ("name", "vram_total_mb", "vram_free_mb", "util_pct", "baseline_mb", "devon_busy")}
        print("     unavailable: %s" % caps.get("unavailable"))
        print("     engines: %s" % [(e["id"], e["installed"], e["healthy"], e["health_error"]) for e in caps["engines"]])
        return ap_

    def t_devon():
        from harnessd.config import Config
        from harnessd.gpu import GpuMonitor
        mon = GpuMonitor(Config(a.root))
        t0 = time.time()
        busy, reason = mon.check_devon()
        return "check_devon (%.1fs sample): busy=%s reason=%s baseline=%s MB, now %s" % (
            time.time() - t0, busy, reason, mon.baseline_mb, mon.sample())

    def t_selfupdate():
        src = os.path.dirname(os.path.dirname(HARNESS))
        git = ["git", "-C", src, "-c", "user.name=harness smoke", "-c", "user.email=smoke@localhost"]
        h0 = api.health()
        subprocess.run(git + ["commit", "-q", "--allow-empty", "-m", "smoke: exit-42 probe"], check=True, creationflags=NOWIN)
        new = subprocess.run(git + ["rev-parse", "HEAD"], capture_output=True, text=True, creationflags=NOWIN).stdout.strip()
        t0 = time.time()
        h1 = None
        try:
            while time.time() - t0 < 240:
                h1 = api.health(timeout=1)
                if h1 and h1.get("commit") == new:
                    break
                time.sleep(2)
        finally:
            subprocess.run(git + ["reset", "-q", "--hard", "HEAD~1"], check=True, creationflags=NOWIN)
        assert h1 and h1.get("commit") == new, "daemon still on %s after 4 min" % (h1 or {}).get("commit")
        log = open(os.path.join(a.root, "state", "logs", "supervisor.log"), encoding="utf-8", errors="replace").read()
        assert "exited 42" in log[-4000:], "no 'exited 42' in supervisor.log"
        return "pid %s -> %s, commit %s -> %s in %.0fs (supervisor logged exit 42); probe commit reset" % (
            h0["pid"], h1["pid"], h0["commit"][:8], new[:8], time.time() - t0)

    tests = [("harnessctl", t_ctl), ("auth", t_auth), ("fake_ok", t_fake_ok), ("timeout", t_timeout),
             ("cancel", t_cancel), ("sleep_clocks", t_sleep_clocks), ("nvml", t_nvml), ("devon_check", t_devon),
             ("restart_retry", t_jobobject)]
    if a.selfupdate:
        tests.append(("selfupdate_42", t_selfupdate))
    for n, fn in tests:
        if want(n):
            check(n, fn)
    bad = [n for n, ok in RESULTS if not ok]
    print("SUMMARY %d passed, %d failed%s" % (len(RESULTS) - len(bad), len(bad), (": " + ", ".join(bad)) if bad else ""))
    return 1 if bad else 0


if __name__ == "__main__":
    sys.exit(main())
