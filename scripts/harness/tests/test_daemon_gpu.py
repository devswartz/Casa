"""GPU serialisation, CPU concurrency, imagegen leases, yield-to-Devon, ComfyUI /free."""
import json
import os
import time

from conftest import NoNvml, assert_valid


def spans(h, jid, step):
    jd = os.path.join(h.d.cfg.jobs_dir, jid)
    d = next(x for x in os.listdir(os.path.join(jd, "steps")) if x.endswith("-" + step))
    return json.load(open(os.path.join(jd, "steps", d, "outputs", "span.json")))


def overlaps(a, b):
    return a["start"] < b["end"] and b["start"] < a["end"]


def test_two_gpu_jobs_never_overlap_cpu_runs_alongside(harness):
    c = harness.c
    s, g1 = c.submit([{"engine": "fake", "op": "gpu", "params": {"sleep_s": 1.0}}])
    s, g2 = c.submit([{"engine": "fake", "op": "gpu", "params": {"sleep_s": 1.0}}])
    s, cpu = c.submit([{"engine": "fake", "op": "cpu_sleep", "params": {"sleep_s": 0.8}}])
    w = c.wait(g2["id"], states=("waiting_gpu",))
    assert w["position"] == 0 and w["holder_ahead"] == "job %s/step gpu" % g1["id"]
    assert w["steps"][0]["state"] == "waiting_gpu"
    assert_valid("job", w)
    for j in (g1, g2, cpu):
        assert c.wait(j["id"])["state"] == "done"
    a, b, cs = spans(harness, g1["id"], "gpu"), spans(harness, g2["id"], "gpu"), spans(harness, cpu["id"], "cpu_sleep")
    assert not overlaps(a, b)
    assert overlaps(cs, a) or overlaps(cs, b)


def test_pipeline_releases_gpu_during_cpu_steps(harness):
    c = harness.c
    # job A: gpu then a long CPU step; job B (gpu) must run during A's CPU step
    s, a = c.submit([{"name": "g", "engine": "fake", "op": "gpu", "params": {"sleep_s": 0.3}},
                     {"name": "c", "engine": "fake", "op": "cpu_sleep", "params": {"sleep_s": 2.0}}])
    time.sleep(0.1)
    s, b = c.submit([{"name": "g", "engine": "fake", "op": "gpu", "params": {"sleep_s": 0.3}}])
    c.wait(a["id"]), c.wait(b["id"])
    assert overlaps(spans(harness, a["id"], "c"), spans(harness, b["id"], "g"))
    assert not overlaps(spans(harness, a["id"], "g"), spans(harness, b["id"], "g"))


def test_cpu_slots_cap(make_harness):
    h = make_harness({"cpu_slots": 1})
    c = h.c
    s, a = c.submit([{"engine": "fake", "op": "cpu_sleep", "params": {"sleep_s": 0.6}}])
    s, b = c.submit([{"engine": "fake", "op": "cpu_sleep", "params": {"sleep_s": 0.6}}])
    c.wait(b["id"], states=("queued",))
    c.wait(a["id"]), c.wait(b["id"])
    assert not overlaps(spans(h, a["id"], "cpu_sleep"), spans(h, b["id"], "cpu_sleep"))


def test_lease_blocks_harness_and_harness_blocks_lease(harness):
    c = harness.c
    s, l = c.post("/v1/lock/acquire", {"holder": "imagegen:3f00aa", "ttl_s": 30})
    assert s == 200 and l["granted"], l
    s, j = c.submit([{"engine": "fake", "op": "gpu", "params": {"sleep_s": 0.2}}])
    w = c.wait(j["id"], states=("waiting_gpu",))
    assert w["holder_ahead"] == "imagegen job 3f00aa"
    s, lk = c.get("/v1/lock")
    assert lk["holder"] == "imagegen job 3f00aa" and lk["queue"] == 1
    s, caps = c.get("/v1/capabilities")
    assert caps["gpu"]["lock"]["holder"] == "imagegen job 3f00aa"
    s, r = c.post("/v1/lock/renew", {"holder": "imagegen:3f00aa", "ttl_s": 30})
    assert s == 200 and r["granted"]
    s, r = c.post("/v1/lock/release", {"holder": "imagegen:3f00aa"})
    assert r["released"] is True
    assert c.wait(j["id"])["state"] == "done"
    # lease after a ComfyUI-holding lease -> /free before the subprocess engine
    assert len(harness.comfy.frees) == 1
    # now harness holds the GPU: a lease waits its turn, visibly
    s, j2 = c.submit([{"engine": "fake", "op": "gpu", "params": {"sleep_s": 1.0}}])
    c.wait(j2["id"], states=("running",))
    s, l2 = c.post("/v1/lock/acquire", {"holder": "imagegen:77", "ttl_s": 30})
    assert l2["granted"] is False and l2["holder_ahead"] == "job %s/step gpu" % j2["id"] and l2["position"] == 0
    c.wait(j2["id"])
    s, l2 = c.post("/v1/lock/acquire", {"holder": "imagegen:77", "ttl_s": 30})
    assert l2["granted"] is True
    c.post("/v1/lock/release", {"holder": "imagegen:77"})


