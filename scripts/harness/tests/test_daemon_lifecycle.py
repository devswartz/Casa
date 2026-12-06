"""Job lifecycle through the real HTTP API with the fake engine."""
import base64
import hashlib
import json
import os
import time

from conftest import assert_valid


def test_health_and_simple_job(harness):
    c = harness.c
    s, h = c.get("/v1/health")
    assert s == 200 and h["ok"] and h["api"] == 1
    s, j = c.submit([{"engine": "fake", "op": "ok", "params": {"msg": "hi"}, "seed": 7}], title="t1")
    assert s == 201, j
    assert_valid("job", j)
    assert_valid("api.run_response", j)
    j = c.wait(j["id"])
    assert j["state"] == "done", j
    assert_valid("job", j)
    st = j["steps"][0]
    assert st["state"] == "done" and st["progress"] == 1.0
    assert st["outputs"][0]["path"] == "steps/001-ok/outputs/out.txt"
    assert j["outputs"] == [{"name": "text", "path": "outputs/out.txt", "kind": "text", "final": True, "library": None}]
    jd = os.path.join(harness.d.cfg.jobs_dir, j["id"])
    data = json.load(open(os.path.join(jd, "outputs", "out.txt")))
    assert data["msg"] == "hi" and data["seed"] == 7
    # adapter contract: cwd = work, TEMP = work/.tmp, CPU op sees no CUDA device
    assert os.path.realpath(data["cwd"]) == os.path.realpath(os.path.join(jd, "work"))
    assert data["temp"].endswith(os.path.join("work", ".tmp")) and data["cuda"] == "" and data["device"] == "cpu"
    # request.json validates against the step-request schema; response.json against step-response
    assert_valid("step-request", json.load(open(os.path.join(jd, "steps", "001-ok", "request.json"))))
    assert_valid("step-response", json.load(open(os.path.join(jd, "steps", "001-ok", "response.json"))))
    assert "submitted" in open(os.path.join(jd, "log.txt")).read()


def test_manifest_validates_and_records_hashes(harness):
    c = harness.c
    s, j = c.submit([{"engine": "fake", "op": "ok"}, {"name": "g", "engine": "fake", "op": "gpu", "params": {"sleep_s": 0.1}}])
    j = c.wait(j["id"])
    assert j["state"] == "done", j
    s, man = c.get("/v1/jobs/%s/manifest" % j["id"])
    assert s == 200
    assert_valid("manifest", man)
    assert [st["n"] for st in man["steps"]] == [1, 2]
    g = man["steps"][1]
    assert g["lock_class"] == "gpu" and g["exit_code"] == 0 and g["attempt"] == 1
    assert g["vram_mb"]["device_peak"] == 800 and "waited_gpu" in g["timings_s"]
    assert man["host"]["gpu"] == "Fake RTX 12GB" and man["host"]["vram_total_mb"] == 12282
    jd = os.path.join(harness.d.cfg.jobs_dir, j["id"])
    for o in g["outputs"]:
        p = os.path.join(jd, *o["path"].split("/"))
        assert hashlib.sha256(open(p, "rb").read()).hexdigest() == o["sha256"]
    # finals = outputs of the last step; previews copied
    assert {o["name"] for o in man["outputs"]} == {"span", "image"}
    assert j["previews"] == ["previews/contact.png"]
    # the hash cache remembered the output
    assert harness.d.hc.sha256(os.path.join(jd, "outputs", "image.png")) == next(o["sha256"] for o in man["outputs"] if o["name"] == "image")


