"""Sleep detection (§3.4): the gap between a clock that counts suspend and one
that does not. Immune to wall-clock (NTP) changes, unlike wall vs monotonic.

Linux: CLOCK_BOOTTIME vs CLOCK_MONOTONIC. Windows: GetTickCount64 (counts
sleep) vs QueryUnbiasedInterruptTime (does not). Fallback: time.time vs
time.monotonic.
"""
import ctypes
import logging
import threading
import time

from . import util

log = logging.getLogger("harnessd.power")


def _clocks():
    if util.IS_WINDOWS:  # pragma: no cover
        k32 = ctypes.WinDLL("kernel32")
        k32.GetTickCount64.restype = ctypes.c_ulonglong

        def incl():
            return k32.GetTickCount64() / 1000.0

        def excl():
            v = ctypes.c_ulonglong()
            k32.QueryUnbiasedInterruptTime(ctypes.byref(v))
            return v.value / 1e7
        return incl, excl
    if hasattr(time, "CLOCK_BOOTTIME"):
        return (lambda: time.clock_gettime(time.CLOCK_BOOTTIME)), time.monotonic
    return time.time, time.monotonic


class SleepDetector:
    def __init__(self, on_sleep, jump_s=60.0, tick_s=5.0, clocks=None):
        self.on_sleep = on_sleep
        self.jump_s = jump_s
        self.tick_s = tick_s
        self.incl, self.excl = clocks or _clocks()
        self._stop = threading.Event()
        self._t = None

    def start(self):
        self._t = threading.Thread(target=self._run, daemon=True, name="sleep-detector")
        self._t.start()

    def stop(self):
        self._stop.set()

    def check(self, state):
        """One comparison; state is (incl, excl) from the last call. Returns the new state."""
        i, e = self.incl(), self.excl()
        if state is not None:
            gap = (i - state[0]) - (e - state[1])
            if gap > self.jump_s:
                now = time.time()
                log.warning("PC slept ~%ds", gap)
                try:
                    self.on_sleep(now - gap, now)
                except Exception:  # noqa: BLE001
                    log.exception("on_sleep failed")
        return (i, e)

    def _run(self):
        st = None
        while not self._stop.is_set():
            st = self.check(st)
            self._stop.wait(self.tick_s)
