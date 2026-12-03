# CT105 memory: what froze it on 2026-12-03, and proposed guardrails

Status: **PROPOSAL.** Nothing here is installed or applied. Every limit below
needs Devon's go-ahead first (see "What Devon must approve").
Investigation: casa worker 5ec668d2, read-only, 2026-12-03 17:42–17:50 CST.

## What happened: two freezes, not reboots and not OOM kills

| When (CST) | What the evidence shows | Confidence |
|---|---|---|
| 17:02:26 → 17:17:05 (14.6 min) | CT105 journal completely silent. `systemd-journald.service: Watchdog timeout (limit 3min)!` → journald SIGABRT and restart. hermes-gateway: "event loop missed 3 consecutive liveness probes … exiting with code 75" (restarted 17:17:11). casa-runner: `link down (close 1006)`. | High |
| 17:36:14 → 17:39:55 (3.7 min) | Journal silent again. Then sshd `drop connection … Maxstartups` (backlog of queued SSH from HA .180), runner `link down`, hermes WhatsApp poll error. | High that it was a stall. Medium that it is the second "crash" Devon saw. |

- **CT105 did not restart**: up since 2026-11-29 23:01, `journalctl --list-boots` shows no new boot,
  host `last -x` shows no reboot since 11-29 23:00.
- **No OOM kill anywhere.** Host cgroup `/sys/fs/cgroup/lxc/105/memory.events`: `max 0, oom 0, oom_kill 0`,
  but **`high 15,429,588`**. `memory.swap.events: max 906806, fail 906806`. `memory.peak` 25.70 GB against
  `memory.max` 25.77 GB (24 GiB). Host dmesg/kernel journal since boot: 0 matches for
  oom/out of memory/killed process/hung task/Xid. Positive control in the same journal: 408 matches for "entered forwarding state".
- The mechanism: Proxmox sets `memory.high` = max − 128 MiB. At that line the kernel does not kill
  anything. It **throttles every task in the container** into direct reclaim, and with the 2 GB CT swap
  full (2047/2048) nothing can be reclaimed. The whole box stalls until something lets go. To Devon
  this looks like a crash: Remote Control, the casa Claude page and hermes all go dark.
- The long-lived sessions survived: `main` claude PID 137 (since 11-29), tmux sessions,
  `claude-agent.service` (NRestarts 0), ollama (since 11-29), frigate-gemma-gate (since 11-29).
  What died was hermes-gateway (self-exit 75) and journald (watchdog). casa-runner did not restart
  today after 07:25. Its 11 `exit-code` stops since 12-01 come before today's stalls and look like runner updates, not memory.

## Who: the culprit

Both stalls line up with **nohup'd, unlimited perception training launched by TV box worker
2b44bdad** (cwd `…/worktrees/tv-box/2b44bdad/launcher/tuning/perception_study`, venv
`/home/agent/perception-venv`). Ancestry: PPID 1 (nohup `&`). Cgroup:
`system.slice/casa-runner.service`. Launch times come from the worker's transcript (UTC → CST):

- 16:32 `train.py train --tag ft2 --lr 1e-4 --generic 0.5 --workers 3`, plus two `generic.py eval` jobs.
- 16:47 `videos.py`.
- 16:57–17:01 `--tag dbg`, `dbg2`, `dbg3` (`--workers 2`, CPU), launched **while ft2 was still running**.
  **17:02:26 freeze #1.**
- 17:17 dbg3 again (`--workers 1`), `domain.py --jobs 2`, `videos.py`. 17:19:52 ft2 relaunched
  (`--lr 1.5e-5 --workers 3`, PID 1546975).
- 17:32:50 `domain.py run --set dev8 --jobs 2` on top of ft2. **17:36:14 freeze #2.**
- 17:45:36 perception worker 05d97e83 sent SIGTERM to PID 1546975. It is gone; log ends in
  `ConnectionResetError` (dataloader workers lost their parent).