def test_pipeline_step_refs_and_job_inputs_via_upload(harness):
    c = harness.c
    payload = b"hello pipeline" * 1000
    s, u = c.post("/v1/uploads", {"name": "ref.txt", "bytes": len(payload)})
    assert s == 201, u
    assert_valid("api.uploads_response", u)
    half = len(payload) // 2
    s, r = c.req("PUT", "/v1/uploads/%s?offset=0" % u["upload"], body={"b64": base64.b64encode(payload[:half]).decode()})
    assert s == 200 and r["received"] == half
    s, r = c.req("PUT", "/v1/uploads/%s?offset=%d" % (u["upload"], half), raw=payload[half:],
                 headers={"Content-Type": "application/octet-stream"})
    assert s == 200 and r["received"] == len(payload), r
    s, r = c.post("/v1/uploads/%s/finish" % u["upload"], {"sha256": hashlib.sha256(payload).hexdigest()})
    assert s == 200 and r["finished"], r
    s, j = c.submit([{"name": "a", "engine": "fake", "op": "copy", "inputs": {"src": "input:ref"}, "params": {"append": "+a"}},
                     {"name": "b", "engine": "fake", "op": "copy", "inputs": {"src": "step:a/copy"}, "params": {"append": "+b"}}],
                    inputs={"ref": {"upload": u["upload"]}})
    assert s == 201, j
    j = c.wait(j["id"])
    assert j["state"] == "done", j
    jd = os.path.join(harness.d.cfg.jobs_dir, j["id"])
    assert open(os.path.join(jd, "outputs", "copy.txt"), "rb").read() == payload + b"+a+b"
    s, man = c.get("/v1/jobs/%s/manifest" % j["id"])
    assert man["inputs"][0]["name"] == "ref" and man["inputs"][0]["path"] == "inputs/ref.txt"
    assert man["inputs"][0]["sha256"] == hashlib.sha256(payload).hexdigest()
    assert man["steps"][1]["inputs"][0]["ref"] == "step:a/copy"
    # the upload was consumed
    s, e = c.post("/v1/uploads/%s/finish" % u["upload"], {"sha256": "0" * 64})
    assert s == 404
    # a later job may take a file of this one as input (job: input) and records the parent
    s, j2 = c.submit([{"engine": "fake", "op": "copy", "inputs": {"src": "input:prev"}}],
                     inputs={"prev": {"job": j["id"], "path": "outputs/copy.txt"}})
    assert s == 201, j2
    j2 = c.wait(j2["id"])
    assert j2["state"] == "done" and j2["parents"] == [j["id"]]


def test_upload_checksum_mismatch_restarts(harness):
    c = harness.c
    s, u = c.post("/v1/uploads", {"name": "x.bin", "bytes": 3})
    c.req("PUT", "/v1/uploads/%s?offset=0" % u["upload"], raw=b"abc", headers={"Content-Type": "application/octet-stream"})
    s, e = c.post("/v1/uploads/%s/finish" % u["upload"], {"sha256": "0" * 64})
    assert s == 409 and e["error"] == "checksum_mismatch"
    assert_valid("api.error_response", e)
    s, e = c.post("/v1/uploads/%s/finish" % u["upload"], {"sha256": hashlib.sha256(b"abc").hexdigest()})
    assert s == 404  # dropped: the transfer must restart
    s, e = c.post("/v1/uploads", {"name": "big.bin", "bytes": 3 * 2**30})
    assert s == 413 and e["error"] == "too_large"


def test_download_chunks_and_files_listing(harness):
    c = harness.c
    s, j = c.submit([{"engine": "fake", "op": "ok"}])
    j = c.wait(j["id"])
    s, files = c.get("/v1/jobs/%s/files?dir=outputs" % j["id"])
    assert s == 200 and [f["path"] for f in files] == ["outputs/out.txt"]
    assert_valid("api.files_response", files)
    s, ch = c.get("/v1/jobs/%s/file?path=outputs/out.txt&offset=2&length=5" % j["id"])
    assert s == 200, ch
    assert_valid("api.file_chunk_response", ch)
    raw = base64.b64decode(ch["b64"])
    assert ch["length"] == 5 == len(raw) and hashlib.sha256(raw).hexdigest() == ch["sha256"]
    full = open(os.path.join(harness.d.cfg.jobs_dir, j["id"], "outputs", "out.txt"), "rb").read()
    assert raw == full[2:7] and ch["total_bytes"] == len(full)
    s, e = c.get("/v1/jobs/%s/file?path=outputs/out.txt&length=%d" % (j["id"], 9 * 2**20))
    assert s == 400


def test_progress_lines_reach_the_record(harness):
    c = harness.c
    seen = set()
    s, j = c.submit([{"engine": "fake", "op": "cpu_sleep", "params": {"sleep_s": 1.5}}])
    t0 = time.time()
    while time.time() - t0 < 10:
        s, cur = c.get("/v1/jobs/" + j["id"])
        st = cur["steps"][0]
        if st.get("progress_msg"):
            seen.add(st["progress_msg"])
        if cur["state"] == "done":
            break
        time.sleep(0.05)
    assert cur["state"] == "done"
    assert any(m.startswith("tick") for m in seen), seen
    stdout = open(os.path.join(harness.d.cfg.jobs_dir, j["id"], "steps", "001-cpu_sleep", "stdout.txt")).read()
    assert "@@hx" not in stdout


