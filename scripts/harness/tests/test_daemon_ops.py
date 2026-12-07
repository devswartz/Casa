"""Restart/sleep -> interrupted + retry, auth, path escapes, capabilities, assets,
workflows, install jobs, reproduce, retention, self-update, admission."""
import copy
import ctypes
import http.client
import json
import os
import time

import pytest

from conftest import _schemas, assert_valid, schema_validator


def _wait_running(c, jid):
    return c.wait(jid, states=("running",))


# ---------------------------------------------------------------- restart / sleep / retry

def test_restart_marks_running_interrupted_keeps_queued_and_retry_resumes(make_harness):
    h = make_harness({"gpu_slots": 1})
    c = h.c
    s, a = c.submit([{"name": "first", "engine": "fake", "op": "ok"},
                     {"name": "slow", "engine": "fake", "op": "gpu", "params": {"sleep_s": 30}},
                     {"name": "after", "engine": "fake", "op": "ok"}])
    t0 = time.time()
    while time.time() - t0 < 10:
        s, cur = c.get("/v1/jobs/" + a["id"])
        if cur["steps"][1]["state"] == "running":
            break
        time.sleep(0.05)
    s, b = c.submit([{"engine": "fake", "op": "gpu", "params": {"sleep_s": 0.1}}])
    c.wait(b["id"], states=("waiting_gpu",))
    h.restart()
    c = h.c
    s, ja = c.get("/v1/jobs/" + a["id"])
    assert ja["state"] == "interrupted", ja
    assert ja["state_reason"].startswith("harnessd restarted at") and "during step 2 slow" in ja["state_reason"]
    assert [x["state"] for x in ja["steps"]] == ["done", "interrupted", "queued"]
    assert_valid("job", ja)
    # the queued job stayed queued and resumes by itself
    assert c.wait(b["id"])["state"] == "done"
    # nothing re-runs by itself; retry resumes from the first step that is not done
    first_out = ja["steps"][0]["outputs"][0]
    h.d.jobs._load(a["id"]).doc["spec"]["steps"][1]["params"]["sleep_s"] = 0.1
    s, r = c.post("/v1/jobs/%s/retry" % a["id"])
    assert s == 200 and r["attempt"] == 2, r
    r = c.wait(a["id"])
    assert r["state"] == "done"
    assert r["steps"][0]["outputs"][0] == first_out            # checkpoint kept, not re-run
    log = open(os.path.join(h.d.cfg.jobs_dir, a["id"], "log.txt")).read()
    assert log.count("step 1 first: ") == 1 and "retry: attempt 2 from step slow" in log
    s, man = c.get("/v1/jobs/%s/manifest" % a["id"])
    assert {st["name"]: st["attempt"] for st in man["steps"]} == {"first": 1, "slow": 2, "after": 2}
    assert_valid("manifest", man)


def test_sleep_interrupts_running_step(harness):
    c = harness.c
    s, j = c.submit([{"engine": "fake", "op": "hang"}])
    _wait_running(c, j["id"])
    time.sleep(0.3)
    now = time.time()
    harness.d.sleep.on_sleep(now - 3600, now)
    j = c.wait(j["id"])
    assert j["state"] == "interrupted" and j["state_reason"].startswith("PC slept ") and "during step 1 hang" in j["state_reason"]
    assert j["steps"][0]["state"] == "interrupted"
    s, r = c.post("/v1/jobs/%s/retry" % j["id"])
    assert r["state"] in ("queued", "running")
    c.post("/v1/jobs/%s/cancel" % j["id"])


def test_sleep_detector_compares_clocks():
    from harnessd.power import SleepDetector
    hits = []
    clk = {"i": 100.0, "e": 50.0}
    d = SleepDetector(lambda a, b: hits.append((a, b)), jump_s=60, clocks=(lambda: clk["i"], lambda: clk["e"]))
    st = d.check(None)
    clk["i"] += 5
    clk["e"] += 5
    st = d.check(st)
    assert hits == []
    clk["i"] += 3600      # suspended an hour: the sleep-counting clock jumps alone
    clk["e"] += 5
    d.check(st)
    assert len(hits) == 1 and 3590 < hits[0][1] - hits[0][0] < 3600


