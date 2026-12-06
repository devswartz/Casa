"""Run one engine step as a subprocess tree that can be killed as a whole (§2.3, §3.4).

Windows: the process starts suspended, is put into its own Job Object
(KILL_ON_JOB_CLOSE, BELOW_NORMAL priority class, job memory cap) and then
resumed, so every grandchild is in the job from its first instruction. The
daemon holds the only handle: if harnessd dies, Windows closes it and kills
the tree. Linux (tests/dev): a new session/process group, nice 10, killpg.
"""
import ctypes
import json
import os
import signal
import subprocess
import threading
import time

from . import util

if util.IS_WINDOWS:  # pragma: no cover - exercised on homepc
    from ctypes import wintypes
else:
    from ctypes import wintypes  # noqa: F401  (structure layout is checked by tests on Linux too)

CREATE_SUSPENDED = 0x00000004
CREATE_NO_WINDOW = 0x08000000
BELOW_NORMAL_PRIORITY_CLASS = 0x00004000
CREATE_NEW_PROCESS_GROUP = 0x00000200
JOB_OBJECT_LIMIT_PRIORITY_CLASS = 0x00000020
JOB_OBJECT_LIMIT_JOB_MEMORY = 0x00000200
JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x00002000
JobObjectExtendedLimitInformation = 9


class IO_COUNTERS(ctypes.Structure):
    _fields_ = [(n, ctypes.c_ulonglong) for n in ("ReadOperationCount", "WriteOperationCount", "OtherOperationCount",
                                                   "ReadTransferCount", "WriteTransferCount", "OtherTransferCount")]


class JOBOBJECT_BASIC_LIMIT_INFORMATION(ctypes.Structure):
    _fields_ = [("PerProcessUserTimeLimit", ctypes.c_longlong), ("PerJobUserTimeLimit", ctypes.c_longlong),
                ("LimitFlags", ctypes.c_uint32), ("MinimumWorkingSetSize", ctypes.c_size_t),
                ("MaximumWorkingSetSize", ctypes.c_size_t), ("ActiveProcessLimit", ctypes.c_uint32),
                ("Affinity", ctypes.c_size_t), ("PriorityClass", ctypes.c_uint32), ("SchedulingClass", ctypes.c_uint32)]


class JOBOBJECT_EXTENDED_LIMIT_INFORMATION(ctypes.Structure):
    _fields_ = [("BasicLimitInformation", JOBOBJECT_BASIC_LIMIT_INFORMATION), ("IoInfo", IO_COUNTERS),
                ("ProcessMemoryLimit", ctypes.c_size_t), ("JobMemoryLimit", ctypes.c_size_t),
                ("PeakProcessMemoryUsed", ctypes.c_size_t), ("PeakJobMemoryUsed", ctypes.c_size_t)]


