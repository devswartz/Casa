"""harnessd as a real process (python -m harnessd): start, serve, die mid-job, restart -> interrupted."""
import json
import os
import signal
import socket
import subprocess
import sys
import time
from pathlib import Path

from conftest import Client

HARNESS = Path(__file__).resolve().parent.parent


def _port():
    s = socket.socket()
    s.bind(("127.0.0.1", 0))
    p = s.getsockname()[1]
    s.close()
    return p


def _start(root, port):
    p = subprocess.Popen([sys.executable, "-m", "harnessd", "--root", str(root), "--port", str(port)], cwd=str(HARNESS),
                         stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)
    tok = root / "state" / "daemon.token"
    t0 = time.time()
    while time.time() - t0 < 20:
        if tok.exists():
            c = Client(port, tok.read_text().strip())
            try:
                if c.get("/v1/health")[0] == 200:
                    return p, c
            except OSError:
                pass
        time.sleep(0.1)
    p.kill()
    raise AssertionError(p.stderr.read().decode())


def test_real_process_restart(tmp_path):
    root = tmp_path / "root"
    (root / "state").mkdir(parents=True)
    (root / "state" / "config.json").write_text(json.dumps({"disabled_engines": [], "devon_sample_s": 0, "disk_floor_gb": 0}))
    port = _port()
    p, c = _start(root, port)
    try:
        s, j = c.submit([{"engine": "fake", "op": "ok"}])
        assert c.wait(j["id"])["state"] == "done"
        s, h = c.submit([{"engine": "fake", "op": "hang"}])
        c.wait(h["id"], states=("running",))
        time.sleep(0.5)
        p.kill()   # SIGKILL / TerminateProcess (on Windows the Job Object takes the step with it)
        p.wait(10)
        # Linux has no Job Object: kill the orphaned step like Windows would have.
        for line in ([] if os.name == "nt" else os.popen("pgrep -f 'engines/fake/adapter.py'").read().split()):
            try:
                req = open("/proc/%s/cmdline" % line).read()
                if str(root) in req:
                    os.kill(int(line), signal.SIGKILL)
            except OSError:
                pass
        p, c = _start(root, port)
        s, r = c.get("/v1/jobs/" + h["id"])
        assert r["state"] == "interrupted" and "harnessd restarted" in r["state_reason"]
        assert (root / "state" / "logs" / "harnessd.log").exists()
    finally:
        p.send_signal(signal.SIGINT) if os.name != "nt" else p.terminate()
        try:
            p.wait(10)
        except subprocess.TimeoutExpired:
            p.kill()
