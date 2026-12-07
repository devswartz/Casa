"""Adapter metrics are engine-written: a malformed `seconds` must not crash the job in the daemon."""


def test_bare_number_metrics_seconds_is_run_time(harness):
    c = harness.c
    s, j = c.submit([{"engine": "fake", "op": "cpu_sleep", "params": {"sleep_s": 0.1, "bare_seconds": True}}])
    assert s in (200, 201, 202), j
    j = c.wait(j["id"])
    assert j["state"] == "done", j.get("error")
    s, man = c.get("/v1/jobs/%s/manifest" % j["id"])
    assert s == 200
    assert man["steps"][0]["timings_s"]["run"] >= 0.05
