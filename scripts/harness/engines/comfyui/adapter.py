"""comfyui engine adapter (docs/image-3d-harness.md §2.3, §2.4). Usage: python -I adapter.py <request.json>

Stdlib only; run with the daemon's Python. Talks to ComfyUI over HTTP on 127.0.0.1:8188
(env HX_COMFY_URL overrides, used by the tests). ComfyUI keeps its own process.

Ops
  graph     params.graph = an API-format graph (object), or inputs.graph = path to a graph.json.
  template  params.template = workflow id (scripts/harness/workflows/<id>/<graph file>), or
            params.graph_file = absolute path of a graph. Default graph file: graph.json.
  health    ComfyUI answers, and every node class in custom_nodes.json "classes" exists.

Template language (graph "graph" and "template" ops; whole graph is walked once):
  "{{name}}"          the whole string is replaced by the typed param value (number, bool, list...)
  "{{name|default}}"  same, default is a JSON literal (4, 0.5, true, "text") or a bare string
  "...{{name}}..."    inside a longer string: str() interpolation
  "{{seed}}"          the step's seed (random 31-bit when the request has none; reported in metrics)
  "{{input.<name>}}"  the ComfyUI input filename the adapter uploaded for step input <name>
                      ("{{input.<name>.<i>}}" for list inputs)
  Reserved params (not template variables): graph, graph_name, graph_file, template, bindings (merged into the
  variables), free, poll_s, wait_up_s, outputs.

Outputs: nodes whose _meta.title is "out:<name>" (SaveImage, HXSaveImage16, HXSaveText, PreviewImage,
PreviewAny ...). Several images from one node become <name>, <name>_1, ... With no "out:" node every
SaveImage result (type "output") is returned as "image", "image_1", ... Text results become <name>.json
(if the text parses as JSON) or <name>.txt.
"""
import json
import os
import random
import re
import signal
import socket
import struct
import subprocess
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid
import base64

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, "..", "_common"))  # -I drops the script dir from sys.path

import hx  # noqa: E402

RESERVED = {"graph", "graph_name", "graph_file", "template", "bindings", "free", "poll_s", "wait_up_s", "outputs", "ws"}
TPL_RE = re.compile(r"\{\{\s*([A-Za-z0-9_.]+)\s*(?:\|([^}]*))?\}\}")
MIME = {".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp",
        ".exr": "image/exr", ".json": "data/json", ".txt": "text/plain"}
LOADER_KEYS = ("ckpt_name", "unet_name", "vae_name", "clip_name", "clip_name1", "clip_name2", "lora_name",
               "control_net_name", "model_name", "model", "sam_model", "upscale_model")


class StepError(Exception):
    def __init__(self, code, msg, detail=None):
        Exception.__init__(self, msg)
        self.code, self.msg, self.detail = code, msg, detail


# ------------------------------------------------------------------ templating
def _literal(s):
    s = s.strip()
    try:
        return json.loads(s)
    except ValueError:
        return s


def substitute(node, variables, missing):
    """Walk a JSON value; resolve {{...}} strings. Unbound names without default go to ``missing``."""
    if isinstance(node, dict):
        return {k: substitute(v, variables, missing) for k, v in node.items()}
    if isinstance(node, list):
        return [substitute(v, variables, missing) for v in node]
    if not isinstance(node, str) or "{{" not in node:
        return node
    whole = TPL_RE.fullmatch(node.strip())
    if whole:
        return _resolve(whole.group(1), whole.group(2), variables, missing)

    def rep(m):
        v = _resolve(m.group(1), m.group(2), variables, missing)
        return v if isinstance(v, str) else json.dumps(v)
    return TPL_RE.sub(rep, node)


def _resolve(name, default, variables, missing):
    if name in variables and variables[name] is not None:
        return variables[name]
    if default is not None:
        return _literal(default)
    missing.add(name)
    return None