Size of one ft2 job (measured 17:42): main process RSS 3.83 GB / PSS 1.30 GB. Three persistent
dataloader workers at RSS 3.35 GB / PSS 0.88 GB each. **Every epoch's validation spawns 3 more
non-persistent workers** (RSS 3.73–3.76 GB each). Cause: `train.py` loads the whole dataset into RAM
(`dict(np.load(f))`, 11,746 frames + 11,234 COCO persons for `--generic`) and each forked worker
dirties its copy. Peak ≈ 1.3 + 6 × 0.9 ≈ **6.7 GB PSS for one job**. casa-runner.service's cgroup
(where nohup'd jobs land) peaked at **16.4 GB** today (`MemoryPeak`). GPU was not the problem:
`PSTUDY_VRAM_GB=1.4` capped it at 1.46 GB.

The morning's jobs ran as `systemd-run --user` units (`pstudy-*`). Their journal records peaks of
0.5–4.1 GB, one at a time, and the box did not stall. The afternoon switched to bare `nohup` and to
several jobs at once.

### The second, structural contributor: /tmp is RAM

`/tmp` on CT105 is **tmpfs** (`size=32729876k`, bigger than the CT's 24 GiB) and holds **9.9 GB**,
which counts as container memory (`shmem 9.1 GB` in the cgroup's memory.stat). Its only escape is
the 2 GB swap, which is full. Of that, **6.1 GB is 42,331 leaked casa test temp dirs** (`casa-wt-*`
10,117, `casa-claude-*` 4,596, `casa-handoff-*` 3,878, `casa-team-*` 3,183, …). About 14k are
created per day: 14,403 dated 12-01, 12,470 on 12-02 and 15,458 on 12-03. Source:
`mkdtempSync(join(tmpdir(), 'casa-…'))` in `runner/test/*.test.mjs`, `runner/test/git-repo.mjs` and
`test/*.test.mjs`, mostly with no cleanup. The rest of /tmp is ad-hoc venvs (`mvenv` 0.8 GB,
`df5-venv` 0.7 GB), `tpl` 0.5 GB and `claude-1000` 0.6 GB. Even with no training running, that leaves
about 10 GB less room than the 24 GiB suggests.

## Headroom right now (17:46, training stopped)

CT105: used 13.9 GB of 24 GB, available 10.6 GB, **swap 2047/2048 MB**. The swapped pages stay
there until touched. tmpfs 9.9 GB. Memory PSI avg300 falling (6.8). GPU 5.5/8 GB: ollama 3.7 GB plus
about 1.7 GB from Frigate on CT106 sharing the T1000. Host: 64 GB, 29.8 GB available, host swap
6.7/8 GB used.

## Proposed guardrails (proposals only)

### 1. All heavy jobs go through one wrapper: `docs/ops/heavy-job.sh`

It runs the job as a `systemd --user` service (memory, cpu and pids are delegated to user@1000,
verified) with these properties: `MemoryMax=8G`, `MemoryHigh=85%`, `MemorySwapMax=0`,
`CPUQuota=300%`, `CPUWeight=20`, `IOWeight=20`, `Nice=19`, `OOMScoreAdjust=1000`,
`OOMPolicy=kill` and `PSTUDY_VRAM_GB=1.0`. It allows **one heavy job at a time**. It refuses with a
visible reason if MemAvailable < job + 3 GB or swap is full. It also takes the job out of
casa-runner.service's cgroup, so a runner update no longer SIGKILLs it (`KillMode=mixed`). An
over-budget job is OOM-killed **inside its own unit**, and the container never reaches memory.high.

Equivalent one-liner, if a wrapper is not wanted:

```
systemd-run --user --unit=heavy-ft2 --collect --same-dir \
  -p MemoryHigh=7G -p MemoryMax=8G -p MemorySwapMax=0 \
  -p CPUQuota=300% -p CPUWeight=20 -p IOWeight=20 -p Nice=19 \
  -p OOMScoreAdjust=1000 -p OOMPolicy=kill \
  -E TUNING_SCRATCH=/home/agent/tuning-scratch -E PSTUDY_VRAM_GB=1.0 \
  /home/agent/perception-venv/bin/python train.py train ... --workers 2
```
Stop cleanly: `systemctl --user stop heavy-ft2`.

Optional extra (one-time, persistent): a shared budget for *all* heavy units:
`systemctl --user set-property heavy.slice MemoryMax=9G CPUQuota=400%`, then add
`--slice=heavy.slice` to the wrapper.

### 2. train.py fixes (perception/TV box owners)

- `--workers` ≤ 2. Validation loaders `vl`/`vg` should use `num_workers=0` or
  `persistent_workers=True`. Today each evaluate() forks 3 fresh copies of the dataset.
- Do not copy the dataset into each worker: `np.load(..., mmap_mode="r")`, or keep arrays in one
  shared, read-only buffer.
- No SIGTERM handler exists. `best_path` is only written when val improves (and once at start).
  Add a SIGTERM handler that saves `last.pt` so a stop loses at most one epoch.

### 3. Protect the services that matter

So that the kernel kills training first if the CT does ever OOM, add drop-ins (`systemctl edit`) with
`OOMScoreAdjust=-500` for `casa-runner.service` and `ollama.service`. Do **not** touch
`claude-agent.service`: never restart it. Its tmux children could get the same treatment only via
`choom` on running PIDs, which is not recommended. Applying a drop-in to casa-runner needs a runner
restart, so it would go through the runner's normal gentle update path.

### 4. /tmp

- Fix the casa test leak at the root: every `mkdtempSync` in `runner/test` and `test` gets
  `t.after(() => rmSync(dir, { recursive: true, force: true }))`. That is the casa manager's call;
  it is out of scope for this docs branch.
- One-time cleanup of the 6.1 GB of `casa-*` test dirs older than 1 day
  (`find /tmp -maxdepth 1 -name 'casa-*' -mtime +1 -exec rm -rf {} +`), after checking that no
  running test is using them.
- Move the venvs out of /tmp (`/tmp/mvenv`, `/tmp/df5-venv`) to disk.
- Consider capping /tmp (`size=4G`) or making it disk-backed. That is a CT config change.

### 5. Swap

Do **not** raise CT swap as the fix: more swap turns a 15-minute freeze into a longer one.
`MemorySwapMax=0` on heavy jobs is the real lever. The host's 8 GB swap is 6.7 GB used and worth
watching, but it did not cause this.

### 6. GPU

train.py already caps VRAM via `PSTUDY_VRAM_GB`. Keep it at 1.0 (1.4 was used today) and run one
GPU job at a time. The T1000 is shared with ollama (3.7 GB) and Frigate on CT106 (about 1.7 GB).

## Rule text for Perception and TV box workers (paste into instructions)

> **Heavy jobs on CT105** (training, render batches, eval sweeps, anything > 1 GB RAM or > 1 core
> for > 2 min):
> 1. Launch ONLY through `bash /home/agent/casa/docs/ops/heavy-job.sh --name <tag> --mem 8G -- <cmd>`
>    (or the equivalent `systemd-run --user` with MemoryMax/MemorySwapMax=0). **Never `nohup … &`,
>    `setsid`, or a bare background shell.**
> 2. **One heavy job at a time on the whole box.** If the wrapper refuses, wait or report to your
>    manager. Never stop someone else's job and never start a second one "just for a quick test".
> 3. DataLoader `num_workers` ≤ 2; validation loaders `num_workers=0`; `PSTUDY_VRAM_GB` ≤ 1.0.
> 4. Before launching, check `free -m`: if swap is full or available < 11 GB, do not start.
> 5. Before you report done or stop, stop your own jobs (`systemctl --user stop heavy-<tag>`) or
>    name them in your report with the unit name, log path and latest checkpoint.

## What Devon must approve before anything is applied

1. Installing `heavy-job.sh` at a stable path, and the rule text going into the Perception / TV box
   workers' instructions.
2. Per-job budget: MemoryMax 8G, swap 0, CPUQuota 300%, VRAM 1.0 GB. Optionally the
   `heavy.slice` 9G/400% shared cap.
3. `OOMScoreAdjust=-500` drop-ins on casa-runner and ollama (casa-runner's takes effect only after a
   gentle runner update).
4. Deleting `casa-*` test dirs in /tmp older than a day, moving venvs out of /tmp, and optionally
   capping /tmp. Plus the casa test-cleanup fix, through the casa manager.
5. No change to CT105's 24 GiB / 2 GB swap allocation unless Devon wants it.