def test_script_step_runs_code_and_checks_declared_outputs(harness):
    c = harness.c
    code = ("import os, json\n"
            "print('args', hx.args)\n"
            "open(os.path.join(hx.out_dir, 'gear.txt'), 'w').write('teeth=%d' % hx.args['teeth'])\n")
    s, j = c.submit([{"engine": "fake", "op": "script", "code": code, "args": {"teeth": 24}, "outputs": ["gear.txt"]}],
                    kind="script")
    assert s == 201, j
    j = c.wait(j["id"])
    assert j["state"] == "done", j
    st = j["steps"][0]
    assert any("args" in l for l in st["stdout_tail"])
    assert j["outputs"][0]["path"] == "outputs/gear.txt"
    s, man = c.get("/v1/jobs/%s/manifest" % j["id"])
    assert man["steps"][0]["script_sha256"] == hashlib.sha256(code.encode()).hexdigest()
    # missing declared output -> outputs_missing; exception -> script_error
    s, j = c.submit([{"engine": "fake", "op": "script", "code": "pass", "outputs": ["nope.glb"]}], kind="script")
    j = c.wait(j["id"])
    assert j["state"] == "failed" and j["error"]["code"] == "outputs_missing", j["error"]
    s, j = c.submit([{"engine": "fake", "op": "script", "code": "raise ValueError('bad gear')"}], kind="script")
    j = c.wait(j["id"])
    assert j["error"]["code"] == "script_error" and "bad gear" in j["error"]["message"]
    assert any("ValueError" in l for l in j["steps"][0]["stderr_tail"])
    assert_valid("job", j)


def test_crash_fail_and_continue_on_error(harness):
    c = harness.c
    s, j = c.submit([{"engine": "fake", "op": "crash"}, {"engine": "fake", "op": "ok"}])
    j = c.wait(j["id"])
    assert j["state"] == "failed"
    assert j["error"]["code"] == "engine_crashed" and j["error"]["step"] == 1
    assert "code 3" in j["error"]["message"] and "about to crash" in j["error"]["message"]
    assert j["steps"][1]["state"] == "skipped"
    assert_valid("job", j)
    s, j = c.submit([{"engine": "fake", "op": "fail", "continue_on_error": True}, {"engine": "fake", "op": "ok"}])
    j = c.wait(j["id"])
    assert j["state"] == "done" and j["steps"][0]["state"] == "failed" and j["error"] is None
    assert j["steps"][0]["error"]["code"] == "engine_error"


def test_oom_low_vram_retry_only_when_asked(harness):
    c = harness.c
    s, j = c.submit([{"engine": "fake", "op": "oom"}])
    j = c.wait(j["id"])
    assert j["state"] == "failed" and j["error"]["code"] == "cuda_oom"
    s, j = c.submit([{"engine": "fake", "op": "oom"}], on_oom="low_vram")
    j = c.wait(j["id"])
    assert j["state"] == "done", j
    s, man = c.get("/v1/jobs/%s/manifest" % j["id"])
    assert man["steps"][0]["params"]["offload"] == "sequential" and man["steps"][0]["params"]["_low_vram_retry"]


def test_timeout_kills_tree_and_keeps_partial(harness):
    c = harness.c
    s, j = c.submit([{"engine": "fake", "op": "spawn_child", "timeout_s": 2}])
    j = c.wait(j["id"], timeout=20)
    assert j["state"] == "failed" and j["error"]["code"] == "timeout", j
    pid = int(open(os.path.join(harness.d.cfg.jobs_dir, j["id"], "steps", "001-spawn_child", "outputs", "child.pid")).read())
    _assert_dead(pid)


def _assert_dead(pid):
    for _ in range(50):
        try:
            os.kill(pid, 0)
        except ProcessLookupError:
            return
        # a zombie reaped by init is fine too
        try:
            if open("/proc/%d/stat" % pid).read().split()[2] == "Z":
                return
        except OSError:
            return
        time.sleep(0.1)
    raise AssertionError("grandchild %d survived" % pid)