def test_expired_lease_is_dropped_and_logged(harness):
    c = harness.c
    s, l = c.post("/v1/lock/acquire", {"holder": "imagegen:gone", "ttl_s": 1})
    assert l["granted"]
    s, j = c.submit([{"engine": "fake", "op": "gpu", "params": {"sleep_s": 0.1}}])
    assert c.wait(j["id"], timeout=10)["state"] == "done"
    s, lk = c.get("/v1/lock")
    assert any("expired" in e["msg"] for e in lk["events"])
    s, r = c.post("/v1/lock/renew", {"holder": "imagegen:gone", "ttl_s": 5})
    assert s == 404


def test_lease_validation(harness):
    c = harness.c
    s, e = c.post("/v1/lock/acquire", {"holder": "someone", "ttl_s": 5})
    assert s == 400 and e["error"] == "invalid"
    s, e = c.post("/v1/lock/acquire", {"holder": "imagegen:x", "ttl_s": 99999})
    assert s == 400


def test_devon_busy_fails_fast_or_waits_visibly(harness):
    c = harness.c
    harness.nvml.util_pct = 80
    s, j = c.submit([{"engine": "fake", "op": "gpu", "params": {"sleep_s": 0.1}}])
    j = c.wait(j["id"])
    assert j["state"] == "failed" and j["error"]["code"] == "gpu_busy_devon", j
    assert "80%" in j["error"]["message"]
    assert j["steps"][0]["state"] == "queued"   # nothing ran
    assert_valid("job", j)
    # CPU jobs are unaffected
    s, cj = c.submit([{"engine": "fake", "op": "ok"}])
    assert c.wait(cj["id"])["state"] == "done"
    # wait_for_gpu_s: waits with holder_ahead naming Devon, then runs when the GPU frees up
    s, j = c.submit([{"engine": "fake", "op": "gpu", "params": {"sleep_s": 0.1}}], wait_for_gpu_s=60)
    w = c.wait(j["id"], states=("waiting_gpu",))
    t0 = time.time()
    while not (w.get("holder_ahead") or "").startswith("Devon") and time.time() - t0 < 5:
        s, w = c.get("/v1/jobs/" + j["id"])
    assert w["holder_ahead"].startswith("Devon (GPU 80% busy")
    harness.nvml.util_pct = 1
    assert c.wait(j["id"])["state"] == "done"
    # ... and a retry of the failed one works now
    s, caps = c.get("/v1/capabilities")
    assert caps["gpu"]["devon_busy"] is False


def test_devon_vram_over_baseline(harness):
    c = harness.c
    s, j = c.submit([{"engine": "fake", "op": "gpu", "params": {"sleep_s": 0.05}}])
    assert c.wait(j["id"])["state"] == "done"       # baseline = 800 from the idle sample
    assert harness.d.monitor.baseline_mb == 800
    harness.nvml.used_mb = 800 + 2000
    s, j = c.submit([{"engine": "fake", "op": "gpu", "params": {"sleep_s": 0.05}}])
    j = c.wait(j["id"])
    assert j["error"]["code"] == "gpu_busy_devon" and "+2000 MB" in j["error"]["message"]


def test_benchmark_refuses_while_devon_busy_even_with_wait(harness):
    c = harness.c
    harness.nvml.util_pct = 90
    s, j = c.submit([{"engine": "fake", "op": "gpu", "params": {"sleep_s": 0.05}}], kind="benchmark", wait_for_gpu_s=60)
    j = c.wait(j["id"])
    assert j["error"]["code"] == "gpu_busy_devon"
    harness.nvml.util_pct = 0
    s, j = c.submit([{"engine": "fake", "op": "gpu", "params": {"sleep_s": 0.05}},
                     {"engine": "fake", "op": "ok"}], kind="benchmark")
    assert c.wait(j["id"])["state"] == "done"
    s, caps = c.get("/v1/capabilities?refresh=1")
    fake = next(e for e in caps["engines"] if e["id"] == "fake")
    est = fake["ops"]["gpu"]["est_s"]
    assert est["typical"] is not None and est["basis"].startswith("benchmark")
    assert fake["ops"]["crash"]["est_s"] == {"cold": None, "warm": None, "typical": None, "basis": "no benchmark"}


def test_external_comfyui_run_counts_as_holder(harness):
    c = harness.c
    harness.comfy.is_up = True
    harness.comfy.running = 1
    s, j = c.submit([{"engine": "fake", "op": "gpu", "params": {"sleep_s": 0.05}}])
    t0 = time.time()
    w = None
    while time.time() - t0 < 5:
        s, w = c.get("/v1/jobs/" + j["id"])
        if (w.get("holder_ahead") or "").startswith("comfyui:external"):
            break
        time.sleep(0.05)
    assert w["state"] == "waiting_gpu" and w["holder_ahead"].startswith("comfyui:external")
    harness.comfy.running = 0
    assert c.wait(j["id"])["state"] == "done"