def test_retry_refused_for_done_job(harness):
    c = harness.c
    s, j = c.submit([{"engine": "fake", "op": "ok"}])
    c.wait(j["id"])
    s, e = c.post("/v1/jobs/%s/retry" % j["id"])
    assert s == 400 and e["error"] == "invalid"


# ---------------------------------------------------------------- auth / guards

def _raw(port, method, path, headers):
    conn = http.client.HTTPConnection("127.0.0.1", port, timeout=10)
    conn.putrequest(method, path, skip_host=True, skip_accept_encoding=True)
    for k, v in headers.items():
        conn.putheader(k, v)
    conn.endheaders()
    r = conn.getresponse()
    body = json.loads(r.read() or b"null")
    conn.close()
    return r.status, body


def test_auth_refusals(harness):
    c = harness.c
    s, e = c.get("/v1/health", token=False)
    assert s == 401 and e["error"] == "forbidden"
    assert_valid("api.error_response", e)
    s, e = c.get("/v1/health", token="wrong")
    assert s == 401
    s, e = c.get("/v1/health", headers={"Origin": "http://evil.example"})
    assert s == 403 and "Origin" in e["reason"]
    s, e = c.get("/v1/health", headers={"Origin": "null"})
    assert s == 403
    good = {"Authorization": "Bearer " + harness.d.token}
    s, e = _raw(c.port, "GET", "/v1/health", dict(good, Host="localhost:%d" % c.port))
    assert s == 403 and "Host" in e["reason"]
    s, e = _raw(c.port, "GET", "/v1/health", dict(good, Host="evil.example"))
    assert s == 403
    s, e = _raw(c.port, "GET", "/v1/health", good)   # no Host at all
    assert s == 403
    s, e = c.get("/v1/nope")
    assert s == 404 and e["error"] == "not_found"


def test_token_file_and_loopback_only(tmp_path):
    from harnessd.server import Daemon
    with pytest.raises(SystemExit):
        Daemon(str(tmp_path / "r"), {"host": "0.0.0.0", "health_at_startup": False}, start_threads=False)
    d = Daemon(str(tmp_path / "r2"), {"health_at_startup": False}, start_threads=False)
    tok = open(d.cfg.token_file).read().strip()
    assert tok == d.token and len(tok) >= 40
    if os.name != "nt":
        assert oct(os.stat(d.cfg.token_file).st_mode & 0o777) == "0o600"
    d2 = Daemon(str(tmp_path / "r2"), {"health_at_startup": False}, start_threads=False)
    assert d2.token == tok


@pytest.mark.parametrize("path", ["../job.json", "outputs/../../x", "/etc/passwd", "C:/Windows/win.ini",
                                  "outputs/out.txt:stream", "..\\..\\x", "outputs\\..\\..\\x"])
def test_path_escape_refused(harness, path):
    c = harness.c
    s, j = c.submit([{"engine": "fake", "op": "ok"}])
    c.wait(j["id"])
    from urllib.parse import quote
    s, e = c.get("/v1/jobs/%s/file?path=%s" % (j["id"], quote(path)))
    assert s == 400 and e["error"] == "invalid", (path, e)
    s, e = c.get("/v1/jobs/%s/files?dir=%s" % (j["id"], quote(path)))
    assert s == 400


