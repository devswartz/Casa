"""§11: when idle, notice that the checkout's HEAD moved and exit 42 so the
supervisor syncs the venv and restarts on the new code. Busy daemons defer."""
import logging
import threading

log = logging.getLogger("harnessd.selfupdate")


class SelfUpdater:
    def __init__(self, started_commit, head_fn, is_busy, on_update, interval_s=60.0):
        self.started = started_commit
        self.head_fn = head_fn
        self.is_busy = is_busy
        self.on_update = on_update
        self.interval = interval_s
        self.pending = None
        self._stop = threading.Event()

    def check(self):
        head = self.head_fn()
        if not head or not self.started or head == self.started:
            self.pending = None
            return False
        self.pending = head
        if self.is_busy():
            log.info("checkout moved %s -> %s; deferring update while busy", self.started[:8], head[:8])
            return False
        log.warning("checkout moved %s -> %s; exiting 42 for the supervisor", self.started[:8], head[:8])
        self.on_update()
        return True

    def start(self):
        def run():
            while not self._stop.wait(self.interval):
                try:
                    if self.check():
                        return
                except Exception:  # noqa: BLE001
                    log.exception("self-update check failed")
        threading.Thread(target=run, daemon=True, name="selfupdate").start()

    def stop(self):
        self._stop.set()
