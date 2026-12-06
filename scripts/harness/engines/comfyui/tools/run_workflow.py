"""Run a harness workflow's comfyui steps WITHOUT the daemon (for testing on homepc before harnessd is installed).

  python run_workflow.py <workflow id> --out <dir> [--param k=v ...] [--input name=path ...] [--seed N] [--version X]

Expands the workflow like harnessd/workflows.py (defaults from params_schema, {{param}}, {{!bool}}, {{seed}}),
runs each step through ../adapter.py exactly as the daemon would (request.json -> response.json), chains
`input:` / `step:<name>/<output>` references, and writes <out>/summary.json with seconds and the adapter's
metrics (device_peak_mb from nvidia-smi sampling). Only comfyui steps are supported. Stdlib only.
Param values are parsed as JSON when possible (4, 0.5, true, [1,2]) else kept as strings.
"""
import argparse
import json
import os
import re
import subprocess
import sys
import time

HERE = os.path.dirname(os.path.abspath(__file__))
ENG = os.path.dirname(HERE)
WF = os.path.join(ENG, "..", "..", "workflows")
FULL = re.compile(r"^\{\{(!?)([A-Za-z0-9_]+)\}\}$")
PART = re.compile(r"\{\{(!?)([A-Za-z0-9_]+)\}\}")


def sub(v, p):
    if isinstance(v, str):
        m = FULL.match(v)
        if m:
            neg, name = m.groups()
            if name not in p:
                raise SystemExit("workflow needs param %r" % name)
            return (not p[name]) if neg else p[name]
        return PART.sub(lambda mm: str((not p[mm.group(2)]) if mm.group(1) else p[mm.group(2)]), v)
    if isinstance(v, dict):
        return {k: sub(x, p) for k, x in v.items()}
    if isinstance(v, list):
        return [sub(x, p) for x in v]
    return v


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("workflow")
    ap.add_argument("--out", required=True)
    ap.add_argument("--param", action="append", default=[])
    ap.add_argument("--input", action="append", default=[])
    ap.add_argument("--seed", type=int, default=12345)
    ap.add_argument("--version")
    ap.add_argument("--python", default=sys.executable)
    a = ap.parse_args()
    wdir = os.path.join(WF, a.workflow)
    vers = sorted(f[:-5] for f in os.listdir(wdir) if re.match(r"^\d+\.\d+\.\d+\.json$", f))
    ver = a.version or vers[-1]
    with open(os.path.join(wdir, ver + ".json"), "r", encoding="utf-8") as f:
        wf = json.load(f)
    p = {k: v["default"] for k, v in wf["params_schema"].get("properties", {}).items() if "default" in v}
    for kv in a.param:
        k, _, v = kv.partition("=")
        try:
            p[k] = json.loads(v)
        except ValueError:
            p[k] = v
    p.setdefault("seed", a.seed)
    if p.get("seed") is None:
        p["seed"] = a.seed
    ins = {}
    for kv in a.input:
        k, _, v = kv.partition("=")
        ins[k] = os.path.abspath(v)
    for k, d in wf["inputs"].items():
        if d["required"] and k not in ins:
            raise SystemExit("missing input %r" % k)
    out = os.path.abspath(a.out)
    os.makedirs(out, exist_ok=True)
    done = {}
    summary = {"workflow": a.workflow, "version": ver, "params": p, "steps": []}
    t_all = time.time()
    for n, st in enumerate(wf["steps"], 1):
        st = sub(st, p)
        sdir = os.path.join(out, "steps", "%03d-%s" % (n, st["name"]))
        odir = os.path.join(sdir, "outputs")
        os.makedirs(odir, exist_ok=True)
        os.makedirs(os.path.join(sdir, "previews"), exist_ok=True)
        inputs = {}
        for k, ref in (st.get("inputs") or {}).items():
            if ref.startswith("input:"):
                inputs[k] = ins[ref[6:]]
            elif ref.startswith("step:"):
                sname, oname = ref[5:].split("/", 1)
                inputs[k] = done[sname][oname]
            else:
                raise SystemExit("unsupported input ref %r" % ref)
        if st["engine"] != "comfyui":
            raise SystemExit("only comfyui steps are supported here (%s)" % st["engine"])
        req = {"schema": "harness.step-request/1", "job_id": "hj_20261206_000000_%06x" % (int(time.time()) & 0xFFFFFF), "step": n, "name": st["name"],
               "engine": "comfyui", "op": st["op"], "params": st.get("params", {}), "seed": p["seed"], "inputs": inputs, "models": {},
               "dirs": {"work": os.path.join(out, "work"), "out": odir, "previews": os.path.join(sdir, "previews")},
               "timeout_s": st.get("timeout_s", 900)}
        os.makedirs(req["dirs"]["work"], exist_ok=True)
        rp = os.path.join(sdir, "request.json")
        with open(rp, "w", encoding="utf-8") as f:
            json.dump(req, f, indent=1)
        t0 = time.time()
        proc = subprocess.run([a.python, "-I", os.path.join(ENG, "adapter.py"), rp], capture_output=True, text=True)
        dt = time.time() - t0
        with open(os.path.join(sdir, "stdout.txt"), "w", encoding="utf-8") as f:
            f.write(proc.stdout)
        with open(os.path.join(sdir, "stderr.txt"), "w", encoding="utf-8") as f:
            f.write(proc.stderr)
        resp_path = os.path.join(sdir, "response.json")
        resp = json.load(open(resp_path, encoding="utf-8")) if os.path.exists(resp_path) else {"ok": False, "error": {"code": "engine_crashed", "message": proc.stderr[-800:]}}
        rec = {"step": st["name"], "wall_s": round(dt, 1), "ok": resp["ok"], "error": resp.get("error"), "metrics": resp.get("metrics"),
               "outputs": [{"name": o["name"], "path": o["path"], "bytes": os.path.getsize(o["path"])} for o in resp.get("outputs", [])]}
        summary["steps"].append(rec)
        print("step %s: ok=%s %.1fs peak_vram=%s MB %s" % (st["name"], resp["ok"], dt, (resp.get("metrics") or {}).get("device_peak_mb"),
                                                           "" if resp["ok"] else json.dumps(resp["error"])[:600]))
        if not resp["ok"]:
            break
        done[st["name"]] = {o["name"]: o["path"] for o in resp["outputs"]}
    summary["total_s"] = round(time.time() - t_all, 1)
    summary["ok"] = all(s["ok"] for s in summary["steps"]) and len(summary["steps"]) == len(wf["steps"])
    with open(os.path.join(out, "summary.json"), "w", encoding="utf-8") as f:
        json.dump(summary, f, indent=1)
    print(json.dumps({"ok": summary["ok"], "total_s": summary["total_s"], "outputs": {s["step"]: [o["name"] for o in s["outputs"]] for s in summary["steps"]}}))


if __name__ == "__main__":
    main()