def test_symlink_escape_refused(harness, tmp_path):
    c = harness.c
    s, j = c.submit([{"engine": "fake", "op": "ok"}])
    c.wait(j["id"])
    secret = tmp_path / "secret.txt"
    secret.write_text("nope")
    try:
        os.symlink(secret, os.path.join(harness.d.cfg.jobs_dir, j["id"], "work", "link.txt"))
    except OSError as e:   # Windows without Developer Mode: creating symlinks needs a privilege
        pytest.skip("cannot create a symlink here: %s" % e)
    s, e = c.get("/v1/jobs/%s/file?path=work/link.txt" % j["id"])
    assert s == 400 and "escapes" in e["reason"]


def test_bad_specs_refused(harness):
    c = harness.c
    s, e = c.submit([{"engine": "nope", "op": "ok"}])
    assert s == 400 and e["error"] == "engine_not_installed"
    s, e = c.submit([{"engine": "fake", "op": "nope"}])
    assert s == 400 and "no op" in e["reason"]
    s, e = c.submit([{"engine": "fake", "op": "ok", "inputs": {"x": "input:missing"}}])
    assert s == 400
    s, e = c.submit([{"engine": "fake", "op": "ok", "timeout_s": 99999}])
    assert s == 400
    s, e = c.submit([{"engine": "fake", "op": "ok"}], owner="someone")
    assert s == 400
    s, e = c.submit([{"engine": "fake", "op": "copy", "inputs": {"src": "job:hj_20260101_000000_000000/../x"}}])
    assert s == 400
    s, e = c.submit([{"engine": "fake", "op": "ok"}], inputs={"x": {"library_id": "abc"}})
    assert s == 400 and "casa resolves" in e["reason"]
    s, e = c.submit([{"engine": "fake", "op": "script", "code": "pass", "outputs": ["../x"]}], kind="script")
    assert s == 400


def test_cross_runner_job_input_forbidden(harness):
    c = harness.c
    s, j = c.submit([{"engine": "fake", "op": "ok"}])
    c.wait(j["id"])
    s, e = c.post("/v1/jobs", {"owner": "runner:workpc/0badf00d", "saved_by": "w", "project": "P",
                               "steps": [{"engine": "fake", "op": "copy", "inputs": {"src": "input:x"}}],
                               "inputs": {"x": {"job": j["id"], "path": "outputs/out.txt"}}})
    assert s == 403 and e["error"] == "forbidden"


def test_queue_cap_and_disk_floor(make_harness):
    h = make_harness({"max_queue": 1, "gpu_slots": 1})
    c = h.c
    s, a = c.submit([{"engine": "fake", "op": "gpu", "params": {"sleep_s": 1}}])
    c.wait(a["id"], states=("running",))
    s, b = c.submit([{"engine": "fake", "op": "gpu", "params": {"sleep_s": 0.1}}])
    c.wait(b["id"], states=("waiting_gpu",))
    s, e = c.submit([{"engine": "fake", "op": "ok"}])
    assert s == 429 and e["error"] == "busy"
    h2 = make_harness({"disk_floor_gb": 10**9}, name="root2")
    s, e = h2.c.submit([{"engine": "fake", "op": "ok"}])
    assert s == 507 and e["error"] == "disk_low"


# ---------------------------------------------------------------- capabilities

def test_capabilities_validates(harness):
    c = harness.c
    s, caps = c.get("/v1/capabilities")
    assert s == 200
    assert_valid("capabilities", caps)
    fake = next(e for e in caps["engines"] if e["id"] == "fake")
    assert fake["installed"] and fake["ops"]["gpu"]["vram_mb"] == {"typical": 100, "peak": 200}
    assert caps["limits"]["cpu_slots"] == 2 and caps["limits"]["mem_cap_mb"] == {"gpu": 20480, "cpu": 8192}
    assert {m["id"] for m in caps["models"]} >= {"flux2.klein.4b"}
    assert all(m["installed"] is False for m in caps["models"])
    # casa adds {online, machine}: the result is a valid capabilities_response
    assert_valid("api.capabilities_response", dict(caps, online=True, machine="homepc"))