def test_cancel_running_and_queued_idempotent(harness):
    c = harness.c
    s, j = c.submit([{"engine": "fake", "op": "spawn_child"}])
    jid = j["id"]
    jd = os.path.join(harness.d.cfg.jobs_dir, jid, "steps", "001-spawn_child", "outputs", "child.pid")
    t0 = time.time()
    while not os.path.exists(jd) and time.time() - t0 < 10:
        time.sleep(0.05)
    time.sleep(0.2)
    s, r = c.post("/v1/jobs/%s/cancel" % jid)
    assert s == 200 and r["state"] == "cancelled", r
    assert_valid("api.cancel_response", r)
    _assert_dead(int(open(jd).read()))
    s, r2 = c.post("/v1/jobs/%s/cancel" % jid)
    assert s == 200 and r2["state"] == "cancelled"
    # a job waiting for the GPU is removed from the queue
    s, a = c.submit([{"engine": "fake", "op": "gpu", "params": {"sleep_s": 1.5}}])
    s, b = c.submit([{"engine": "fake", "op": "gpu", "params": {"sleep_s": 0.1}}])
    c.wait(b["id"], states=("waiting_gpu",))
    s, rb = c.post("/v1/jobs/%s/cancel" % b["id"])
    assert rb["state"] == "cancelled"
    assert c.wait(a["id"])["state"] == "done"
    assert not os.path.exists(os.path.join(harness.d.cfg.jobs_dir, b["id"], "steps", "001-gpu"))


def test_open_job_append_finalize(harness):
    c = harness.c
    s, j = c.submit([{"name": "first", "engine": "fake", "op": "ok"}], open=True)
    j = c.wait(j["id"], states=("idle",))
    assert j["state"] == "idle" and j["open"]
    s, j2 = c.post("/v1/jobs/%s/steps" % j["id"], {"steps": [{"engine": "fake", "op": "fail"}]})
    assert s == 200, j2
    j2 = c.wait(j["id"], states=("idle",))
    assert j2["steps"][1]["state"] == "failed" and j2["error"]["code"] == "engine_error"
    s, j3 = c.post("/v1/jobs/%s/steps" % j["id"], {"steps": [{"name": "second", "engine": "fake", "op": "copy",
                                                              "inputs": {"src": "step:first/text"}}]})
    j3 = c.wait(j["id"], states=("idle",))
    assert j3["steps"][2]["state"] == "done" and j3["error"] is None
    s, jf = c.post("/v1/jobs/%s/finalize" % j["id"])
    assert s == 200 and jf["state"] == "done" and not jf["open"]
    s, e = c.post("/v1/jobs/%s/steps" % j["id"], {"steps": [{"engine": "fake", "op": "ok"}]})
    assert s == 400


def test_pin_and_library_writeback(harness):
    c = harness.c
    s, j = c.submit([{"engine": "fake", "op": "ok"}])
    j = c.wait(j["id"])
    s, p = c.post("/v1/jobs/%s/pin" % j["id"])
    assert p["pinned"] is True
    s, r = c.post("/v1/jobs/%s/library" % j["id"], {"output": "text", "item_id": "a1b2", "rev": 1})
    assert s == 200 and r["outputs"][0]["library"] == {"item_id": "a1b2", "rev": 1}
    s, r = c.post("/v1/jobs/%s/library" % j["id"], {"output": "text", "error": "over the 4 GB cap"})
    assert r["outputs"][0]["library"] == {"error": "over the 4 GB cap"}
    assert_valid("job", r)
    s, man = c.get("/v1/jobs/%s/manifest" % j["id"])
    assert man["outputs"][0]["library"] == {"error": "over the 4 GB cap"}
    assert_valid("manifest", man)


def test_jobs_listing_filters(harness):
    c = harness.c
    s, a = c.submit([{"engine": "fake", "op": "ok"}])
    s, b = c.post("/v1/jobs", {"owner": "runner:workpc/0badf00d", "saved_by": "w", "project": "P",
                               "steps": [{"engine": "fake", "op": "ok"}]})
    c.wait(a["id"]), c.wait(b["id"])
    s, lst = c.get("/v1/jobs?owner=runner:workpc/0badf00d")
    assert [j["id"] for j in lst] == [b["id"]]
    assert_valid("api.jobs_response", lst)
    s, lst = c.get("/v1/jobs?state=done&limit=1")
    assert len(lst) == 1
