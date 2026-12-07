#!/usr/bin/env python3
"""harnessctl: local CLI for harnessd on the harness machine (docs/image-3d-harness.md §11).

  harnessctl status                      daemon health, GPU lock, active jobs
  harnessctl caps [--json]               capabilities (engines, models, workflows, GPU, disk)
  harnessctl jobs [--state S] [--owner O] [--limit N]
  harnessctl job <id>                    one job record (JSON)
  harnessctl run <spec.json|-> [--wait] [--tail]   submit a job spec (POST /v1/jobs)
  harnessctl tail <id>                   follow a job's log and progress until it ends
  harnessctl cancel|retry|finalize|pin <id>
  harnessctl install engine <id> [--wait] [--wait-gpu S] install job (holds the GPU lock; runs engines/<id>/install.py)
  harnessctl lock                        GPU lock holders and waiters
  harnessctl gc                          run the retention sweep now
  harnessctl token                       print the token file path (creates the token if missing)
  harnessctl serve [--port N]            run harnessd in the foreground (the supervisor uses python -m harnessd)

Root: --root, else $HARNESS_ROOT, else C:\\harness (Windows) / ~/harness. Port: --port, else 8189.
Exit codes: 0 ok, 1 API error (reason printed), 2 daemon not reachable, 3 job ended not-done.
"""
import argparse
import http.client
import json
import os
import sys
import time

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)

from harnessd.config import default_root  # noqa: E402

ADMIN = {"owner": "admin", "saved_by": "harnessctl", "project": "Image-3D harness"}
END = ("done", "failed", "cancelled", "interrupted", "idle")


class Api:
    def __init__(self, root, port):
        self.root, self.port = root, port
        self.token_file = os.path.join(root, "state", "daemon.token")

    def token(self):
        try:
            with open(self.token_file, encoding="utf-8") as f:
                return f.read().strip()
        except FileNotFoundError:
            die(2, "no token at %s: harnessd has never started with root %s" % (self.token_file, self.root))

    def call(self, method, path, body=None):
        c = http.client.HTTPConnection("127.0.0.1", self.port, timeout=120)
        h = {"Host": "127.0.0.1:%d" % self.port, "Authorization": "Bearer " + self.token()}
        data = None
        if body is not None:
            data = json.dumps(body).encode()
            h["Content-Type"] = "application/json"
        try:
            c.request(method, path, body=data, headers=h)
            r = c.getresponse()
            raw = r.read()
        except OSError as e:
            die(2, "harnessd is not answering on 127.0.0.1:%d (%s); task casa-harness restarts it within 5 minutes" % (self.port, e))
        finally:
            c.close()
        obj = json.loads(raw) if raw else None
        if r.status >= 400:
            die(1, "%d %s: %s" % (r.status, (obj or {}).get("error"), (obj or {}).get("reason")))
        return obj


def die(code, msg):
    print("harnessctl: " + msg, file=sys.stderr)
    sys.exit(code)


def pj(o):
    print(json.dumps(o, indent=2, ensure_ascii=False))


def line(j):
    cur = next((s for s in j["steps"] if s["state"] in ("running", "waiting_gpu", "queued")), None)
    extra = ""
    if cur:
        extra = " step %d %s %s %.0f%%%s" % (cur["n"], cur["name"], cur["state"], 100 * cur["progress"],
                                             (" " + cur["progress_msg"]) if cur.get("progress_msg") else "")
    if j.get("holder_ahead"):
        extra += " (waiting for %s, position %s)" % (j["holder_ahead"], j.get("position"))
    if j.get("error"):
        extra += " error %s: %s" % (j["error"]["code"], j["error"]["message"].splitlines()[0][:200])
    if j.get("state_reason") and j["state"] in ("interrupted", "cancelled"):
        extra += " (%s)" % j["state_reason"]
    return "%s %-11s %-9s %s%s" % (j["id"], j["state"], j["kind"], j.get("title") or "", extra)


def tail(api, jid):
    off = 0
    last = None
    while True:
        lg = api.call("GET", "/v1/jobs/%s/log?offset=%d" % (jid, off))
        if lg["text"]:
            sys.stdout.write(lg["text"])
        off = lg["offset"]
        j = api.call("GET", "/v1/jobs/" + jid)
        ln = line(j)
        if ln != last:
            print("  ~ " + ln)
            last = ln
        if j["state"] in END:
            return j
        time.sleep(1)


