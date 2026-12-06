"""Fake engine adapter: exercises the whole job lifecycle without a GPU.

ops: ok, copy, cpu_sleep, gpu (sleeps, writes its run span), progress, crash
(exit 3, no response), oom (cuda_oom unless params.offload), fail
(engine_error), hang (never ends: timeouts/cancel), spawn_child (a grandchild
that must die with the tree), script (runs script.py with hx globals), health.
"""
import json
import os
import struct
import subprocess
import sys
import time
import zlib

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "_common"))
import hx  # noqa: E402


def png_1x1(path):
    def chunk(t, d):
        return struct.pack(">I", len(d)) + t + d + struct.pack(">I", zlib.crc32(t + d) & 0xFFFFFFFF)
    raw = b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", 1, 1, 8, 2, 0, 0, 0)) \
        + chunk(b"IDAT", zlib.compress(b"\x00\x80\x80\x80")) + chunk(b"IEND", b"")
    with open(path, "wb") as f:
        f.write(raw)


def main():
    req = hx.read_request()
    op, p, out = req["op"], req.get("params", {}), req["dirs"]["out"]
    ver = hx.versions([])
    if op == "health":
        hx.write_response(outputs=[], versions=ver)
    elif op == "ok":
        path = os.path.join(out, "out.txt")
        with open(path, "w") as f:
            f.write(json.dumps({"msg": p.get("msg", "hello"), "seed": req.get("seed"), "cwd": os.getcwd(),
                                "temp": os.environ.get("TEMP"), "cuda": os.environ.get("CUDA_VISIBLE_DEVICES"),
                                "device": req.get("device")}))
        print("ok op wrote", path)
        hx.write_response(outputs=[{"name": "text", "path": path, "kind": "text"}], versions=ver)
    elif op == "copy":
        src = req["inputs"]["src"]
        path = os.path.join(out, "copy" + os.path.splitext(src)[1])
        with open(src, "rb") as a, open(path, "wb") as b:
            b.write(a.read() + p.get("append", "").encode())
        hx.write_response(outputs=[{"name": "copy", "path": path, "kind": "file"}], versions=ver)
    elif op in ("gpu", "cpu_sleep"):
        t0 = time.time()
        n = 5
        for i in range(n):
            time.sleep(float(p.get("sleep_s", 0.5)) / n)
            hx.progress((i + 1) / n, "tick %d/%d" % (i + 1, n))
        span = os.path.join(out, "span.json")
        with open(span, "w") as f:
            json.dump({"start": t0, "end": time.time(), "job": req["job_id"], "step": req["name"],
                       "vram_budget_mb": req.get("vram_budget_mb")}, f)
        outs = [{"name": "span", "path": span, "kind": "json"}]
        if op == "gpu":
            img = os.path.join(out, "image.png")
            png_1x1(img)
            outs.append({"name": "image", "path": img, "kind": "image/png"})
            png_1x1(os.path.join(req["dirs"]["previews"], "contact.png"))
        secs = time.time() - t0
        # params.bare_seconds: a bare number, as the geometry adapter once wrote (the daemon must cope)
        hx.write_response(outputs=outs, versions=ver, metrics={"seconds": secs if p.get("bare_seconds") else {"run": secs}})
    elif op == "progress":
        for i in range(4):
            hx.progress(i / 4, "stage %d" % i)
            time.sleep(0.05)
        path = os.path.join(out, "progress.txt")
        open(path, "w").write("done")
        hx.write_response(outputs=[{"name": "text", "path": path, "kind": "text"}], versions=ver)
    elif op == "crash":
        sys.stderr.write("fake engine: about to crash\n")
        sys.stderr.flush()
        os._exit(3)
    elif op == "oom":
        if p.get("offload"):
            path = os.path.join(out, "lowvram.txt")
            open(path, "w").write("offload=%s" % p["offload"])
            hx.write_response(outputs=[{"name": "text", "path": path, "kind": "text"}], versions=ver)
        else:
            hx.fail("cuda_oom", "CUDA out of memory (fake)", detail={"peak_mb": 12000})
    elif op == "fail":
        hx.fail("engine_error", p.get("msg", "fake failure"))
    elif op == "hang":
        print("hanging", flush=True)
        while True:
            time.sleep(1)
    elif op == "spawn_child":
        child = subprocess.Popen([sys.executable, "-c", "import time\nwhile True: time.sleep(1)"])
        with open(os.path.join(out, "child.pid"), "w") as f:
            f.write(str(child.pid))
        hx.progress(0.5, "child %d started" % child.pid)
        while True:
            time.sleep(1)
    elif op == "script":
        g = {"__name__": "__main__", "hx": hx, "__file__": req["script"]}
        sys.argv = [req["script"]] + ["--%s=%s" % kv for kv in (req.get("args") or {}).items()]
        try:
            with open(req["script"], "r", encoding="utf-8") as f:
                code = compile(f.read(), req["script"], "exec")
            exec(code, g)
        except SystemExit as e:
            if e.code not in (None, 0):
                hx.fail("script_error", "script exited with %s" % e.code)
        except BaseException as e:  # noqa: BLE001
            import traceback
            traceback.print_exc()
            hx.fail("script_error", "%s: %s" % (type(e).__name__, e))
        outs = []
        for d in req.get("declared_outputs") or []:
            path = os.path.join(out, d)
            if not os.path.isfile(path):
                hx.fail("outputs_missing", "declared output %s was not written" % d)
            outs.append({"name": d, "path": path, "kind": "file"})
        hx.write_response(outputs=outs, versions=ver)
    else:
        hx.fail("bad_input", "unknown op %s" % op)


if __name__ == "__main__":
    main()