def test_capabilities_without_nvml_needs_schema_change(make_harness):
    """With NVML absent the daemon reports nulls + reasons. The WP0 schema requires
    integers there, so this documents the needed change (gpu fields nullable)."""
    from conftest import NoNvml
    h = make_harness(nvml=NoNvml())
    s, caps = h.c.get("/v1/capabilities")
    strict = list(schema_validator("capabilities").iter_errors(caps))
    assert strict and all(list(e.path)[:1] == ["gpu"] for e in strict)
    relaxed = copy.deepcopy(_schemas["capabilities.schema.json"])
    gp = relaxed["properties"]["gpu"]["properties"]
    for k in ("name", "vram_total_mb", "vram_free_mb", "baseline_mb", "util_pct", "devon_busy"):
        t = gp[k]["type"]
        gp[k]["type"] = [t, "null"]
    gp["util_pct"].pop("minimum"), gp["util_pct"].pop("maximum")
    from jsonschema import Draft202012Validator
    from conftest import REGISTRY
    Draft202012Validator(relaxed, registry=REGISTRY).validate(caps)


def test_installed_and_needs_install(harness, tmp_path):
    """A venv engine is not installed until installed.json exists; a changed lock -> needs_install."""
    import shutil
    from harnessd.engines import Registry
    cfg = harness.d.cfg
    src = tmp_path / "engines"
    shutil.copytree(os.path.join(cfg.harness_dir, "engines", "fake"), src / "venvy")
    doc = json.load(open(src / "venvy" / "engine.json"))
    doc.update(id="venvy", runtime={"kind": "venv", "python": "3.12", "lock": "uv.lock", "path": "x"})
    json.dump(doc, open(src / "venvy" / "engine.json", "w"))
    (src / "venvy" / "uv.lock").write_text("v1")
    old = cfg.engines_src
    cfg.engines_src = str(src)
    try:
        reg = Registry(cfg)
        e = reg.get("venvy")
        st = e.status()
        assert not st["installed"] and "not installed" in st["health_error"]
        os.makedirs(e.install_dir, exist_ok=True)
        json.dump({"lock_sha256": e.lock_sha256(), "python": "/usr/bin/python3",
                   "health": {"ok": True, "error": None}}, open(os.path.join(e.install_dir, "installed.json"), "w"))
        st = e.status()
        assert st["installed"] and st["healthy"] and not st["needs_install"]
        assert e.argv("/r.json", "ok")[0] == "/usr/bin/python3"
        (src / "venvy" / "uv.lock").write_text("v2")
        st = e.status()
        assert st["needs_install"] and not e.usable()[0]
    finally:
        cfg.engines_src = old


def test_install_job_hook_and_health(make_harness):
    h = make_harness()
    c = h.c
    s, j = c.post("/v1/jobs", {"owner": "admin", "saved_by": "harnessctl", "project": "Image-3D harness",
                               "kind": "install", "params": {"engine": "fake"}})
    assert s == 201, j
    j = c.wait(j["id"])
    assert j["state"] == "done", j
    assert [s_["name"] for s_ in j["steps"]] == ["install", "health"]
    info = json.load(open(os.path.join(h.d.cfg.engines_dir, "fake", "installed.json")))
    assert info["health"]["ok"] is True
    assert h.d.reg.health["fake"]["ok"] is True


def test_startup_health_runs_cpu_health_ops(make_harness):
    h = make_harness({"health_at_startup": True})
    t0 = time.time()
    while "fake" not in h.d.reg.health and time.time() - t0 < 15:
        time.sleep(0.05)
    assert h.d.reg.health["fake"]["ok"] is True


# ---------------------------------------------------------------- workflows / reproduce