# ------------------------------------------------------------------ http
class Comfy:
    def __init__(self, base):
        self.base = base.rstrip("/")

    def _req(self, method, path, data=None, headers=None, timeout=30):
        req = urllib.request.Request(self.base + path, data=data, method=method, headers=headers or {})
        with urllib.request.urlopen(req, timeout=timeout) as r:
            return r.status, r.read()

    def get_json(self, path, timeout=30):
        return json.loads(self._req("GET", path, timeout=timeout)[1])

    def post_json(self, path, obj, timeout=60):
        return self._req("POST", path, json.dumps(obj).encode("utf-8"), {"Content-Type": "application/json"}, timeout)

    def get_bytes(self, path, timeout=120):
        return self._req("GET", path, timeout=timeout)[1]

    def upload(self, filename, data, subfolder="hx"):
        boundary = "----hx" + uuid.uuid4().hex
        body = []
        for k, v in (("type", "input"), ("subfolder", subfolder), ("overwrite", "true")):
            body.append(("--%s\r\nContent-Disposition: form-data; name=\"%s\"\r\n\r\n%s\r\n" % (boundary, k, v)).encode())
        body.append(("--%s\r\nContent-Disposition: form-data; name=\"image\"; filename=\"%s\"\r\n"
                     "Content-Type: application/octet-stream\r\n\r\n" % (boundary, filename)).encode())
        body.append(data)
        body.append(("\r\n--%s--\r\n" % boundary).encode())
        _, raw = self._req("POST", "/upload/image", b"".join(body),
                           {"Content-Type": "multipart/form-data; boundary=" + boundary}, 120)
        r = json.loads(raw)
        return (r.get("subfolder") + "/" if r.get("subfolder") else "") + r["name"]


def http_error_body(e):
    try:
        return e.read().decode("utf-8", "replace")
    except Exception:
        return ""


# ------------------------------------------------------------------ minimal websocket (progress only)
class WS:
    """Just enough RFC 6455 to read text frames from ComfyUI's /ws. Optional: failure only loses progress."""

    def __init__(self, base, client_id):
        u = urllib.parse.urlparse(base)
        self.sock = socket.create_connection((u.hostname, u.port or 80), timeout=5)
        key = base64.b64encode(os.urandom(16)).decode()
        self.sock.sendall(("GET /ws?clientId=%s HTTP/1.1\r\nHost: %s:%s\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n"
                           "Sec-WebSocket-Key: %s\r\nSec-WebSocket-Version: 13\r\n\r\n"
                           % (client_id, u.hostname, u.port or 80, key)).encode())
        buf = b""
        while b"\r\n\r\n" not in buf:
            c = self.sock.recv(4096)
            if not c:
                raise OSError("ws closed in handshake")
            buf += c
        head, self.buf = buf.split(b"\r\n\r\n", 1)
        if b" 101 " not in head.split(b"\r\n")[0]:
            raise OSError("ws handshake refused: %r" % head.split(b"\r\n")[0])

    def _need(self, n):
        while len(self.buf) < n:
            c = self.sock.recv(65536)
            if not c:
                raise OSError("ws closed")
            self.buf += c

    def read(self, timeout):
        """Return one text message (str), None on timeout, or raise OSError when closed."""
        self.sock.settimeout(timeout)
        try:
            while True:
                self._need(2)
                b0, b1 = self.buf[0], self.buf[1]
                ln, off = b1 & 0x7F, 2
                if ln == 126:
                    self._need(4)
                    ln, off = struct.unpack(">H", self.buf[2:4])[0], 4
                elif ln == 127:
                    self._need(10)
                    ln, off = struct.unpack(">Q", self.buf[2:10])[0], 10
                self._need(off + ln)
                payload, self.buf = self.buf[off:off + ln], self.buf[off + ln:]
                op = b0 & 0x0F
                if op == 8:
                    raise OSError("ws closed by peer")
                if op == 1:
                    return payload.decode("utf-8", "replace")
                if op == 9:  # ping -> pong (unmasked is tolerated by ComfyUI/aiohttp servers? mask it to be correct)
                    mask = os.urandom(4)
                    self.sock.sendall(bytes([0x8A, 0x80 | len(payload)]) + mask +
                                      bytes(b ^ mask[i % 4] for i, b in enumerate(payload)))
                # binary (previews) and others: ignore
        except socket.timeout:
            return None

    def close(self):
        try:
            self.sock.close()
        except OSError:
            pass