def test_comfyui_free_tolerant_when_down_but_visible(harness):
    c = harness.c
    harness.comfy.is_up = False
    s, l = c.post("/v1/lock/acquire", {"holder": "imagegen:a", "ttl_s": 30})
    c.post("/v1/lock/release", {"holder": "imagegen:a"})
    s, j = c.submit([{"engine": "fake", "op": "gpu", "params": {"sleep_s": 0.05}}])
    assert c.wait(j["id"])["state"] == "done"
    s, lk = c.get("/v1/lock")
    assert lk["last_free"]["ok"] is False and "failed" in lk["last_free"]["error"]
    assert any("/free failed" in e["msg"] for e in lk["events"])
    s, caps = c.get("/v1/capabilities")
    assert caps["gpu"]["comfyui"]["up"] is False and "comfyui" in caps["unavailable"]


def test_no_nvml_degrades_with_reasons(make_harness):
    h = make_harness(nvml=NoNvml())
    c = h.c
    s, caps = c.get("/v1/capabilities")
    assert s == 200
    g = caps["gpu"]
    assert g["name"] is None and g["vram_total_mb"] is None and g["util_pct"] is None and g["devon_busy"] is None
    assert "NVML unavailable" in caps["unavailable"]["gpu"]
    # GPU jobs still run (cannot tell whether Devon is busy: said so, not guessed)
    s, j = c.submit([{"engine": "fake", "op": "gpu", "params": {"sleep_s": 0.05}}])
    j = c.wait(j["id"])
    assert j["state"] == "done"
    s, man = c.get("/v1/jobs/%s/manifest" % j["id"])
    assert man["host"]["gpu"] is None and "NVML unavailable" in man["host"]["gpu_error"]
    assert "vram_mb" not in man["steps"][0]
    req = json.load(open(os.path.join(h.d.cfg.jobs_dir, j["id"], "steps", "001-gpu", "request.json")))
    assert req["vram_budget_mb"] is None and req["device"] == "cuda:0"


# ---- ComfyUI warm reuse: params.free=false on a comfyui step when the next GPU step is comfyui too ----------
def _comfy_alias_engines(tmp_path):
    """engines_dir with the fake engine under two ids: `fake` and `comfyui` (the daemon only looks at the id)."""
    import shutil
    src = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "engines", "fake")
    for name in ("fake", "comfyui"):
        d = tmp_path / "engines_src" / name
        shutil.copytree(src, d)
        ej = d / "engine.json"
        doc = json.loads(ej.read_text())
        doc["id"] = name
        ej.write_text(json.dumps(doc))
    return str(tmp_path / "engines_src")


def _step_params(h, jid, step):
    jd = os.path.join(h.d.cfg.jobs_dir, jid, "steps")
    d = next(x for x in os.listdir(jd) if x.endswith("-" + step))
    return json.load(open(os.path.join(jd, d, "request.json")))["params"]


def test_comfyui_free_false_between_consecutive_comfyui_steps(make_harness, tmp_path):
    h = make_harness({"engines_dir": _comfy_alias_engines(tmp_path)})
    c = h.c
    s, j = c.submit([{"name": "a", "engine": "comfyui", "op": "gpu", "params": {"sleep_s": 0.1}},
                     {"name": "cpu", "engine": "fake", "op": "ok"},
                     {"name": "b", "engine": "comfyui", "op": "gpu", "params": {"sleep_s": 0.1}},
                     {"name": "c", "engine": "fake", "op": "gpu", "params": {"sleep_s": 0.1}},
                     {"name": "d", "engine": "comfyui", "op": "gpu", "params": {"sleep_s": 0.1, "free": True}}])
    assert c.wait(j["id"])["state"] == "done"
    assert _step_params(h, j["id"], "a")["free"] is False       # next GPU step (b) is comfyui; the CPU step between is ignored
    assert "free" not in _step_params(h, j["id"], "b")         # next GPU step is another engine: adapter frees as before
    assert _step_params(h, j["id"], "d")["free"] is True       # an explicit value is never overridden
    assert len(h.comfy.frees) >= 1                             # and the daemon still /frees before the non-ComfyUI step


def test_comfyui_free_false_between_back_to_back_jobs(make_harness, tmp_path):
    h = make_harness({"engines_dir": _comfy_alias_engines(tmp_path)})
    c = h.c
    s, blocker = c.submit([{"name": "blk", "engine": "fake", "op": "gpu", "params": {"sleep_s": 0.8}}])
    c.wait(blocker["id"], states=("running",))
    s, j1 = c.submit([{"name": "g", "engine": "comfyui", "op": "gpu", "params": {"sleep_s": 0.1}}])
    s, j2 = c.submit([{"name": "g", "engine": "comfyui", "op": "gpu", "params": {"sleep_s": 0.1}}])
    c.wait(j1["id"], states=("waiting_gpu",)), c.wait(j2["id"], states=("waiting_gpu",))
    for j in (blocker, j1, j2):
        assert c.wait(j["id"])["state"] == "done"
    assert _step_params(h, j1["id"], "g")["free"] is False       # j2's comfyui step was waiting behind it
    assert "free" not in _step_params(h, j2["id"], "g")          # nothing follows: models are released as before
