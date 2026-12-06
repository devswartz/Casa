"""Workflow registry (§8): workflows/<id>/<version>.json, templated with
{{param}}, {{!bool}} and {{seed}} before the job is queued."""
import copy
import glob
import json
import os
import re

from . import util
from .util import ApiError

_FULL = re.compile(r"^\{\{(!?)([A-Za-z0-9_]+)\}\}$")
_PART = re.compile(r"\{\{(!?)([A-Za-z0-9_]+)\}\}")


def _semver_key(v):
    core = v.split("-")[0].split("+")[0]
    return tuple(int(x) for x in core.split("."))


class Workflows:
    def __init__(self, cfg):
        self.cfg = cfg
        self.reload()

    def reload(self):
        self.by_id = {}
        self.errors = {}
        for d in self.cfg.workflows_dirs:
            for p in glob.glob(os.path.join(d, "*", "*.json")):
                if os.path.basename(p) == "graph.json":
                    continue
                try:
                    with open(p, "rb") as f:
                        raw = f.read()
                    doc = json.loads(raw)
                    if doc.get("schema") != "harness.workflow/1":
                        continue
                    doc["_sha256"] = __import__("hashlib").sha256(raw).hexdigest()
                    doc["_path"] = p
                    self.by_id.setdefault(doc["id"], {})[doc["version"]] = doc
                except (OSError, ValueError, KeyError) as e:
                    self.errors[p] = str(e)

    def get(self, wid, version=None):
        vs = self.by_id.get(wid)
        if not vs:
            raise ApiError(400, "unknown_workflow", "no workflow %r (known: %s)" % (wid, ", ".join(sorted(self.by_id)) or "none"))
        if version:
            if version not in vs:
                raise ApiError(400, "unknown_workflow", "workflow %s has no version %s (have %s)" % (wid, version, ", ".join(sorted(vs))))
            return vs[version]
        return vs[max(vs, key=_semver_key)]

    def latest_all(self):
        return [vs[max(vs, key=_semver_key)] for vs in self.by_id.values()]

    @staticmethod
    def defaults(wf):
        props = (wf.get("params_schema") or {}).get("properties") or {}
        return {k: v["default"] for k, v in props.items() if isinstance(v, dict) and "default" in v}

    def resolve(self, wf, params, seed):
        """-> (resolved params, resolved step list)."""
        p = self.defaults(wf)
        p.update(params or {})
        p.setdefault("seed", seed)

        def sub(v):
            if isinstance(v, str):
                m = _FULL.match(v)
                if m:
                    neg, name = m.groups()
                    if name not in p:
                        raise ApiError(400, "invalid", "workflow %s needs param %r" % (wf["id"], name))
                    return (not p[name]) if neg else p[name]

                def part(mm):
                    neg, name = mm.groups()
                    if name not in p:
                        raise ApiError(400, "invalid", "workflow %s needs param %r" % (wf["id"], name))
                    return str((not p[name]) if neg else p[name])
                return _PART.sub(part, v)
            if isinstance(v, dict):
                return {k: sub(x) for k, x in v.items()}
            if isinstance(v, list):
                return [sub(x) for x in v]
            return v

        steps = [sub(copy.deepcopy(s)) for s in wf["steps"]]
        return p, steps

    def availability(self, wf, registry):
        missing = []
        for s in wf["steps"]:
            e = registry.get(s["engine"])
            if e is None:
                missing.append("engine %s (unknown)" % s["engine"])
                continue
            ok, why = e.usable()
            if not ok:
                missing.append("engine %s: %s" % (s["engine"], why))
            elif s["op"] != "script" and e.op(s["op"]) is None:
                missing.append("op %s/%s" % (s["engine"], s["op"]))
        return sorted(set(missing))
