"""Optional native backends, gated by the install-time probe (docs/image-3d-harness.md §2.4, §13).

PyMeshLab's plugins are unsigned DLLs. On a PC where Windows App Control / Smart App Control blocks some of
them, every `import pymeshlab` retries every plugin (its __init__ loads them all) and every blocked load can
pop a notification at Devon. So:

- install.py (and health with ``probe_backends: true``) runs ``_pml_probe.py`` ONCE in a child process and
  records ``backends.pymeshlab`` in installed.json: status ok|partial|blocked, which plugins loaded or were
  blocked, which filters the engine uses are missing, and the plugins safe to load.
- At run time ops never call the stock ``import pymeshlab``. ``pymeshlab()`` builds the package by hand
  (core extension + only the recorded safe plugins), so a blocked DLL is never touched again.
- An op asks ``pml_for(filters)``: the module when every filter it needs works, else ``None`` plus the reason,
  and uses its fallback, recording ``metrics.backend`` and a warning (``fallback_warning``).

Where the record comes from: ``HX_GEOMETRY_INSTALLED`` (tests), else ``$HARNESS_ROOT/engines/geometry/
installed.json`` (the daemon sets HARNESS_ROOT), else ``<venv>/../installed.json``. No installed.json at all =
a dev checkout's own venv: PyMeshLab is used directly (plugins named in engine.json). An installed.json
without a ``backends`` record = installed by an older install.py: treated as not usable until probed, because
probing at run time is exactly what must not happen.
"""
import importlib
import importlib.abc
import importlib.util
import json
import os
import sys
import types

ENGINE_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
WIN = os.name == "nt"
NOT_PROBED = ("PyMeshLab was not probed on this PC yet (re-run `harnessctl install engine geometry`, or run "
              "geometry health with params {\"probe_backends\": true}); not loaded, to avoid Windows App Control "
              "prompts")

_cache = {}


def engine_doc():
    if "engine" not in _cache:
        with open(os.path.join(ENGINE_DIR, "engine.json"), encoding="utf-8") as f:
            _cache["engine"] = json.load(f)
    return _cache["engine"]


def decl(name="pymeshlab"):
    return (engine_doc().get("backends") or {}).get(name) or {}


def needed_filters():
    out = set()
    for od in decl().get("ops", {}).values():
        out.update(od.get("filters") or [])
    return sorted(out)


def installed_path():
    p = os.environ.get("HX_GEOMETRY_INSTALLED")
    if p:
        return p
    root = os.environ.get("HARNESS_ROOT")
    if root:
        c = os.path.join(root, "engines", "geometry", "installed.json")
        if os.path.isfile(c):
            return c
    return os.path.join(os.path.dirname(sys.prefix), "installed.json")


def installed_info():
    p = installed_path()
    if not os.path.isfile(p):
        return None
    try:
        with open(p, encoding="utf-8") as f:
            return json.load(f)
    except (OSError, ValueError):
        return None


def record(name="pymeshlab"):
    """The probe record for a backend, or a synthetic one: {"status": "dev"} (no install record: a dev venv)
    or {"status": "unprobed", "reason": ...}."""
    key = "rec:" + name
    if key not in _cache:
        info = installed_info()
        if info is None:
            rec = {"status": "dev", "reason": None}
        else:
            rec = (info.get("backends") or {}).get(name)
            if rec is None:
                rec = {"status": "unprobed", "reason": NOT_PROBED if name == "pymeshlab" else
                       "%s was not probed on this PC yet" % name}
        _cache[key] = rec
    return _cache[key]


def pml_check(filters):
    """(ok, reason): may an op use PyMeshLab for these filters?"""
    rec = record()
    st = rec.get("status")
    if st in ("ok", "dev"):
        return True, None
    if st == "partial":
        miss = sorted(set(filters) & set(rec.get("missing_filters") or []))
        if not miss:
            return True, None
        return False, "%s; missing here: %s" % (rec.get("reason") or "PyMeshLab partially available", ", ".join(miss))
    return False, rec.get("reason") or "PyMeshLab unavailable (%s)" % st


def _plugin_file(pdir, name):
    for fn in (name + ".dll", "lib%s.so" % name, name + ".so", "lib%s.dylib" % name):
        p = os.path.join(pdir, fn)
        if os.path.isfile(p):
            return p
    return None


def _bind(name):
    def filter_function(self, **kwargs):
        res = self.apply_filter(name, **kwargs)
        if res:
            return res
    filter_function.__name__ = name
    return filter_function