def main(argv=None):
    ap = argparse.ArgumentParser(prog="harnessctl", description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--root", default=None)
    ap.add_argument("--port", type=int, default=int(os.environ.get("HARNESS_PORT", "8189")))
    sub = ap.add_subparsers(dest="cmd", required=True)
    sub.add_parser("status")
    p = sub.add_parser("caps")
    p.add_argument("--json", action="store_true")
    p = sub.add_parser("jobs")
    p.add_argument("--state")
    p.add_argument("--owner")
    p.add_argument("--limit", type=int, default=20)
    for name in ("job", "tail", "cancel", "retry", "finalize", "pin"):
        sub.add_parser(name).add_argument("id")
    p = sub.add_parser("run")
    p.add_argument("spec")
    p.add_argument("--wait", action="store_true")
    p.add_argument("--tail", action="store_true")
    p = sub.add_parser("install")
    p.add_argument("what", choices=["engine"])
    p.add_argument("id")
    p.add_argument("--wait", action="store_true")
    p.add_argument("--wait-gpu", type=int, default=3600, metavar="S",
                   help="an install job holds the GPU lock: wait up to S s while the GPU is busy (Devon, ComfyUI) "
                        "instead of failing gpu_busy_devon (default 3600; 0 = fail at once)")
    sub.add_parser("lock")
    sub.add_parser("gc")
    sub.add_parser("token")
    p = sub.add_parser("serve")
    p.add_argument("-v", "--verbose", action="store_true")
    a = ap.parse_args(argv)
    root = os.path.abspath(a.root or default_root())
    api = Api(root, a.port)

    if a.cmd == "serve":
        from harnessd.server import main as serve_main
        return serve_main(["--root", root, "--port", str(a.port)] + (["-v"] if a.verbose else []))
    if a.cmd == "token":
        if not os.path.isfile(api.token_file):
            from harnessd.server import ensure_token
            os.makedirs(os.path.dirname(api.token_file), exist_ok=True)
            ensure_token(api.token_file)
        print(api.token_file)
        return 0
    if a.cmd == "status":
        h = api.call("GET", "/v1/health")
        lk = api.call("GET", "/v1/lock")
        print("harnessd %s api %s commit %s pid %s since %s root %s%s" % (
            h["version"], h["api"], (h["commit"] or "?")[:12], h["pid"], h["started_at"], h["root"],
            ("  UPDATE PENDING -> %s" % h["update_pending"][:12]) if h.get("update_pending") else ""))
        print("GPU lock: %s%s, %d waiting" % (lk["holder"] or "free", (" since " + lk["since"]) if lk["since"] else "", lk["queue"]))
        if lk.get("last_free") and not lk["last_free"]["ok"]:
            print("last ComfyUI /free: " + lk["last_free"]["error"])
        for st in ("running", "waiting_gpu", "queued", "idle"):
            for j in api.call("GET", "/v1/jobs?state=%s&limit=50" % st):
                print("  " + line(j))
        return 0
    if a.cmd == "caps":
        c = api.call("GET", "/v1/capabilities?refresh=1")
        if a.json:
            pj(c)
            return 0
        g = c["gpu"]
        print("GPU %s: %s/%s MB free, util %s%%, baseline %s MB, Devon busy %s, ComfyUI %s" % (
            g["name"], g["vram_free_mb"], g["vram_total_mb"], g["util_pct"], g["baseline_mb"], g["devon_busy"],
            "up" if g["comfyui"]["up"] else "down"))
        d = c["disk"]
        print("disk: %s GB free (floor %s), harness %s GB (cap %s)" % (d["free_gb"], d["floor_gb"], d["harness_gb"], d["cap_gb"]))
        for k, v in (c.get("unavailable") or {}).items():
            print("  n/a %s: %s" % (k, v))
        print("engines:")
        for e in c["engines"]:
            print("  %-14s %-8s %s%s" % (e["id"], e["version"],
                                        "healthy" if e["healthy"] else "NOT USABLE",
                                        "" if e["healthy"] else " (%s)" % e["health_error"]))
        print("models:")
        for m in c["models"]:
            print("  %-24s %-10s %s%s" % (m["id"], m["engine"], "installed" if m["installed"] else "missing",
                                         " gated" if m["gated"] else ""))
        print("workflows:")
        for w in c["workflows"]:
            print("  %-32s %-7s %s" % (w["id"], w["version"], "ok" if w["available"] else "missing: " + "; ".join(w["missing"])))
        return 0
    if a.cmd == "jobs":
        q = "limit=%d" % a.limit + ("&state=" + a.state if a.state else "") + ("&owner=" + a.owner if a.owner else "")
        for j in api.call("GET", "/v1/jobs?" + q):
            print(line(j))
        return 0
    if a.cmd == "job":
        pj(api.call("GET", "/v1/jobs/" + a.id))
        return 0
    if a.cmd == "tail":
        j = tail(api, a.id)
        return 0 if j["state"] in ("done", "idle") else 3
    if a.cmd in ("cancel", "retry", "finalize", "pin"):
        print(line(api.call("POST", "/v1/jobs/%s/%s" % (a.id, a.cmd), {})))
        return 0
    if a.cmd == "lock":
        pj(api.call("GET", "/v1/lock"))
        return 0
    if a.cmd == "gc":
        pj(api.call("POST", "/v1/admin/gc", {}))
        return 0
    if a.cmd in ("run", "install"):
        if a.cmd == "run":
            spec = json.load(sys.stdin if a.spec == "-" else open(a.spec, encoding="utf-8"))
            for k, v in ADMIN.items():
                spec.setdefault(k, v)
        else:
            spec = dict(ADMIN, kind="install", params={"engine": a.id})
            if a.wait_gpu:
                spec["wait_for_gpu_s"] = a.wait_gpu
        j = api.call("POST", "/v1/jobs", spec)
        print(line(j))
        if getattr(a, "tail", False):
            j = tail(api, j["id"])
        elif a.wait:
            while j["state"] not in END:
                time.sleep(1)
                j = api.call("GET", "/v1/jobs/" + j["id"])
            print(line(j))
        return 0 if j["state"] in ("done", "idle", "queued", "running", "waiting_gpu") else 3
    return 1


if __name__ == "__main__":
    sys.exit(main())