WF = {"schema": "harness.workflow/1", "id": "test.pipe", "version": "1.0.0", "summary": "copy twice",
      "params_schema": {"type": "object", "properties": {"tag": {"default": "+wf"}, "loud": {"type": "boolean", "default": False}}},
      "inputs": {"src": {"kind": "file", "required": True}},
      "steps": [{"name": "a", "engine": "fake", "op": "copy", "inputs": {"src": "input:src"}, "params": {"append": "{{tag}}", "quiet": "{{!loud}}", "seed": "{{seed}}"}},
                {"name": "b", "engine": "fake", "op": "gpu", "params": {"sleep_s": 0.05}}],
      "finals": ["a/copy", "b/image"]}


@pytest.fixture
def wfh(make_harness, tmp_path):
    d = tmp_path / "wf" / "test.pipe"
    d.mkdir(parents=True)
    (d / "1.0.0.json").write_text(json.dumps(WF))
    schema_validator("workflow").validate(WF)
    return make_harness({"workflows_dirs": [str(tmp_path / "wf")]})


def _upload(c, data, name="in.txt"):
    import base64, hashlib
    s, u = c.post("/v1/uploads", {"name": name, "bytes": len(data)})
    c.req("PUT", "/v1/uploads/%s?offset=0" % u["upload"], body={"b64": base64.b64encode(data).decode()})
    s, r = c.post("/v1/uploads/%s/finish" % u["upload"], {"sha256": hashlib.sha256(data).hexdigest()})
    assert s == 200, r
    return u["upload"]


def test_workflow_job_and_reproduce(wfh):
    c = wfh.c
    s, caps = c.get("/v1/capabilities")
    wf = next(w for w in caps["workflows"] if w["id"] == "test.pipe")
    assert wf["available"] and wf["missing"] == [] and wf["engines"] == ["fake"]
    s, e = c.submit(workflow="test.pipe")
    assert s == 400 and "needs input" in e["reason"]
    s, e = c.submit(workflow="nope.wf")
    assert s == 400 and e["error"] == "unknown_workflow"
    up = _upload(c, b"abc")
    s, j = c.submit(workflow="test.pipe", params={"tag": "+X", "seed": 42}, inputs={"src": {"upload": up}})
    assert s == 201, j
    j = c.wait(j["id"])
    assert j["state"] == "done", j
    assert j["workflow"] == {"id": "test.pipe", "version": "1.0.0"}
    assert [o["name"] for o in j["outputs"]] == ["copy", "image"]
    s, man = c.get("/v1/jobs/%s/manifest" % j["id"])
    assert_valid("manifest", man)
    assert man["workflow"]["params"]["tag"] == "+X" and man["steps"][0]["params"] == {"append": "+X", "quiet": True, "seed": 42}
    assert open(os.path.join(wfh.d.cfg.jobs_dir, j["id"], "outputs", "copy.txt")).read() == "abc+X"
    s, r = c.submit(reproduce=j["id"])
    assert s == 201, r
    r = c.wait(r["id"])
    assert r["state"] == "done" and r["parents"] == [j["id"]]
    s, man2 = c.get("/v1/jobs/%s/manifest" % r["id"])
    assert man2["steps"][0]["params"] == man["steps"][0]["params"]
    assert man2["inputs"][0]["sha256"] == man["inputs"][0]["sha256"]
    # drift: the engine version changed -> refused unless allow_drift
    wfh.d.reg.get("fake").doc["version"] = "9.9.9"
    s, e = c.submit(reproduce=j["id"])
    assert s == 400 and "engine fake 1.0.0 -> 9.9.9" in e["reason"]
    s, r = c.submit(reproduce=j["id"], allow_drift=True)
    assert s == 201


# ---------------------------------------------------------------- assets