def load_selective(plugins):
    """Build the `pymeshlab` package without running its __init__ (which loads every plugin DLL): the core
    extension plus only `plugins`. Registers it as sys.modules['pymeshlab']. Returns (module, errors)."""
    spec = importlib.util.find_spec("pymeshlab")
    if spec is None or not spec.submodule_search_locations:
        raise ImportError("pymeshlab is not installed in this venv")
    pdir = list(spec.submodule_search_locations)[0]
    if WIN:  # what pymeshlab/__init__.py does on win32: its Qt and MeshLab DLLs live in the package dir
        os.environ["QT_PLUGIN_PATH"] = pdir
        os.environ["PATH"] = pdir + os.pathsep + os.environ.get("PATH", "")
        try:
            os.add_dll_directory(pdir)
        except (AttributeError, OSError):
            pass
    pkg = types.ModuleType("pymeshlab")
    pkg.__path__ = [pdir]
    pkg.__file__ = os.path.join(pdir, "__init__.py")
    pkg.__hx_selective__ = True
    sys.modules["pymeshlab"] = pkg
    try:
        cspec = importlib.util.find_spec("pymeshlab.pmeshlab")
        core = importlib.util.module_from_spec(cspec)
        sys.modules["pymeshlab.pmeshlab"] = core
        cspec.loader.exec_module(core)
    except BaseException:
        sys.modules.pop("pymeshlab", None)
        sys.modules.pop("pymeshlab.pmeshlab", None)
        raise
    for k in dir(core):
        if not k.startswith("_"):
            setattr(pkg, k, getattr(core, k))
    pkg.pmeshlab = core
    errors = {}
    plug_dir = os.path.join(pdir, "lib", "plugins")
    for name in plugins:
        f = _plugin_file(plug_dir, name)
        if not f:
            errors[name] = "plugin file not found in %s" % plug_dir
            continue
        try:
            core.load_plugin(f)
        except Exception as e:
            errors[name] = str(e)
    for fname in core.filter_list():
        setattr(core.MeshSet, fname, _bind(fname))
    pkg.__hx_plugins__ = [p for p in plugins if p not in errors]
    return pkg, errors


def pymeshlab():
    """The selectively loaded module (cached). Raises ImportError when it must not or cannot be loaded."""
    if "pml" in _cache:
        if isinstance(_cache["pml"], Exception):
            raise _cache["pml"]
        return _cache["pml"]
    rec = record()
    try:
        if rec.get("status") == "dev":
            plugins = decl().get("plugins") or []
        elif rec.get("status") in ("ok", "partial"):
            plugins = rec.get("runtime_plugins") or []
        else:
            raise ImportError(rec.get("reason") or "PyMeshLab unavailable")
        mod, errors = load_selective(plugins)
        if errors and rec.get("status") == "dev":
            raise ImportError("pymeshlab plugins failed to load: %s" % errors)
        _cache["pml"] = mod
        return mod
    except Exception as e:
        _cache["pml"] = e if isinstance(e, ImportError) else ImportError("%s: %s" % (type(e).__name__, e))
        raise _cache["pml"]


def pml_for(filters):
    """(module, None) when PyMeshLab may run all `filters`, else (None, reason). Never touches a DLL the
    probe did not prove loadable."""
    ok, reason = pml_check(filters)
    if not ok:
        return None, reason
    try:
        return pymeshlab(), None
    except ImportError as e:
        return None, str(e)


def module_status(name):
    """(ok, reason) for an optional pure-wheel backend recorded by the probe (fast_simplification,
    meshoptimizer). Without a record: try the import (dev venv, or an older install)."""
    rec = (installed_info() or {}).get("backends", {}).get(name)
    if rec is not None and rec.get("status") != "ok":
        return False, rec.get("reason") or "%s unavailable" % name
    try:
        importlib.import_module(name)
        return True, None
    except Exception as e:
        return False, "%s does not import: %s" % (name, e)


def fallback_warning(ctx, op, used, reason, unavailable="pymeshlab"):
    w = "%s: %s unavailable (%s); used %s instead" % (op, unavailable, reason, used)
    if w not in ctx.warnings:
        ctx.warnings.append(w)


class _Refuse(importlib.abc.MetaPathFinder):
    def __init__(self, reason):
        self.reason = reason

    def find_spec(self, name, path=None, target=None):
        if name == "pymeshlab" or name.startswith("pymeshlab."):
            raise ImportError("pymeshlab is unavailable on this PC: %s" % self.reason)
        return None


def guard_script_imports():
    """For script steps: make `import pymeshlab` safe. ok/dev: untouched. partial: preload the selective
    package with every plugin that loaded at the probe. blocked/unprobed: ImportError with the reason.
    Returns a note for metrics, or None."""
    rec = record()
    st = rec.get("status")
    if st in ("ok", "dev"):
        return None
    if st == "partial":
        try:
            load_selective(rec.get("loaded_plugins") or [])
            _cache["pml"] = sys.modules["pymeshlab"]
            return "pymeshlab preloaded with the %d plugins that loaded at the probe (blocked: %s)" % (
                len(rec.get("loaded_plugins") or []), ", ".join(b["plugin"] for b in rec.get("blocked_plugins") or []))
        except Exception as e:
            reason = "selective load failed: %s" % e
    else:
        reason = rec.get("reason") or st
    sys.meta_path.insert(0, _Refuse(reason))
    return "import pymeshlab refused: %s" % reason
