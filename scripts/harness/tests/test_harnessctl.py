"""harnessctl against a live daemon."""
import json
import subprocess
import sys
from pathlib import Path

CTL = str(Path(__file__).resolve().parent.parent / "harnessctl.py")


def ctl(h, *args, stdin=None):
    r = subprocess.run([sys.executable, CTL, "--root", h.root, "--port", str(h.d.port), *args],
                       capture_output=True, text=True, input=stdin, timeout=60)
    return r.returncode, r.stdout, r.stderr


def test_ctl_status_run_tail_install(harness, tmp_path):
    rc, out, err = ctl(harness, "status")
    assert rc == 0 and "GPU lock: free" in out, err
    spec = tmp_path / "spec.json"
    spec.write_text(json.dumps({"steps": [{"engine": "fake", "op": "progress"}], "title": "from ctl"}))
    rc, out, err = ctl(harness, "run", str(spec), "--tail")
    assert rc == 0, err
    assert "submitted kind=steps owner=admin" in out and " done " in out
    jid = out.split()[0]
    rc, out, _ = ctl(harness, "job", jid)
    assert json.loads(out)["project"] == "Image-3D harness"
    rc, out, _ = ctl(harness, "jobs", "--state", "done")
    assert jid in out
    rc, out, err = ctl(harness, "caps")
    assert rc == 0 and "fake" in out and "flux2.klein.4b" in out
    rc, out, err = ctl(harness, "install", "engine", "fake", "--wait")
    assert rc == 0 and out.strip().splitlines()[-1].split()[1] == "done", out + err
    rc, out, err = ctl(harness, "run", "-", stdin=json.dumps({"steps": [{"engine": "fake", "op": "crash"}]}))
    assert rc == 0  # submitted; the failure shows on tail
    rc, out, err = ctl(harness, "tail", out.split()[0])
    assert rc == 3 and "engine_crashed" in out


def test_ctl_reports_down_daemon_and_api_errors(harness, tmp_path):
    rc, out, err = ctl(harness, "job", "hj_20200101_000000_abcdef")
    assert rc == 1 and "404 not_found" in err
    r = subprocess.run([sys.executable, CTL, "--root", harness.root, "--port", "1", "status"],
                       capture_output=True, text=True, timeout=30)
    assert r.returncode == 2 and "not answering" in r.stderr
    r = subprocess.run([sys.executable, CTL, "--root", str(tmp_path / "none"), "status"], capture_output=True, text=True, timeout=30)
    assert r.returncode == 2 and "no token" in r.stderr