class WinJob:  # pragma: no cover - Windows only
    def __init__(self, mem_cap_mb):
        k32 = ctypes.WinDLL("kernel32", use_last_error=True)
        k32.CreateJobObjectW.restype = wintypes.HANDLE
        k32.CreateJobObjectW.argtypes = [wintypes.LPVOID, wintypes.LPCWSTR]
        k32.SetInformationJobObject.argtypes = [wintypes.HANDLE, ctypes.c_int, wintypes.LPVOID, wintypes.DWORD]
        k32.QueryInformationJobObject.argtypes = [wintypes.HANDLE, ctypes.c_int, wintypes.LPVOID, wintypes.DWORD,
                                                  wintypes.LPVOID]
        k32.AssignProcessToJobObject.argtypes = [wintypes.HANDLE, wintypes.HANDLE]
        k32.TerminateJobObject.argtypes = [wintypes.HANDLE, wintypes.UINT]
        k32.CloseHandle.argtypes = [wintypes.HANDLE]
        self.k32 = k32
        self.h = k32.CreateJobObjectW(None, None)
        if not self.h:
            raise ctypes.WinError(ctypes.get_last_error())
        info = JOBOBJECT_EXTENDED_LIMIT_INFORMATION()
        flags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE | JOB_OBJECT_LIMIT_PRIORITY_CLASS
        info.BasicLimitInformation.PriorityClass = BELOW_NORMAL_PRIORITY_CLASS
        if mem_cap_mb:
            flags |= JOB_OBJECT_LIMIT_JOB_MEMORY
            info.JobMemoryLimit = int(mem_cap_mb) * 1024 * 1024
        info.BasicLimitInformation.LimitFlags = flags
        if not k32.SetInformationJobObject(self.h, JobObjectExtendedLimitInformation, ctypes.byref(info),
                                           ctypes.sizeof(info)):
            err = ctypes.WinError(ctypes.get_last_error())
            self.close()
            raise err

    def assign(self, proc_handle):
        if not self.k32.AssignProcessToJobObject(self.h, wintypes.HANDLE(int(proc_handle))):
            raise ctypes.WinError(ctypes.get_last_error())

    def terminate(self, code=1):
        if self.h:
            self.k32.TerminateJobObject(self.h, code)

    def peak_mb(self):
        info = JOBOBJECT_EXTENDED_LIMIT_INFORMATION()
        if self.h and self.k32.QueryInformationJobObject(self.h, JobObjectExtendedLimitInformation,
                                                         ctypes.byref(info), ctypes.sizeof(info), None):
            return int(info.PeakJobMemoryUsed // (1 << 20))
        return None

    def close(self):
        if self.h:
            self.k32.CloseHandle(self.h)
            self.h = None


def _resume(proc_handle):  # pragma: no cover - Windows only
    ntdll = ctypes.WinDLL("ntdll")
    ntdll.NtResumeProcess.argtypes = [wintypes.HANDLE]
    rc = ntdll.NtResumeProcess(wintypes.HANDLE(int(proc_handle)))
    if rc != 0:
        raise OSError("NtResumeProcess failed: 0x%08x" % (rc & 0xFFFFFFFF))


class StepProcess:
    """One running step. ``stop(reason)`` kills the whole tree; ``wait()`` returns a result dict."""

    def __init__(self, argv, cwd, env, stdout_path, stderr_path, mem_cap_mb=None, on_progress=None):
        self.reason = None          # None | timeout | cancelled | interrupted
        self.reason_msg = None
        self.on_progress = on_progress
        self.job = None
        self.warnings = []
        self._out = open(stdout_path, "ab")
        self._err = open(stderr_path, "ab")
        try:
            if util.IS_WINDOWS:  # pragma: no cover
                flags = CREATE_SUSPENDED | CREATE_NO_WINDOW | BELOW_NORMAL_PRIORITY_CLASS | CREATE_NEW_PROCESS_GROUP
                self.p = subprocess.Popen(argv, cwd=cwd, env=env, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                                          stderr=self._err, creationflags=flags)
                try:
                    self.job = WinJob(mem_cap_mb)
                    self.job.assign(self.p._handle)
                except OSError as e:
                    self.warnings.append("Job Object unavailable (%s): the step runs without kill-on-close/memory cap" % e)
                    if self.job:
                        self.job.close()
                        self.job = None
                _resume(self.p._handle)
            else:
                self.p = subprocess.Popen(argv, cwd=cwd, env=env, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                                          stderr=self._err, start_new_session=True)
                try:
                    os.setpriority(os.PRIO_PGRP, self.p.pid, 10)
                except OSError:
                    pass
        except BaseException:
            self._out.close()
            self._err.close()
            raise
        self.pid = self.p.pid
        self._reader = threading.Thread(target=self._read_stdout, daemon=True, name="stdout-%d" % self.pid)
        self._reader.start()

    def _read_stdout(self):
        for raw in iter(self.p.stdout.readline, b""):
            if raw.startswith(b"@@hx "):
                try:
                    msg = json.loads(raw[5:].decode("utf-8", "replace"))
                    if self.on_progress and isinstance(msg, dict):
                        self.on_progress(msg)
                    continue
                except ValueError:
                    pass
            self._out.write(raw)
            self._out.flush()
        self.p.stdout.close()

    def kill_tree(self):
        if util.IS_WINDOWS:  # pragma: no cover
            if self.job:
                self.job.terminate(1)
            else:
                subprocess.run(["taskkill", "/T", "/F", "/PID", str(self.pid)], capture_output=True,
                               creationflags=CREATE_NO_WINDOW)
        else:
            try:
                os.killpg(self.pid, signal.SIGKILL)
            except (ProcessLookupError, PermissionError):
                pass

    def stop(self, reason, msg=None):
        if self.reason is None:
            self.reason, self.reason_msg = reason, msg
        self.kill_tree()

    def wait(self, deadline=None, cancel=None):
        """Wait for exit; kill the tree on deadline (monotonic) or cancel. Returns a result dict."""
        while True:
            try:
                code = self.p.wait(timeout=0.2)
                break
            except subprocess.TimeoutExpired:
                pass
            if cancel is not None and cancel.is_set():
                self.stop("cancelled")
            elif deadline is not None and time.monotonic() > deadline:
                self.stop("timeout")
        # A tree outlives its main process only by accident: kill stragglers too
        # (the Job Object does the same on close).
        self.kill_tree()
        self._reader.join(10)
        peak = self.job.peak_mb() if self.job else None
        if self.job:
            self.job.close()
        self._out.close()
        self._err.close()
        return {"exit_code": code, "reason": self.reason, "reason_msg": self.reason_msg,
                "ram_peak_mb": peak, "warnings": self.warnings}