def test_assets_add_list_use_remove(harness):
    c = harness.c
    s, j = c.submit([{"engine": "fake", "op": "gpu", "params": {"sleep_s": 0.05}}])
    j = c.wait(j["id"])
    s, a = c.post("/v1/assets", {"from_job": j["id"], "path": "outputs/image.png", "kind": "image", "title": "Grey Dot", "tags": ["test"]})
    assert s == 201, a
    assert_valid("asset", a)
    assert a["id"].startswith("as_image_grey-dot_") and a["files"][0]["path"] == "image.png"
    s, lst = c.get("/v1/assets?kind=image&q=grey")
    assert [x["id"] for x in lst] == [a["id"]]
    assert_valid("api.assets_response", lst)
    s, caps = c.get("/v1/capabilities")
    assert caps["assets"] == {"count": 1, "kinds": {"image": 1}}
    # asset as a step input and as a job input
    s, j2 = c.submit([{"engine": "fake", "op": "copy", "inputs": {"src": "asset:%s" % a["id"]}}])
    assert c.wait(j2["id"])["state"] == "done"
    s, j3 = c.submit([{"engine": "fake", "op": "copy", "inputs": {"src": "input:img"}}], inputs={"img": {"asset": a["id"]}})
    assert c.wait(j3["id"])["state"] == "done"
    # new revision
    s, a2 = c.post("/v1/assets", {"id": a["id"], "from_job": j["id"], "path": "outputs/span.json", "kind": "image", "title": "Grey Dot"})
    assert a2["revision"] == 2 and len(a2["revisions"]) == 2
    s, e = c.post("/v1/assets", {"from_job": j["id"], "path": "../../etc", "kind": "image", "title": "x"})
    assert s == 400
    s, r = c.req("DELETE", "/v1/assets/" + a["id"])
    assert r == {"removed": a["id"]}
    s, e = c.get("/v1/assets/" + a["id"])
    assert s == 404


# ---------------------------------------------------------------- retention / self-update

def test_retention_sweep(harness):
    c = harness.c
    ids = []
    for _ in range(3):
        s, j = c.submit([{"engine": "fake", "op": "ok"}])
        ids.append(c.wait(j["id"])["id"])
    c.post("/v1/jobs/%s/pin" % ids[1])
    c.post("/v1/assets", {"from_job": ids[2], "path": "outputs/out.txt", "kind": "preset", "title": "keep"})
    s, op = c.submit([{"engine": "fake", "op": "ok"}], open=True)
    c.wait(op["id"], states=("idle",))
    r = harness.d.jobs.sweep(now=time.time() + 31 * 86400)
    assert r["deleted"] == [ids[0]] and r["finalized"] == [op["id"]]
    assert not os.path.exists(os.path.join(harness.d.cfg.jobs_dir, ids[0]))
    s, e = c.get("/v1/jobs/" + ids[0])
    assert s == 404
    s, f = c.get("/v1/jobs/" + op["id"])
    assert f["state"] == "done" and "idle over" in f["state_reason"]


def test_self_update_exits_42_only_when_idle():
    from harnessd.selfupdate import SelfUpdater
    calls = []
    busy = {"v": True}
    head = {"v": "a" * 40}
    u = SelfUpdater("a" * 40, lambda: head["v"], lambda: busy["v"], lambda: calls.append(42))
    assert u.check() is False and calls == []
    head["v"] = "b" * 40
    assert u.check() is False and u.pending == "b" * 40 and calls == []   # busy: defer
    busy["v"] = False
    assert u.check() is True and calls == [42]


def test_daemon_request_update_sets_exit_code(make_harness):
    from harnessd import EXIT_UPDATE
    h = make_harness()
    h.d.request_update()
    assert h.d.exit_code == EXIT_UPDATE == 42


def test_job_object_struct_layout():
    from harnessd.spawn import JOBOBJECT_BASIC_LIMIT_INFORMATION, JOBOBJECT_EXTENDED_LIMIT_INFORMATION
    if ctypes.sizeof(ctypes.c_void_p) == 8:
        assert ctypes.sizeof(JOBOBJECT_BASIC_LIMIT_INFORMATION) == 64
        assert ctypes.sizeof(JOBOBJECT_EXTENDED_LIMIT_INFORMATION) == 144
