"""Paths and settings. Defaults follow docs/image-3d-harness.md; overrides come
from <root>/state/config.json (and, for tests, a dict passed to Config)."""
import os

from . import util

HERE = os.path.dirname(os.path.abspath(__file__))
HARNESS_DIR = os.path.dirname(HERE)                       # scripts/harness
REPO_DIR = os.path.dirname(os.path.dirname(HARNESS_DIR))  # the runner checkout

DEFAULTS = {
    "host": "127.0.0.1",
    "port": 8189,
    "gpu_slots": 1,
    "cpu_slots": 2,
    "cpu_threads": 8,
    "mem_cap_mb": {"gpu": 20480, "cpu": 8192},
    "mem_cap_max_mb": 32768,
    "max_queue": 32,
    "max_steps": 64,
    "step_timeout_max_s": 7200,
    "script_timeout_s": 600,
    "job_timeout_max_s": 21600,
    "max_upload_bytes": 2147483648,
    "chunk_bytes": 8388608,
    "max_open_uploads": 4,
    "upload_idle_s": 900,
    "disk_floor_gb": 60,
    "disk_cap_gb": 400,
    "retention_days": 30,
    "open_idle_s": 86400,
    "comfyui_url": "http://127.0.0.1:8188",
    "comfyui_timeout_s": 3.0,
    "devon_sample_s": 5.0,
    "devon_util_pct": 30,
    "devon_vram_over_baseline_mb": 1536,
    "devon_recheck_s": 30.0,
    "wait_for_gpu_max_s": 14400,
    "lease_ttl_max_s": 3600,
    "lease_waiter_s": 30.0,
    "selfupdate_check_s": 60.0,
    "sleep_jump_s": 60.0,
    "sleep_tick_s": 5.0,
    "retention_check_s": 3600.0,
    "external_comfy_recheck_s": 10.0,
    "disk_refresh_s": 300.0,
    "health_at_startup": True,
    "machine": None,
    "workflows_dirs": [],
    "engines_dir": None,
    "disabled_engines": ["fake"],   # the test engine stays out of production capabilities
    "models_json": None,
}


def default_root():
    env = os.environ.get("HARNESS_ROOT")
    if env:
        return env
    if util.IS_WINDOWS:
        return r"C:\harness"
    return os.path.join(os.path.expanduser("~"), "harness")


class Config:
    def __init__(self, root=None, overrides=None):
        self.root = os.path.abspath(root or default_root())
        self.state_dir = os.path.join(self.root, "state")
        os.makedirs(self.state_dir, exist_ok=True)
        data = dict(DEFAULTS)
        data["mem_cap_mb"] = dict(DEFAULTS["mem_cap_mb"])
        file_cfg = util.read_json(os.path.join(self.state_dir, "config.json"), {}) or {}
        for src in (file_cfg, overrides or {}):
            for k, v in src.items():
                if k == "mem_cap_mb" and isinstance(v, dict):
                    data["mem_cap_mb"].update(v)
                else:
                    data[k] = v
        self.data = data
        self.harness_dir = HARNESS_DIR
        self.repo_dir = REPO_DIR
        self.engines_src = data["engines_dir"] or os.path.join(HARNESS_DIR, "engines")
        self.models_json = data["models_json"] or os.path.join(HARNESS_DIR, "models.json")
        self.workflows_dirs = [os.path.join(HARNESS_DIR, "workflows")] + list(data["workflows_dirs"])
        self.jobs_dir = os.path.join(self.root, "jobs")
        self.assets_dir = os.path.join(self.root, "assets")
        self.engines_dir = os.path.join(self.root, "engines")
        self.models_dir = os.path.join(self.root, "models")
        self.tmp_dir = os.path.join(self.root, "tmp")
        self.logs_dir = os.path.join(self.state_dir, "logs")
        self.bench_dir = os.path.join(self.state_dir, "benchmarks")
        self.token_file = os.path.join(self.state_dir, "daemon.token")
        self.db_path = os.path.join(self.state_dir, "harness.sqlite")
        self.hashcache_path = os.path.join(self.state_dir, "hashcache.sqlite")
        for d in (self.jobs_dir, self.assets_dir, self.engines_dir, self.models_dir, self.tmp_dir,
                  self.logs_dir, self.bench_dir):
            os.makedirs(d, exist_ok=True)

    def __getitem__(self, k):
        return self.data[k]

    def get(self, k, default=None):
        return self.data.get(k, default)
