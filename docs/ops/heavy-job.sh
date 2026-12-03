#!/usr/bin/env bash
# PROPOSAL — not installed. Devon must approve before this is installed
# anywhere or required of workers. See docs/ops/ct105-memory-guardrails.md.
#
# heavy-job.sh: run one CPU/RAM/GPU-heavy job (training, render batch, eval
# sweep) on CT105 inside its own systemd user unit with hard limits. When the
# job outgrows its budget it alone gets OOM-killed inside its unit. It cannot
# drag the whole container into memory.high throttling, which is what froze
# CT105 for 14.6 min and 3.7 min on 2026-12-03.
#
# Usage:
#   heavy-job.sh [--name TAG] [--mem 8G] [--cpu 300%] [--vram-gb 1.0] \
#                [--log FILE] [--wait] -- CMD ARGS...
#
# Stop it cleanly:   systemctl --user stop heavy-TAG
# See it:            systemctl --user status heavy-TAG ; journalctl --user -u heavy-TAG
# All heavy jobs:    systemctl --user list-units 'heavy-*'
#
# Rules it enforces (fail visibly, never queue silently):
#   * at most ONE heavy job at a time on the box (any session, any project);
#   * refuses to start if MemAvailable < MEM + RESERVE, or swap is already full;
#   * the job never swaps (MemorySwapMax=0): it dies at MemoryMax rather than
#     thrash the container's 2 GB swap;
#   * the job is the first thing the kernel kills (OOMScoreAdjust=1000);
#   * low CPU/IO priority (Nice=19, CPUWeight=20, IOWeight=20) plus a CPUQuota;
#   * the job runs in the user manager, not inside casa-runner.service, so a
#     runner update or restart (KillMode=mixed) neither kills it nor counts it
#     as runner memory.
set -euo pipefail

NAME="job-$(date +%H%M%S)"
MEM="8G"            # MemoryMax. MemoryHigh is set to 85 % of this.
CPU="300%"          # CPUQuota: 3 of the CT's 8 cores
VRAM_GB="1.0"       # exported as PSTUDY_VRAM_GB (train.py honours it)
RESERVE_MB=3072     # what the rest of the box keeps: claude sessions, runner, ollama, hermes
LOG=""
WAIT=0

while [ $# -gt 0 ]; do
  case "$1" in
    --name) NAME="$2"; shift 2 ;;
    --mem) MEM="$2"; shift 2 ;;
    --cpu) CPU="$2"; shift 2 ;;
    --vram-gb) VRAM_GB="$2"; shift 2 ;;
    --log) LOG="$2"; shift 2 ;;
    --wait) WAIT=1; shift ;;
    --) shift; break ;;
    *) echo "heavy-job: unknown option $1" >&2; exit 64 ;;
  esac
done
[ $# -gt 0 ] || { echo "heavy-job: no command given (use -- CMD ...)" >&2; exit 64; }

UNIT="heavy-${NAME//[^A-Za-z0-9_.-]/_}"
export XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-/run/user/$(id -u)}"
export DBUS_SESSION_BUS_ADDRESS="${DBUS_SESSION_BUS_ADDRESS:-unix:path=$XDG_RUNTIME_DIR/bus}"

to_mb() {  # 8G / 8192M / 8589934592 -> MB
  local v="$1"
  case "$v" in
    *G|*g) echo $(( ${v%[Gg]} * 1024 )) ;;
    *M|*m) echo "${v%[Mm]}" ;;
    *) echo $(( v / 1048576 )) ;;
  esac
}
MEM_MB=$(to_mb "$MEM")
HIGH_MB=$(( MEM_MB * 85 / 100 ))

# 1. One heavy job at a time.
running=$(systemctl --user list-units --state=active,activating --no-legend --plain 'heavy-*' | awk '{print $1}')
if [ -n "$running" ]; then
  echo "heavy-job: REFUSED, another heavy job is running: $running" >&2
  echo "           wait for it, or ask your manager to stop it (systemctl --user stop <unit>)." >&2
  exit 75
fi

# 2. Headroom check, from the container's own view (lxcfs /proc/meminfo).
avail_mb=$(awk '/^MemAvailable:/{print int($2/1024)}' /proc/meminfo)
swap_free_mb=$(awk '/^SwapFree:/{print int($2/1024)}' /proc/meminfo)
need_mb=$(( MEM_MB + RESERVE_MB ))
if [ "$avail_mb" -lt "$need_mb" ]; then
  echo "heavy-job: REFUSED, MemAvailable ${avail_mb} MB < ${MEM_MB} MB job + ${RESERVE_MB} MB reserve." >&2
  echo "           Look at: ps aux --sort=-rss | head; df -m /tmp (tmpfs = RAM)." >&2
  exit 75
fi
if [ "$swap_free_mb" -lt 128 ]; then
  echo "heavy-job: REFUSED, container swap is full (${swap_free_mb} MB free); the box is already under pressure." >&2
  exit 75
fi

# 3. Pass the caller's environment through (systemd --user units do not inherit it).
setenv=()
while IFS= read -r v; do
  case "$v" in
    _|PWD|OLDPWD|SHLVL|XDG_RUNTIME_DIR|DBUS_SESSION_BUS_ADDRESS) continue ;;
  esac
  setenv+=("--setenv=$v")
done < <(compgen -e)
setenv+=("--setenv=PSTUDY_VRAM_GB=$VRAM_GB" "--setenv=OMP_NUM_THREADS=2" "--setenv=MKL_NUM_THREADS=2")

out=()
if [ -n "$LOG" ]; then
  out=(-p "StandardOutput=append:$LOG" -p "StandardError=append:$LOG")
fi

args=(
  --user --unit="$UNIT" --collect --same-dir
  --description="heavy job $NAME ($(id -un), cwd $PWD)"
  -p "MemoryHigh=${HIGH_MB}M" -p "MemoryMax=${MEM_MB}M" -p MemorySwapMax=0
  -p "CPUQuota=$CPU" -p CPUWeight=20 -p IOWeight=20 -p Nice=19
  -p OOMScoreAdjust=1000 -p OOMPolicy=kill
  -p KillSignal=SIGTERM -p TimeoutStopSec=60
  "${out[@]}" "${setenv[@]}"
)
[ "$WAIT" = 1 ] && args+=(--wait --pipe)

echo "heavy-job: starting $UNIT  MemoryHigh=${HIGH_MB}M MemoryMax=${MEM_MB}M swap=0 CPUQuota=$CPU VRAM=${VRAM_GB}G"
echo "heavy-job: stop with: systemctl --user stop $UNIT"
exec systemd-run "${args[@]}" -- "$@"
