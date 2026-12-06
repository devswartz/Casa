"""Static facts for manifests and capabilities: git commit of the checkout, host hardware."""
import ctypes
import os
import platform
import subprocess

from . import VERSION, util


def git(repo, *args):
    try:
        r = subprocess.run(["git", "-C", repo, *args], capture_output=True, text=True, timeout=20,
                           creationflags=0x08000000 if util.IS_WINDOWS else 0)
        return r.stdout.strip() if r.returncode == 0 else None
    except (OSError, subprocess.SubprocessError):
        return None


def head_commit(repo):
    return git(repo, "rev-parse", "HEAD")


def harness_dirty(repo):
    out = git(repo, "status", "--porcelain", "--", "scripts/harness")
    return bool(out) if out is not None else None


def ram_gb():
    if util.IS_WINDOWS:  # pragma: no cover
        class MS(ctypes.Structure):
            _fields_ = [("dwLength", ctypes.c_ulong), ("dwMemoryLoad", ctypes.c_ulong),
                        ("ullTotalPhys", ctypes.c_ulonglong), ("ullAvailPhys", ctypes.c_ulonglong),
                        ("ullTotalPageFile", ctypes.c_ulonglong), ("ullAvailPageFile", ctypes.c_ulonglong),
                        ("ullTotalVirtual", ctypes.c_ulonglong), ("ullAvailVirtual", ctypes.c_ulonglong),
                        ("ullAvailExtendedVirtual", ctypes.c_ulonglong)]
        m = MS()
        m.dwLength = ctypes.sizeof(MS)
        ctypes.windll.kernel32.GlobalMemoryStatusEx(ctypes.byref(m))
        return round(m.ullTotalPhys / 2**30, 1)
    try:
        return round(os.sysconf("SC_PAGE_SIZE") * os.sysconf("SC_PHYS_PAGES") / 2**30, 1)
    except (ValueError, OSError):
        return None


def cpu_name():
    name = None
    if util.IS_WINDOWS:  # pragma: no cover
        try:
            import winreg
            k = winreg.OpenKey(winreg.HKEY_LOCAL_MACHINE, r"HARDWARE\DESCRIPTION\System\CentralProcessor\0")
            name = winreg.QueryValueEx(k, "ProcessorNameString")[0].strip()
        except OSError:
            pass
    else:
        try:
            with open("/proc/cpuinfo") as f:
                for line in f:
                    if line.startswith("model name"):
                        name = line.split(":", 1)[1].strip()
                        break
        except OSError:
            pass
    return "%s (%d threads)" % (name or platform.processor() or "unknown CPU", os.cpu_count() or 0)


def os_name():
    if util.IS_WINDOWS:  # pragma: no cover
        return "Windows %s %s" % (platform.release(), platform.version())
    return "%s %s" % (platform.system(), platform.release())


class HostInfo:
    def __init__(self, cfg, monitor):
        self.cfg = cfg
        self.monitor = monitor
        self.commit = head_commit(cfg.repo_dir)
        self.dirty = harness_dirty(cfg.repo_dir)
        self._host = None

    def harness(self):
        return {"commit": self.commit, "dirty": bool(self.dirty), "daemon_version": VERSION}

    def host(self):
        if self._host is None:
            g = self.monitor.static() or {}
            err = self.monitor.error
            self._host = {"machine": self.cfg["machine"] or platform.node(), "os": os_name(),
                          "gpu": g.get("name"), "driver": g.get("driver"), "cuda_runtime": g.get("cuda_driver"),
                          "vram_total_mb": g.get("vram_total_mb"), "ram_gb": ram_gb(), "cpu": cpu_name()}
            if not g:
                self._host["gpu_error"] = err or "no GPU information"
        return dict(self._host)

    def __call__(self):
        return self.harness(), self.host()