# ------------------------------------------------------------------ GPU sampling
def gpu_used_mb():
    try:
        out = subprocess.run(["nvidia-smi", "--query-gpu=memory.used", "--format=csv,noheader,nounits"],
                             capture_output=True, text=True, timeout=5).stdout.strip().splitlines()
        return int(out[0]) if out else None
    except (OSError, ValueError, subprocess.SubprocessError):
        return None


# ------------------------------------------------------------------ errors
def map_validation_error(body):
    """/prompt 400 body -> StepError."""
    try:
        doc = json.loads(body)
    except ValueError:
        return StepError("engine_error", "ComfyUI rejected the prompt: %s" % body[:500])
    err = doc.get("error") or {}
    node_errors = doc.get("node_errors") or {}
    texts = [json.dumps(err)] + [json.dumps(v) for v in node_errors.values()]
    blob = " ".join(texts)
    msg = err.get("message") or "prompt rejected"
    first = None
    for nid, ne in node_errors.items():
        for e in ne.get("errors", []):
            first = "node %s (%s): %s %s" % (nid, ne.get("class_type"), e.get("message"), e.get("details", ""))
            break
        if first:
            break
    detail = {"error": err, "node_errors": node_errors}
    for ne in node_errors.values():
        for e in ne.get("errors", []):
            d = str(e.get("details", "")) + " " + str(e.get("message", ""))
            if e.get("type") == "value_not_in_list" and re.search(r"(_name|model|ckpt|lora|vae|unet|clip)\w*: '", d) and \
                    (re.search(r"\.(safetensors|ckpt|pth|pt|bin|gguf)'", d) or "not in []" in d):
                return StepError("model_missing", "%s (node %s, %s)" % (d.strip(), "?", ne.get("class_type")), detail)
    if err.get("type") in ("invalid_prompt", "prompt_no_outputs") and "class_type" in blob and "does not exist" in blob:
        return StepError("engine_error", "node class missing: " + (first or msg), detail)
    return StepError("bad_input", first or msg, detail)


def map_execution_error(status):
    for m in status.get("messages", []):
        if m[0] == "execution_error":
            d = m[1]
            etype = d.get("exception_type", "")
            emsg = d.get("exception_message", "")
            blob = (etype + " " + emsg).lower()
            detail = {"node_id": d.get("node_id"), "node_type": d.get("node_type"), "exception_type": etype,
                      "traceback": (d.get("traceback") or [])[-12:]}
            text = "ComfyUI node %s (%s): %s: %s" % (d.get("node_id"), d.get("node_type"), etype, emsg.strip())
            if "out of memory" in blob or "outofmemory" in blob or "cuda error: out of memory" in blob:
                return StepError("cuda_oom", text, detail)
            if "no space left" in blob:
                return StepError("disk_full", text, detail)
            if "not found" in blob and ("model" in blob or ".safetensors" in blob or ".pth" in blob or ".ckpt" in blob):
                return StepError("model_missing", text, detail)
            return StepError("engine_error", text, detail)
        if m[0] == "execution_interrupted":
            return StepError("engine_error", "ComfyUI execution interrupted", m[1])
    return StepError("engine_error", "ComfyUI reported status %s" % status.get("status_str"), status)


