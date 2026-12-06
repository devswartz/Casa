"""A fake ComfyUI HTTP server for adapter tests (no GPU, no websocket: /ws answers 404 so the adapter polls)."""
import email
import email.policy
import json
import threading
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

PNG = bytes.fromhex("89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360000002000001e221bc330000000049454e44ae426082")


class State:
    def __init__(self):
        self.prompts = {}       # id -> graph
        self.uploads = {}       # name -> bytes
        self.free_calls = []
        self.interrupts = 0
        self.mode = "ok"        # ok | validation | model_missing | oom | exec_error | lost | text
        self.polls_before_done = 1
        self.hist_polls = {}
        self.known_classes = set()
        self.queue_deleted = []


def make_server(state):
    class H(BaseHTTPRequestHandler):
        def log_message(self, *a):
            pass

        def _send(self, code, obj=None, raw=None, ctype="application/json"):
            body = raw if raw is not None else json.dumps(obj).encode()
            self.send_response(code)
            self.send_header("Content-Type", ctype)
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def do_GET(self):
            p = self.path
            if p.startswith("/ws"):
                return self._send(404, {"error": "no ws"})
            if p == "/system_stats":
                return self._send(200, {"system": {"comfyui_version": "0.47.0-fake", "pytorch_version": "2.14.1"}, "devices": []})
            if p == "/queue":
                return self._send(200, {"queue_running": [], "queue_pending": []})
            if p.startswith("/object_info/"):
                cls = p.split("/object_info/")[1]
                return self._send(200, {cls: {}}) if cls in state.known_classes else self._send(404, {})
            if p.startswith("/history/"):
                pid = p.split("/history/")[1]
                if pid not in state.prompts or state.mode == "lost":
                    return self._send(200, {})
                n = state.hist_polls[pid] = state.hist_polls.get(pid, 0) + 1
                if n <= state.polls_before_done:
                    return self._send(200, {})
                graph = state.prompts[pid]
                if state.mode in ("oom", "exec_error"):
                    exc = ("OutOfMemoryError", "CUDA out of memory. Tried to allocate 2.00 GiB") if state.mode == "oom" else ("ValueError", "bad thing")
                    st = {"status_str": "error", "completed": False, "messages": [
                        ["execution_error", {"node_id": "3", "node_type": "KSampler", "exception_type": exc[0],
                                             "exception_message": exc[1], "traceback": ["t1", "t2"]}]]}
                    return self._send(200, {pid: {"status": st, "outputs": {}}})
                outs = {}
                for nid, node in graph.items():
                    if node["class_type"] == "SaveImage":
                        outs[nid] = {"images": [{"filename": "f%s_00001_.png" % nid, "subfolder": "hx", "type": "output"}]}
                    elif node["class_type"] == "HXSaveText":
                        outs[nid] = {"text": [json.dumps({"boxes": [[1, 2, 3, 4]]}) if state.mode == "text" else "plain note"]}
                    elif node["class_type"] == "PreviewImage":
                        outs[nid] = {"images": [{"filename": "p.png", "subfolder": "", "type": "temp"}]}
                return self._send(200, {pid: {"status": {"status_str": "success", "completed": True, "messages": []}, "outputs": outs}})
            if p.startswith("/view"):
                return self._send(200, raw=PNG, ctype="image/png")
            return self._send(404, {})

        def do_POST(self):
            n = int(self.headers.get("Content-Length", "0"))
            data = self.rfile.read(n)
            if self.path == "/prompt":
                doc = json.loads(data)
                g = doc["prompt"]
                if state.mode == "validation":
                    return self._send(400, {"error": {"type": "prompt_outputs_failed_validation", "message": "Prompt outputs failed validation"},
                                            "node_errors": {"4": {"class_type": "KSampler", "errors": [
                                                {"type": "required_input_missing", "message": "Required input is missing", "details": "positive"}]}}})
                if state.mode == "model_missing":
                    return self._send(400, {"error": {"type": "prompt_outputs_failed_validation", "message": "Prompt outputs failed validation"},
                                            "node_errors": {"1": {"class_type": "CheckpointLoaderSimple", "errors": [
                                                {"type": "value_not_in_list", "message": "Value not in list", "details": "ckpt_name: 'nope.safetensors' not in ['a.safetensors']"}]}}})
                pid = uuid.uuid4().hex
                state.prompts[pid] = g
                return self._send(200, {"prompt_id": pid, "number": 1, "node_errors": {}})
            if self.path == "/upload/image":
                msg = email.message_from_bytes(b"Content-Type: " + self.headers["Content-Type"].encode() + b"\r\n\r\n" + data,
                                               policy=email.policy.HTTP)
                fields = {}
                for part in msg.iter_parts():
                    fields[part.get_param("name", header="content-disposition")] = (part.get_filename(), part.get_payload(decode=True))
                fn, payload = fields["image"]
                sub = (fields.get("subfolder") or (None, b""))[1].decode()
                item = type("I", (), {"filename": fn})
                state.uploads[fn] = payload
                return self._send(200, {"name": item.filename, "subfolder": sub, "type": "input"})
            if self.path == "/free":
                state.free_calls.append(json.loads(data))
                return self._send(200, {})
            if self.path == "/interrupt":
                state.interrupts += 1
                return self._send(200, {})
            if self.path == "/queue":
                state.queue_deleted.append(json.loads(data))
                return self._send(200, {})
            return self._send(404, {})

    srv = ThreadingHTTPServer(("127.0.0.1", 0), H)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    return srv
