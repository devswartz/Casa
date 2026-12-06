"""Install hook for the fake engine (the shape every engine's install.py follows):
the daemon runs it with its own Python as `install.py <request.json>` inside an
install job (GPU lock held). It writes <install_dir>/installed.json and answers
with an hx response. Real engines run `uv sync --frozen` and verified model
downloads here."""
import json
import os
import sys

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "_common"))
import hx  # noqa: E402

req = hx.read_request()
p = req["params"]
os.makedirs(p["install_dir"], exist_ok=True)
hx.progress(0.5, "installing fake")
info = {"engine": "fake", "version": "1.0.0", "python": sys.executable, "lock_sha256": None, "installed_at": None}
with open(os.path.join(p["install_dir"], "installed.json"), "w", encoding="utf-8") as f:
    json.dump(info, f)
path = os.path.join(req["dirs"]["out"], "install.log")
with open(path, "w") as f:
    f.write("installed fake into %s\n" % p["install_dir"])
hx.write_response(outputs=[{"name": "log", "path": path, "kind": "text"}], versions=hx.versions([]))