# ------------------------------------------------------------------ ops
class Step:
    def __init__(self, req):
        self.req = req
        self.p = dict(req.get("params") or {})
        self.base = os.environ.get("HX_COMFY_URL") or self.p.get("comfy_url") or "http://127.0.0.1:8188"
        self.c = Comfy(self.base)
        self.client_id = uuid.uuid4().hex
        self.prompt_id = None
        self.warnings = []
        self.metrics = {}

    # --- connectivity
    def wait_up(self):
        limit = float(self.p.get("wait_up_s", 20))
        t0, last = time.time(), None
        while True:
            try:
                return self.c.get_json("/system_stats", timeout=10)
            except (urllib.error.URLError, OSError, ValueError) as e:
                last = e
            if time.time() - t0 >= limit:
                raise StepError("comfyui_down", "ComfyUI is not answering at %s: %s" % (self.base, last))
            time.sleep(2)

    # --- graph assembly
    def load_graph(self):
        p, req = self.p, self.req
        op = req["op"]
        if op == "template":
            if p.get("graph_file"):
                path = p["graph_file"]
            else:
                wid = p.get("template")
                if not wid:
                    raise StepError("bad_input", "template op needs params.template (workflow id) or params.graph_file")
                if not re.fullmatch(r"[a-z0-9_.]+", wid):
                    raise StepError("bad_input", "bad template id %r" % wid)
                gname = p.get("graph_name", "graph.json")
                if not isinstance(gname, str) or not re.fullmatch(r"graph(\.[A-Za-z0-9_-]+)?\.json", gname):
                    raise StepError("bad_input", "bad graph_name %r (graph.json or graph.<variant>.json)" % (gname,))
                path = os.path.join(HERE, "..", "..", "workflows", wid, gname)
            if not os.path.isfile(path):
                raise StepError("bad_input", "template graph not found: %s" % os.path.normpath(path))
            with open(path, "r", encoding="utf-8") as f:
                return json.load(f)
        # graph op
        g = p.get("graph")
        if isinstance(g, dict):
            return g
        gp = (req.get("inputs") or {}).get("graph")
        if isinstance(gp, str) and os.path.isfile(gp):
            with open(gp, "r", encoding="utf-8") as f:
                return json.load(f)
        raise StepError("bad_input", "graph op needs params.graph (API-format object) or inputs.graph (graph.json)")

    def upload_inputs(self):
        uploaded = {}
        job = (self.req.get("job_id") or "job").replace("_", "")[-14:]
        for name, val in (self.req.get("inputs") or {}).items():
            if name == "graph":
                continue
            paths = val if isinstance(val, list) else [val]
            names = []
            for i, path in enumerate(paths):
                if not os.path.isfile(path):
                    raise StepError("bad_input", "input %s: file not found: %s" % (name, path))
                ext = os.path.splitext(path)[1].lower() or ".png"
                with open(path, "rb") as f:
                    data = f.read()
                up = "hx_%s_%s%s%s" % (job, name, "" if not isinstance(val, list) else "_%d" % i, ext)
                try:
                    names.append(self.c.upload(up, data))
                except urllib.error.HTTPError as e:
                    raise StepError("engine_error", "upload of %s failed: HTTP %s %s" % (name, e.code, http_error_body(e)[:300]))
            if isinstance(val, list):
                for i, n in enumerate(names):
                    uploaded["input.%s.%d" % (name, i)] = n
                uploaded["input.%s" % name] = names[0] if names else None
            else:
                uploaded["input.%s" % name] = names[0]
        return uploaded

    def build(self):
        graph = self.load_graph()
        variables = {}
        variables.update({k: v for k, v in self.p.items() if k not in RESERVED})
        variables.update(self.p.get("bindings") or {})
        seed = self.req.get("seed")
        if variables.get("seed") is not None:
            seed = variables["seed"]
        if seed is None:
            seed = random.randint(0, 2 ** 31 - 1)
        variables["seed"] = seed
        self.seed = seed
        variables.update(self.upload_inputs())
        missing = set()
        graph = substitute(graph, variables, missing)
        if missing:
            raise StepError("bad_input", "missing template parameters: %s" % ", ".join(sorted(missing)),
                            {"missing": sorted(missing)})
        graph = {k: v for k, v in graph.items() if not k.startswith("_") and isinstance(v, dict) and "class_type" in v}
        if not graph:
            raise StepError("bad_input", "graph has no nodes (is it API format? ComfyUI: Workflow > Export (API))")
        return graph

    # --- run
    def submit(self, graph):
        try:
            _, raw = self.c.post_json("/prompt", {"prompt": graph, "client_id": self.client_id})
        except urllib.error.HTTPError as e:
            raise map_validation_error(http_error_body(e))
        except (urllib.error.URLError, OSError) as e:
            raise StepError("comfyui_down", "POST /prompt failed: %s" % e)
        r = json.loads(raw)
        self.prompt_id = r["prompt_id"]

    def wait(self, deadline):
        ws = None
        if self.p.get("ws", True):
            try:
                ws = WS(self.base, self.client_id)
            except (OSError, ValueError):
                ws = None
        t0 = time.time()
        base_mb = gpu_used_mb()
        peak = base_mb or 0
        last_hist, last_gpu, nodes_done = 0, 0, 0
        total_nodes = None
        poll = float(self.p.get("poll_s", 1.0))
        try:
            while True:
                now = time.time()
                if now > deadline:
                    raise StepError("engine_error", "adapter deadline reached before ComfyUI finished")
                if ws:
                    try:
                        m = ws.read(poll)
                    except OSError:
                        ws, m = None, None
                    if m:
                        try:
                            ev = json.loads(m)
                        except ValueError:
                            ev = {}
                        d = ev.get("data") or {}
                        if d.get("prompt_id") not in (None, self.prompt_id):
                            continue
                        if ev.get("type") == "progress" and d.get("max"):
                            hx.progress(min(0.98, d["value"] / float(d["max"])), "sampling %s/%s" % (d["value"], d["max"]))
                        elif ev.get("type") == "executing" and d.get("node"):
                            nodes_done += 1
                            hx.progress(min(0.95, 0.02 + 0.03 * nodes_done), "node %s" % d["node"])
                else:
                    time.sleep(poll)
                if now - last_gpu >= 1.0:
                    last_gpu = now
                    u = gpu_used_mb()
                    if u is not None:
                        peak = max(peak, u)
                if now - last_hist >= 1.5 or not ws:
                    last_hist = now
                    try:
                        h = self.c.get_json("/history/%s" % self.prompt_id, timeout=15)
                    except (urllib.error.URLError, OSError, ValueError) as e:
                        if time.time() - t0 > 30 and not self._alive():
                            raise StepError("comfyui_down", "ComfyUI stopped answering during the run: %s" % e)
                        continue
                    ent = h.get(self.prompt_id)
                    if ent and (ent.get("status") or {}).get("completed") is not None:
                        st = ent["status"]
                        if st.get("status_str") == "error" or not st.get("completed"):
                            raise map_execution_error(st)
                        self.metrics["device_peak_mb"] = peak
                        self.metrics["device_baseline_mb"] = base_mb
                        return ent
                    if not ent:
                        q = self._queue()
                        if q is not None and self.prompt_id not in q and time.time() - t0 > 10:
                            # neither queued, running nor in history: ComfyUI lost it (restart)
                            h2 = self.c.get_json("/history/%s" % self.prompt_id)
                            if self.prompt_id not in h2:
                                raise StepError("engine_error", "ComfyUI lost the job (restarted?)")
        finally:
            if ws:
                ws.close()

    def _queue(self):
        try:
            q = self.c.get_json("/queue", timeout=10)
        except (urllib.error.URLError, OSError, ValueError):
            return None
        ids = set()
        for it in q.get("queue_running", []) + q.get("queue_pending", []):
            if len(it) > 1:
                ids.add(it[1])
        return ids

    def _alive(self):
        try:
            self.c.get_json("/system_stats", timeout=5)
            return True
        except (urllib.error.URLError, OSError, ValueError):
            return False

    # --- outputs
    def collect(self, graph, entry):
        outs_cfg = (entry.get("outputs") or {})
        titled = {}
        for nid, n in graph.items():
            t = ((n.get("_meta") or {}).get("title") or "")
            if t.startswith("out:"):
                titled[nid] = t[4:].strip() or nid
        outputs, used = [], set()
        out_dir = self.req["dirs"]["out"]
        os.makedirs(out_dir, exist_ok=True)

        def uniq(name):
            base, i, cand = name, 0, name
            while cand in used:
                i += 1
                cand = "%s_%d" % (base, i)
            used.add(cand)
            return cand

        def emit_image(name, im):
            if not im.get("filename"):
                return
            q = urllib.parse.urlencode({"filename": im["filename"], "subfolder": im.get("subfolder", ""), "type": im.get("type", "output")})
            try:
                data = self.c.get_bytes("/view?" + q)
            except (urllib.error.URLError, OSError) as e:
                raise StepError("outputs_missing", "could not fetch output %s: %s" % (im["filename"], e))
            ext = os.path.splitext(im["filename"])[1].lower() or ".png"
            nm = uniq(name)
            path = os.path.join(out_dir, nm + ext)
            with open(path, "wb") as f:
                f.write(data)
            meta = {"comfy_node": nid, "comfy_file": im["filename"]}
            outputs.append({"name": nm, "path": path, "kind": MIME.get(ext, "file"), "meta": meta})

        def emit_text(name, texts):
            text = "\n".join(str(t) for t in texts)
            try:
                json.loads(text)
                ext, kind = ".json", "data/json"
            except ValueError:
                ext, kind = ".txt", "text/plain"
            nm = uniq(name)
            path = os.path.join(out_dir, nm + ext)
            with open(path, "w", encoding="utf-8") as f:
                f.write(text)
            outputs.append({"name": nm, "path": path, "kind": kind, "meta": {"comfy_node": nid}})

        order = sorted(outs_cfg.keys(), key=lambda k: (not k.isdigit(), int(k) if k.isdigit() else 0, k))
        for nid in order:
            o = outs_cfg[nid]
            node = graph.get(nid, {})
            if titled:
                if nid not in titled:
                    continue
                name = titled[nid]
            else:
                if node.get("class_type") not in ("SaveImage", "SaveAnimatedWEBP", "SaveAnimatedPNG", "HXSaveImage16"):
                    continue
                name = "image"
            for im in o.get("images", []):
                if titled or im.get("type") == "output":
                    emit_image(name, im)
            if o.get("text"):
                emit_text(name, o["text"])
        return outputs

    def model_files(self, graph):
        names = []
        mpaths = {os.path.basename(v): v for v in (self.req.get("models") or {}).values() if isinstance(v, str)}
        for n in graph.values():
            if "Loader" in n.get("class_type", "") or "Load" in n.get("class_type", ""):
                for k, v in (n.get("inputs") or {}).items():
                    if k in LOADER_KEYS and isinstance(v, str) and re.search(r"\.(safetensors|ckpt|pth|pt|bin|gguf)$", v):
                        names.append(mpaths.get(os.path.basename(v), v))
        return sorted(set(names))

    # --- ops
    def run_graph(self):
        t0 = time.time()
        stats = self.wait_up()
        graph = self.build()
        hx.progress(0.01, "submitting graph (%d nodes)" % len(graph))
        gpath = os.path.join(os.path.dirname(self.req["dirs"]["out"]), "graph.json")
        try:
            with open(gpath, "w", encoding="utf-8") as f:
                json.dump(graph, f, indent=1)
        except OSError:
            pass
        self.submit(graph)
        deadline = t0 + max(30, int(self.req.get("timeout_s", 600)) - 15)
        try:
            entry = self.wait(deadline)
        except StepError:
            self.interrupt()
            raise
        t1 = time.time()
        outputs = self.collect(graph, entry)
        if not outputs:
            raise StepError("outputs_missing", "the graph produced no collectable outputs (name SaveImage nodes 'out:<name>')",
                            {"history_outputs": list((entry.get("outputs") or {}).keys())})
        self.metrics["seconds"] = {"run": round(t1 - t0, 2), "total": round(time.time() - t0, 2)}
        self.metrics["seed"] = self.seed
        self.metrics["prompt_id"] = self.prompt_id
        if entry.get("prompt") and isinstance(entry["prompt"], list) and len(entry["prompt"]) > 3:
            pass
        sysinfo = stats.get("system", {})
        versions = {"comfyui": sysinfo.get("comfyui_version"), "torch": sysinfo.get("pytorch_version"),
                    "custom_nodes": self.pins()}
        hx.progress(1.0, "done")
        if self.p.get("free", True):
            self.free()
        hx.write_response(outputs=outputs, metrics=self.metrics, versions=versions,
                          model_files=self.model_files(graph), warnings=self.warnings)

    def pins(self):
        try:
            with open(os.path.join(HERE, "custom_nodes.json"), "r", encoding="utf-8") as f:
                doc = json.load(f)
            return {n["id"]: n.get("commit") for n in doc.get("nodes", [])}
        except (OSError, ValueError):
            return {}

    def free(self):
        try:
            self.c.post_json("/free", {"unload_models": True, "free_memory": True}, timeout=30)
        except (urllib.error.URLError, OSError):
            self.warnings.append("POST /free failed (ignored)")

    def interrupt(self):
        try:
            if self.prompt_id:
                q = self._queue()
                if q is not None and self.prompt_id in q:
                    self.c.post_json("/queue", {"delete": [self.prompt_id]}, timeout=10)
                self.c.post_json("/interrupt", {}, timeout=10)
        except (urllib.error.URLError, OSError):
            pass

    def run_health(self):
        self.p.setdefault("wait_up_s", 3)  # health runs at daemon startup: answer fast
        stats = self.wait_up()
        info_path = os.path.join(HERE, "custom_nodes.json")
        classes, missing = [], []
        try:
            with open(info_path, "r", encoding="utf-8") as f:
                for n in json.load(f).get("nodes", []):
                    classes += n.get("classes", [])
        except (OSError, ValueError):
            pass
        for cls in classes:
            try:
                self.c.get_json("/object_info/" + urllib.parse.quote(cls), timeout=20)
            except urllib.error.HTTPError:
                missing.append(cls)
            except (urllib.error.URLError, OSError):
                raise StepError("comfyui_down", "ComfyUI stopped answering during health")
        rep = {"ok": not missing, "comfyui": stats.get("system", {}), "devices": stats.get("devices", []),
               "checked_classes": len(classes), "missing_classes": missing}
        path = os.path.join(self.req["dirs"]["out"], "health.json")
        os.makedirs(self.req["dirs"]["out"], exist_ok=True)
        with open(path, "w", encoding="utf-8") as f:
            json.dump(rep, f, indent=1)
        if missing:
            raise StepError("engine_error", "ComfyUI is up but custom node classes are missing: %s" % ", ".join(missing[:10]), rep)
        hx.write_response(outputs=[{"name": "report", "path": path, "kind": "data/json"}],
                          versions={"comfyui": stats.get("system", {}).get("comfyui_version")})


def main():
    req = hx.read_request()
    op = req["op"]
    step = Step(req)

    def on_term(signum, frame):
        step.interrupt()
        sys.exit(1)
    for s in ("SIGTERM", "SIGBREAK"):
        if hasattr(signal, s):
            try:
                signal.signal(getattr(signal, s), on_term)
            except (ValueError, OSError):
                pass
    try:
        if op in ("graph", "template"):
            step.run_graph()
        elif op == "health":
            step.run_health()
        else:
            raise StepError("bad_input", "comfyui has no op %r (ops: graph, template, health)" % op)
    except StepError as e:
        if e.code != "comfyui_down" and step.p.get("free", True):
            step.free()  # a failed run may still hold models in VRAM
        hx.fail(e.code, e.msg, e.detail)
    except OSError as e:
        if getattr(e, "errno", None) == 28:
            hx.fail("disk_full", str(e))
        hx.fail("engine_error", "%s: %s" % (type(e).__name__, e))
    except SystemExit:
        raise
    except Exception as e:  # keep the daemon's view honest: a clean ok:false, not a crash
        import traceback
        hx.fail("engine_error", "%s: %s" % (type(e).__name__, e), traceback.format_exc()[-4000:])


if __name__ == "__main__":
    main()
