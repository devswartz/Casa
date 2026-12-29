# casa-runner

Drives Claude Code sessions for casa's **Claude** page on one machine, under
that machine's own **subscription** token. The token never leaves the machine;
casa holds no Claude credential at all. The runner dials OUT to casa over an
authenticated WebSocket (`/api/v1/claude/runner`), so the same code works on
CT105 and, later, behind NAT on a Windows work PC.

Plain Node (>= 22), no build step, no shell, no systemd assumptions in the code.

## Billing safety

Nothing this runner starts may bill the API. Four guards, all tested
(`npm test`, which uses a scripted fake SDK and spends nothing):

1. **Refuses to start** if its own environment carries any `ANTHROPIC_*`
   variable or a provider switch (`CLAUDE_CODE_USE_BEDROCK` and similar). Exit 78.
2. **Builds Claude Code's environment from scratch**: PATH, HOME, a short
   locale/temp allow-list, and `CLAUDE_CODE_OAUTH_TOKEN` from `tokenFile`. It
   never spreads `process.env`, and a test enforces that. A token file holding
   an API key (`sk-ant-api…`) is refused.
3. **Preflight gate**, which is free. Before any prompt is released, `accountInfo()`
   must report `tokenSource: CLAUDE_CODE_OAUTH_TOKEN`, no `apiKeySource`, and
   provider `firstParty`.
4. **Init gate.** The `system/init` message must report `apiKeySource: "none"`
   and the permission mode that was asked for.

Paid **overage** is a fifth: a `rate_limit_event` reporting `isUsingOverage`
stops the session. Any guard that trips aborts the session with a visible
fault on the page and in casa's audit log. A faulted session is never resumed.

## Settings and hooks

Sessions use the **real `~/.claude`**: `CLAUDE_CONFIG_DIR` is unset, and
`settingSources` is `user`, `project` and `local`. So the guard hook,
`CLAUDE.md` and skills apply to a phone session exactly as they do to one in
tmux. The env token still wins over `~/.claude/.credentials.json`; the
preflight gate checks `tokenSource` on every session. The runner always
passes an explicit `permissionMode`, and the init gate verifies the mode that
is actually in effect.

**Permission mode.** New sessions run in `bypassPermissions`, the same default
as this box's own Claude Code (Devon, 2026-12-01: no approval prompts for
ordinary tool use). That is casa's `CASA_CLAUDE_DEFAULT_MODE`, and a runner's
config `defaultMode` overrides it for that machine. The per-session picker
still sets a session to Ask, Accept edits or Plan, and a mode Devon picks is
*pinned* (`mode_pinned`): a later change of the default never touches it. At
each runner hello, casa moves that runner's unpinned top-level sessions still
on `default` to the current default. It does this in its index, and live via a
`mode` request if the runner holds the process. Each one gets a note saying so.

Under bypass, only two things still reach the phone, both verified against the
real SDK on 2026-12-01: `AskUserQuestion` (`canUseTool` still fires for it in
bypass) and, in Plan mode, `ExitPlanMode`'s plan approval. **Bypass skips only
the prompt.** The guard hook still runs and blocks (a bypass session's
`grep -r` was refused by `guard.py`), and the billing gates are unchanged.
Managers stay limited to their read-only built-ins plus orchestration (the
`tools` option, whatever the mode), and workers are unchanged.

There is no "Always allow" on an approval. It used to send the SDK's
`suggestions` back as session rules, but those are exact-command rules
(`Bash(touch /x/a.txt)`, `Bash(python3 -)`), so the next, different command
asked again. They could also carry a `setMode` that silently changed the
session's mode.

## Kill guard (`src/killguard.mjs`)

Every session on every runner (workers, managers, phone chats; Windows, Linux,
macOS) carries a PreToolUse hook (in `options.hooks`, not `canUseTool`, which
`bypassPermissions` never consults) that denies Bash/PowerShell commands which
kill processes by name: `taskkill /IM node.exe` (also `//IM`, any case, claude),
`Stop-Process -Name node*`, `Get-Process node | Stop-Process`, `pkill`/`killall`
node or claude (`pkill -f` patterns naming them), `kill-port`, `fuser -k`,
`... | xargs kill`, `kill $(pgrep node)`. A PID kill is denied only for the
runner's own pid, its supervisor and the ancestors (one process list at the first
shell command; if it fails, the log says so and it is tried again a minute later);
`kill 1234` / `taskkill /PID 1234` for any other process is allowed. Only the
command position of each pipeline segment is inspected (through `sudo`,
`cmd /c`, `bash -c`, `powershell -Command`/`-EncodedCommand`), so `git commit -m
"taskkill note"` and `grep pkill` are untouched. The deny message says to kill
the specific PID, found via `Get-NetTCPConnection -LocalPort N` / `netstat -ano`.
Each denial is a `killguard: denied ...` line in `runner.log`. Why: three
`taskkill //F //IM node.exe` runs from workers took the Work PC runner down
(2026-12-07, 12-08, 12-09). It is a speed bump, not a sandbox: `node -e
"process.kill(...)"` is out of scope.

## Worker processes: priority, heavy slots, cleanup, load (`src/procguard.mjs`, `src/heavy.mjs`, `src/load.mjs`)

Why (2026-12-09): node.js used about half the Work PC's CPU, mostly workers of
several projects (Notivelo, Church Platform vite previews, e2e runs) running
full test suites, e2e and dev servers at once, some after their worker had
finished. Four guards, on every runner; only WORKERS are affected (a team node
with a manager, role worker). Managers and phone chats are untouched.

**Priority.** A worker's Claude Code is started by the runner (the SDK's
`spawnClaudeCodeProcess`, spawning exactly like the SDK: piped stdio, hidden
window, its forwarded abort signal; stderr drained, its tail logged on a bad
exit) at lower priority, and everything it starts inherits it:

| `workerPriority` / `CASA_RUNNER_WORKER_PRIORITY` | Linux/macOS | Windows |
|---|---|---|
| `belownormal` (default) | `nice -n 10` | BELOW_NORMAL_PRIORITY_CLASS |
| `low` | `nice -n 19` | IDLE_PRIORITY_CLASS |
| `normal` | unchanged | unchanged |

POSIX starts it through `nice -n N` (which execs: same pid), because Linux
niceness is per thread and a later `setpriority` would miss threads the CLI
already made; it is also its own process group leader (`detached`), so the
reaper finds orphans by group. Windows sets the class with `os.setPriority`
right after the spawn; a child created by a BELOW_NORMAL/IDLE process inherits
the class. A failure to lower it is a `WARNING` line, never a failed start.

**Heavy slots.** A worker's Bash/PowerShell command that is a known heavy,
long run needs one of the machine's N slots: test runners (`npm|pnpm|yarn|bun
test`, `run test*|e2e*`, vitest, jest, mocha, `playwright test`, `cypress
run`, `cargo test|nextest|bench`, `dotnet test`, `go test`, pytest / `python -m
pytest`, gradle/mvn with test/check/verify), builds (`run build*`, `vite|next
build`, `cargo build|clippy`, `dotnet build|publish`, gradle, mvn, webpack,
msbuild, xcodebuild) and dev servers (`npm start`, `run dev|start|serve|
preview|storybook|watch`, vite, `next dev`, `webpack serve`, storybook,
nodemon, `dotnet watch`, `cargo run`). Only the command word of each pipeline
segment counts (through env assignments, `cd x &&`, `timeout`, `npx`/`pnpm
exec`, `uv|poetry run`, `bash -c`, `cmd /c`, `powershell -Command`), so `git
commit -m "npm test"`, `grep vitest`, `npm install`, `npm run lint`, `tsc`, git,
ls and node scripts never wait. A **targeted** test run (a test file path, or a
name filter: `-t`, `-k`, `--grep`, `--filter`, `-run`) never needs a slot:
that is what a busy machine tells the model to do. A glob or `./...` is not
targeted.

- Slots: `heavySlots` / `CASA_RUNNER_HEAVY_SLOTS`, default `max(1,
  floor(cpus/4))`; `0` turns the guard off. Lock files `slot-<i>.json` in
  `heavy-slots/` beside the config (`heavyDir`), created with O_EXCL, holding
  the session, owner (`<project> <sid8>`), command and the runner's pid.
- One slot per SESSION: a worker that already holds one (say its dev server
  in the background) runs further heavy commands on it.
- None free: the PreToolUse hook WAITS (polls every 2 s) up to
  `heavyWaitSeconds` / `CASA_RUNNER_HEAVY_WAIT_SECONDS` (default 90; the
  hook's timeout is that plus 60 s), then DENIES: "machine busy: K heavy runs
  in progress (Notivelo 1a2b3c4d: npm test; ...) ... Run only the targeted
  tests you need, do other work and retry later, or say in your report that it
  still needs a full run."
- Released: PostToolUse / PostToolUseFailure of a foreground run; a
  background run (`run_in_background`, or one the CLI moved to the
  background: `backgroundTaskId` in the tool response) when its task leaves
  the session's `background_tasks_changed` set; every foreground run at the
  turn's end; everything at the session's end; stale locks (the runner pid
  that wrote it is gone, unreadable for 30 s, or older than 3 h) whenever the
  slots are read, so a runner restart frees its predecessor's at once.
- `runner.log`: `heavy: slot 1/2 to Notivelo 1a2b3c4d: npm test (waited 34 s)`,
  `heavy: slot 1 free (... finished)`, `heavy: denied ...`.

**Cleanup (the reaper).** When a worker stops, finishes (reports done or
failed), fails or its session ends, the runner kills what it left running:
the process tree of its Claude Code pid, its process group (POSIX), and with
a worktree, every process whose cwd is inside it (Linux `/proc/<pid>/cwd`) or
whose command line names it (Windows one `Get-CimInstance Win32_Process`
query; macOS `ps`), with their descendants. NEVER: the runner, its
ancestors, pid 0/1/4, the tree of any other runner child (managers, phone
chats, other workers) or other live worker, anything in the main checkout,
and a pid since reused by something that is not Claude Code. Windows:
`taskkill /F /PID <pid>` per process (never `/T` or `/IM`), a child counting only if it started after its parent (Windows reuses pids), then a second look; POSIX: SIGTERM, then
SIGKILL after 1.5 s. A finished worker's session is CLOSED first (up to 8 s),
so a done worker no longer idles warm; the manager's next message resumes it
as for any closed session. It runs inside `releaseWorktree` BEFORE the
worktree is removed or cleaned (on Windows that also frees locked files),
with the janitor mode `off` too, and the janitor reaps every worktree nothing
uses before judging it: one process list per pass says which worktrees still
have something running, and only those are reaped, from a new list. Reaps
within 10 s share a list. A list that does not hold the runner itself stops
the reap with an error (nothing is killed). `runner.log`:
`reap: killed 3 process(es) of pid 1234, <worktree> (...)`.

**Load.** Every 30 s: CPU percent from a delta of `os.cpus()` times (Windows
has no load average), the 1-minute load average (POSIX), node processes every
2 min (`/proc/<pid>/exe` on Linux, `ps` on macOS; tasklist on Windows, there
every 10 min unless the CPU is hot, a session came or went, or the last count
failed); `hot`
once above 85% for 5 minutes (`CPU HOT` in `runner.log`). The hello and every
`disk` frame carry `load: {at, cpu, load1, cores, nodeProcs, nodeProcsAt, hot, hotSince,
heavy: {slots, used, runs: [{owner, what, kind, since, background}]},
priority, spawns}`; casa's Machines card shows a Load row ("CPU 42% · load 3.5 on 16
cores · 23 node processes", "Heavy runs: 2 of 4 slots (owners)"), red when hot.

**Needs a real-PC check (Windows code paths are statically tested only):**
BELOW_NORMAL on a worker's `claude.exe` and its children (Task Manager →
Details → Base priority); the reaper ending a vite/playwright tree; the
CIM command-line sweep finding orphans of a stopped worker; node count via
tasklist; macOS `ps` paths.

## Process spawn load (Windows kernel leak)

On Work PC a third-party kernel driver leaks about 9.3 KB of nonpaged memory
per process START (measured 2026-12), freed only by a Windows restart. So the
runner starts as few processes as it can.

**See it.** `runner.log` has a line every 10 minutes in which anything
started: `process starts in the last 10 min: 14 (git status 6, powershell 2,
...)`. The hello and `disk` frames carry the same as `load.spawns: {since,
last10: {minutes, total, by}, last60}` (casa does not show it yet). It counts
every process the runner itself starts, the Claude SDK's own git calls
included; not what those start in turn (a session's shells, git's helpers).

**What starts processes:**

| source | when | processes |
|---|---|---|
| node process count (Windows) | every 10 min; 2 min while busy | 1 tasklist |
| janitor | every 60 min, and at most every 15 min while the disk is low | 1 process list, 1 git per repository with idle worktrees; per worktree see "Janitor passes" below |
| a worker ends or is released | per event | 1 process list; with leftovers 1 taskkill per process and a second list; git for the release |
| start, report, merge, hand-off | per event | git |
| kill guard | once per runner start | 1 process list |
| terminal session list on the Claude page | every 30 s while it is open | none (git only for unusual repositories: bare, submodule, `core.worktree`, config includes) |
| disk measurement, CPU load | 5 min, 30 s | none |

**Janitor passes.** On 2026-12-26 one pass over 593 folders started 1642
processes: 459 of the folders were no git worktrees any more (2 failing git
calls each), and each of the 122 real ones took 5 to 7. Now:

- A folder without a `.git`, or whose git dir is gone, is recognised from the
  files. It is left alone without git, and the pass's log line counts them,
  unless its worker is known ("Partly removed" under Disk hygiene: 3 to 4 git,
  at most 20 folders a pass, each once per 24 h).
- Whether commits are pushed or merged is one `git rev-list` per repository
  and pass, for all its worktrees. An unmerged one costs nothing more.
- `git status` runs only for a merged or pushed worktree. One found dirty is
  not asked about again while the files that made it dirty, its index, HEAD and
  ignore rules are unchanged (at most 24 h; never when the disk is low).
- `git clean -n` runs only when a folder named like build output exists, and
  not again while git's answer was "none" and nothing changed (also 24 h).

What is remembered (in memory only) can only KEEP a worktree. Before a removal
git is always asked everything afresh (`inspect`), then status once more, then
`git worktree move` and `remove` without `--force`. A release costs about 11 git, once.
Measured on a copy of that situation: 1613 starts per pass before; 26 for the
first pass after a runner start and 4 for later ones now.

**Settings that lower it without code:**

| setting | default | effect |
|---|---|---|
| env `CASA_RUNNER_JANITOR_EVERY_MIN` | 60 | time between janitor passes |
| env `CASA_RUNNER_JANITOR` / config `janitor` | `on` | `off`: no passes at all, so finished worktrees missed at report time stay on disk |
| env `CASA_RUNNER_RELEASE_AFTER_MIN` | 30 | higher: recently used worktrees are skipped before the git checks |
| env `CASA_RUNNER_BUILD_CLEAN_HOURS` | 6 | higher: a kept worktree's `git clean -n` starts later |
| env `CASA_RUNNER_MIN_FREE_GB` / config `minFreeGB` | 20 | a disk below it runs the janitor up to every 15 min; better to free space than to lower it |

**Windows: git without its wrapper** (`src/gitexe.mjs`). `Git\cmd\git.exe`
only starts `Git\mingw64\bin\git.exe`: two starts per command. At its start the
runner puts the real one first on its own PATH, for its git calls and the SDK's,
once the real one has shown it finds the same shell tools and reads the same
configuration as the wrapper; otherwise nothing changes. `runner.log` says which
(`git: ... directly` or `git: using the wrapper ... (why)`). Sessions keep the
original PATH: Claude Code finds bash.exe from where git.exe is. So git run by
an agent still costs two.

Env is read at runner start. There is no setting for the node count or for
the process list at a worker's end. On a runner from before this section, also
close the Claude page's session list: each 30 s refresh started one `git
worktree list` per project, and up to one per archived session casa has no
title for.

## Memory caps: a scope per session and per media job (`src/memcap.mjs`)

Why: on 2026-12-17 a worker's `python3 assemble.py` started one ffmpeg that
grew to 11.6 GB, filled CT105's swap and stalled the runner's event loop for
40 minutes (casa showed ct105 "offline"); the worker relaunched it twice.
The heavy guard judged only the first word, so it never saw the ffmpeg
(`/home/agent/homelab/docs/ct105-ffmpeg-oom.md`).

**Session scope.** Every session this runner starts (worker, manager, phone
chat) runs its Claude Code process as `systemd-run --user --scope
--unit=casa-sess-<sid8>-<id>.scope -p MemoryMax=… -p MemoryHigh=… -p
MemorySwapMax=0 -p OOMPolicy=continue -- [nice -n N] claude …`.
`systemd-run --scope` execs, so the pid is still Claude Code's (the reaper
and its `pidMatch` are unchanged). Everything the session starts, at any
depth, is inside the scope. At its Max the kernel kills the biggest process
in it (the ffmpeg), never the whole session (`OOMPolicy=continue`). The CLI's
`oom_score_adj` is raised (workers 500, others 200; inherited by its
children) so a machine-wide OOM takes a session's job before the runner.

**Job scope.** A worker's Bash command that classifies as a `jobKinds` kind
(default `media`: ffmpeg/avconv/blender/HandBrakeCLI/melt/… anywhere in the
command, behind `timeout`, `xargs`, `find -exec`, `bash -c`, `uv run`; a
script whose NAME says it renders (`assemble`, `render`, `encode`,
`transcode`, `video`, `mux`, `ffmpeg`); a script whose first 256 KB starts
one (`ffmpeg`, `moviepy`, `imageio-ffmpeg`, `av.open(`, …); a script LEARNED
from seeing ffmpeg under it in a session scope), or that starts with
`casa-capped ` (any command, opt-in), is rewritten by PreToolUse
`updatedInput` to `systemd-run --user --scope --unit=casa-job-… -p
MemoryMax=<job> -p MemorySwapMax=0 -p OOMPolicy=continue -- bash
<data>/memcap/jobs/<unit>.sh`. The script runs the command and, on exit,
records the scope's `memory.events`, `memory.peak` and exit code (a killed
scope unloads at once; systemd's Result is gone). It runs in the same cwd and
environment; a `cd` inside it does not carry to the next command. The heavy
guard (slots) judges the command as written, never the wrapper.
`ffmpeg -version`, `grep ffmpeg`, `python3 -c "import ffmpeg"` are not media.

**MemoryHigh with no swap stalls; it does not kill.** Measured on CT105
2026-12-17: a scope at its High with `MemorySwapMax=0` sat throttled just
under High indefinitely (PSI full ~68 %), never reaching Max. So jobs have
no High by default (they die at once at Max), and a **stall watch** (every
5 s) kills a scope whose memory PSI `full avg10` stays at or above
`stallPct` (50) for `stallSeconds` (20) while it is within 10 % of its High:
a job scope whole, a session scope's biggest process (never its Claude Code
process). It is reported like a cap kill.

**Kills are told.** A kill (a new `oom_kill` in the scope's `memory.events`,
or a stall kill) is:
- the session's next tool result (PostToolUse / PostToolUseFailure
  `additionalContext`): `[casa runner] killed: memory cap 6 GB (peak 6 GB)
  running ffmpeg …`, with what to do instead;
- a warn note on the session's stream (`Memory: killed: …`);
- `load.memory.alert {id: mem-<sid8>-<cmdhash>}`: casa pushes Devon once per
  id ("ct105: a job hit its memory cap"); `runner.log` `memory caps: …`.

**Retry stop.** The same command (whitespace-insensitive hash) cap-killed
twice in a session: a third run is DENIED with the reason and the last
kill's numbers.

**Pressure: "degraded", not "offline".** Every 5 s: `/proc/meminfo`
MemAvailable and `/proc/pressure/memory` `full avg10`. Below
`pressureAvailPct` (10) % available, or PSI at or above `pressurePsi` (20):
`load.memory.pressure.state` `pressure`, sent at once (a `disk` frame). It
clears after 3 calm samples. casa keeps a runner's last load: a runner that
goes quiet within 6 h of saying `pressure` shows **Degraded: memory
pressure** on the Machines card (and in "is offline" messages), not
Offline; online it reads "Online · memory pressure".

**No orphans.** Scopes are NOT in `casa-runner.service`'s cgroup, so a runner
restart no longer kills what they hold. They are tracked by UNIT NAME:
- a session's end stops its scopes (`systemctl --user stop --no-block`, then
  `reset-failed`);
- at runner start (before the link, before any session) every
  `casa-sess-*` / `casa-job-*` unit is stopped: the previous process's
  sessions are gone or orphaned, and the pause/update resume starts new ones;
- every janitor pass stops every such unit whose session is not live in this
  runner process; job scripts whose scope is gone are deleted.

**Where.** Only Linux with a working `systemd --user` (linger on): at start a
real 256 MB probe scope must read its own `memory.max` back (a tree without
the memory controller delegated would accept the property and enforce
nothing). The runner sets `XDG_RUNTIME_DIR=/run/user/<uid>` itself (the
service has none). Windows, macOS, or no user systemd: NOTHING is capped and
that is said, never silent: `WARNING memory caps OFF: <why>` in `runner.log`,
`Not memory-capped: <why>` on the Machines card's Memory row, and once to a
worker that runs a media command. On CT105 the memory and pids controllers
are delegated to `app.slice`; cpu is not.

**Config** (`memoryCaps` in config.jsonc; every key optional; sizes `"8G"`,
`"6144M"`, `"40%"` of RAM, or a number of GB; bad values warn and fall back):

| key | default | what |
|---|---|---|
| `enabled` | `true` | env `CASA_RUNNER_MEMCAP=off\|on` wins |
| `worker.max` / `worker.high` | 40 % of RAM / max − 2 GB (0.8 × max under 4 GB) | each worker session's scope |
| `manager.max` / `manager.high` | the worker's | managers and phone chats |
| `job.max` / `job.high` | 30 % of RAM / none | a media (or `casa-capped`) job's own scope |
| `jobKinds` | `["media"]` | also `test`, `build`, `dev` (heavy.mjs kinds) |
| `stallPct`, `stallSeconds` | 50, 20 | the stall watch |
| `pressureAvailPct`, `pressurePsi` | 10, 20 | "memory pressure" |

RAM is the runner's own `os.totalmem()`, so a machine with no values gets
sane caps (homepc). CT105 (24 GB, ~10 GB normal use; Homelab's numbers):
`"memoryCaps": { "worker": { "high": "6G", "max": "8G" }, "manager": { "high": "6G", "max": "8G" }, "job": { "max": "6G" } }`.
The load view: `load.memory {capped, why, caps, scopes, jobs, kills,
learned, pressure {state, availPct, psiFull, since}, alert}`.

## Context control: compaction points, the manager nudge, idle compaction and rotation (`src/context.mjs`)

Why (usage analysis, 2026-12): the average turn re-read 170K tokens of
context, 43 % of the cost was turns above 200K, and in 10 days there were
only 5 compactions. Opus 5.5 has a 1M window, so Claude Code's own
auto-compaction fired at ~967K: one manager lived 208 h and reached 966K.
docs/ops/token-economy.md has the findings and the working habits.

**Workers compact at 150K.** Every session's Claude Code gets
`CLAUDE_CODE_AUTO_COMPACT_WINDOW` in its env, by kind. Claude Code then
compacts at `window - min(max output, 20000) - 13000`, i.e. window - 33K for
every current model, so the runner sets `threshold + 33000` (150K -> 183000).
Verified on Claude Code 2.1.332/2.1.333 (the SDK's bundled CLI), and again on
2.1.354 with Opus 5.6, with
`getContextUsage()`: 183000 gives `autoCompactThreshold` 150000, the
`autoCompactWindow` setting gives the same, and `CLAUDE_AUTOCOMPACT_PCT_OVERRIDE`
does NOT lower it (967000 unchanged), so it is not used. The CLI floor is a
100000 window (threshold 67K). Claude Code compacts between model calls, after
every tool result is in: no tool call is interrupted and nothing on disk is
touched. No runner-side `/compact` is needed.

| kind | who | default | env (wins) | config.jsonc `compact.` |
|---|---|---|---|---|
| worker | team node with a parent, role `worker` or `deploy` | 150000 | `CASA_COMPACT_WORKER_AT` | `workerAt` |
| manager | role `manager`, top or sub (a backstop) | 300000 | `CASA_COMPACT_MANAGER_AT` | `managerAt` |
| phone | Devon's plain chats, the handoff writer | 0 = Claude Code's default | `CASA_COMPACT_PHONE_AT` | `phoneAt` |

Values take `150000`, `150k` or `1M`; 0 means "do not set it". A
`CLAUDE_CODE_AUTO_COMPACT_WINDOW` in config `extraEnv` overrides all of this.
The env is set when a process launches, so a change applies to each session's
next launch or resume (a resumed worker already past its point compacts at
its first model call).

**Checked, once per process.** After `init` the session asks Claude Code
`getContextUsage({detail:'summary'})` (local, no model or token-count call)
and logs `session <id> auto-compacts at 150K (model …)`, or a `WARNING` when
Claude Code reports a different threshold or auto-compaction disabled.

**Managers are told, not forced.** When a manager's turn ends with its
context (the last main-thread prompt: input + cache read + cache write) at or
past `nudgeAt` (150K, `CASA_MANAGER_NUDGE_AT`, 0 = never), it gets one notice:
"Your context is N K tokens (over 150K): compact_self now, or rotate_self
(Hand off) at the next phase end." Again only after another `nudgeEvery`
(50K, `CASA_MANAGER_NUDGE_EVERY`) of growth; it starts over once the context
falls below `nudgeAt` (a compaction). It is a team notice: it rides the
manager's NEXT input (Devon's message, a worker wake, a manager tool's
result), so it never starts a turn of its own and is not a separate event on
Devon's screen. Never while the manager is handing off (`rotating`). Log line
`manager <id> context 162K: told to compact_self or rotate_self`. The
manager backstop (300K) only catches a manager that ignores it.

**An idle manager is compacted before its prompt cache expires.** The cache
lives 1 h; the first message after a longer gap re-writes the whole
conversation into it (14-25 % of manager tokens in the 2026-12 profile). When
a manager's turn ends with at least `idleCompactAt` (80K,
`CASA_MANAGER_IDLE_COMPACT_AT`, 0 = never) of **conversation**, its session is not
idle-closed after `idleMinutes`; after `idleCompactMin` (50,
`CASA_MANAGER_IDLE_COMPACT_MIN`) idle minutes the runner pushes `/compact`
into the same session (cache still warm, so the compaction reads at the
cache price) and then idle-closes it as usual. It fires once per idle spell,
only when nothing is in flight (no queued input, open question or background
job), never while handing off. Any message before then cancels it, so no turn
is interrupted, and the session id never changes. Log
`session <id>: idle 50 min with 120K of context: compacting before the prompt
cache expires`, plus a `note` event (without `compact`, so it is not
double-counted; the compaction itself is counted as usual). Simpler options
were weighed: compacting on the NEXT message saves little (the cache is
already cold), and compacting at turn end would throw context away during
an active conversation.

**The conversation, not the whole context, is what counts.** Every request
also carries a fixed base (system prompt, tool schemas, CLAUDE.md: ~110K for a
manager) that no compaction removes, so comparing the whole context with 80K
compacted a manager again after every idle spell. The base is learned from the
session's first response, and again from the first one after each compaction
(its prompt minus `post_tokens`), and kept per node (`ctxBase`, `ctxPost`) in
team state, so it survives a resume and a runner restart. A manager from before
this has no base until its next compaction: until then all of its context counts.

**One compaction at a time.** Every `/compact` (casa's Compact and "Compact
first", Devon typing it, `compact_self`, the idle timer) goes through
`RunnerSession.compact()`. While one is queued or running, or when nothing was
answered since the last one, it sends nothing and says why (`skipped` in the
`send` reply). The slot is freed by the compaction's own end (its boundary, or
the result with `local_command: "compact"`), not by the end of the turn before it.

**Old or often-compacted managers are told to rotate.** Past `rotateHours`
(48, `CASA_MANAGER_ROTATE_HOURS`) since its start or `rotateCompactions` (3,
`CASA_MANAGER_ROTATE_COMPACTIONS`; 0 = never for either), a top manager gets a
notice through the same path as the context nudge: "This manager session is
49 h old: rotate_self (Hand off) at your next phase end, so a fresh session
carries on with a small context. Not now if you are mid-task." Once, then
again at most every 24 h. Never forced. Log `manager <id>: … told to
rotate_self`.

**Visible for the next analysis.**
- runner.log: `session <id> compacted (auto|manual): 160K -> 20K tokens; compaction N of this process`.
- The session's `note` event: "Conversation compacted automatically: 160K -> 20K tokens" plus `compact: {trigger, pre, post}`.
- Every `turn` event: `context` (the last main-thread prompt size) and `compactions` (this process).
- `list_workers`: `compactions` per worker and in `self`; team state keeps `compactions`, `lastCompact`, `ctxNudged` per node.

## Install on CT105

**The runner's code.** A checkout of the Casa repo, updated by pull, the same
way `/opt/casa` is:

```
sudo git clone https://github.com/devswartz/Casa /opt/casa-runner
sudo chown -R agent:agent /opt/casa-runner
cd /opt/casa-runner/runner && node src/deps.mjs ensure    # npm ci into .deps/, node_modules -> it (see "Dependencies")
```

**The runner's secret** (>= 32 characters). It goes on BOTH sides; casa gets
only its hash:

```
install -d -m 700 /home/agent/.config/casa-runner
umask 077; openssl rand -base64 48 | tr -d '/+=\n' | head -c 48 > /home/agent/.config/casa-runner/secret
sha256sum /home/agent/.config/casa-runner/secret | cut -c1-64     # -> <HASH>
```

**The runner's config:**

```
cp /opt/casa-runner/runner/runner.config.example.jsonc /home/agent/.config/casa-runner/config.jsonc
chmod 600 /home/agent/.config/casa-runner/config.jsonc
# edit: projects, and check secretFile/tokenFile
```

`tokenFile` is `/home/agent/.claude-token.env` (the personal `claude setup-token`
token, already there). It is re-read at each session start, so renewing it
needs no restart.

**LAN link (since 2026-12-10).** ct105 dials casa on the LAN,
`"casa": "ws://192.168.12.151:3200/api/v1/claude/runner"`, with
`"casaFallback": "wss://home.devswartz.com/api/v1/claude/runner"`: Cloudflare
tunnel blips no longer drop it. Auth is the same bearer either way (casa takes
no trust from LAN or tunnel headers). An attempt that never opens moves to the
next URL at once; a drop of an open link starts again from the primary. The
journal's `connected to casa at <url>` line says which one is in use.

**Run it once in the foreground** before installing the unit:
`cd /opt/casa-runner/runner && node src/main.mjs --config ~/.config/casa-runner/config.jsonc`.
You should see `preflight ok` and then `connected to casa as ct105`.

**The unit:**

```
sudo cp /opt/casa-runner/runner/casa-runner.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now casa-runner.service
journalctl -u casa-runner -f
```

**Update** from casa: the Usage page's **Machines** section shows each
runner's commit against casa's build ("up to date" / "N commits behind") and
an **Update** button (see "Remote update" below). systemd's `Restart=always`
starts the new code when the runner exits 42. By hand, the same thing is
`git -C /opt/casa-runner pull && (cd /opt/casa-runner/runner && node src/deps.mjs ensure) && sudo systemctl restart casa-runner`.
Never `npm ci` inside `runner/` on a runner (see "Dependencies").
A restart ends only the phone-started sessions. casa shows any that were
mid-turn as `lost`, and they resume from the phone. **This is not
`claude-agent.service`, and nothing here touches it.**

## Install on Windows (the Work PC)

The same checkout and config as CT105, under `C:\casa-runner`. Windows has no
systemd, so a small supervisor does its job: `runner\windows\casa-runner.ps1`
starts node, starts it again whenever it exits (at once after an update's exit
42; otherwise after 5 s, doubling while it keeps dying within a minute, up to
5 min), runs `node src\deps.mjs ensure` before each start (node_modules must
be a junction to a complete install of the current lockfile; see
"Dependencies"), and stops any runner left over from before it
started. A Task Scheduler task runs it at logon.

**Install** (PowerShell, as Devon, not elevated):

```
git clone https://github.com/devswartz/Casa C:\casa-runner
cd C:\casa-runner\runner; node src\deps.mjs ensure
# secret and config as for CT105, e.g. C:\Users\Devon\.config\casa-runner\config.jsonc
powershell -NoProfile -ExecutionPolicy Bypass -File C:\casa-runner\runner\windows\install-task.ps1 -Config C:\Users\Devon\.config\casa-runner\config.jsonc -Start
```

`install-task.ps1` (re)registers the task `casa-runner-supervisor`: at logon,
hidden (`conhost.exe --headless powershell.exe -WindowStyle Hidden …`, see
"Never in Windows Terminal" below), **Devon's own rights** (Interactive, Limited, never SYSTEM, so `R:`
and his credentials work), no execution time limit (`PT0S`), restarted by Task
Scheduler if the supervisor itself dies (999 times, every minute), one
instance. Running it again replaces the task.

**Restart after an outside kill.** The task has a second trigger that launches
it every 5 minutes (for 3650 days: a literal "indefinite" is rejected on some
Windows/PowerShell 5.1 builds). Task Scheduler's own restart settings do not
fire when the supervisor's powershell is killed from outside (`LastTaskResult`
`0xC000013A`), which left homepc's runner down from 2026-12-02 16:22 until a
manual start on 2026-12-03 16:19. While a supervisor is alive the extra
launches do nothing (`MultipleInstances IgnoreNew`, plus the supervisor's mutex).
This only restarts our own runner; it does not hide from or get around
endpoint security. If a PC's security keeps killing the runner, that is a block
to report, not something to work around.

**Never in Windows Terminal.** Windows 11 hands every new console to the
default terminal app, which is Windows Terminal unless set otherwise, even for
a hidden `powershell.exe` that Task Scheduler starts. The supervisor then ran
as a tab in whatever Terminal window was open, and closing that window killed
it and the runner (`0xC000013A`, with no `[runner] stopping` line: Work PC
2026-12-03 14:43 and 2026-12-04 07:01). The task therefore starts
`conhost.exe --headless powershell.exe …`: conhost hosts that console itself,
with no window, and never hands it to Windows Terminal. A PC registered before
this change needs `install-task.ps1` run again.

**Stopping the task stops the runner.** `Stop-ScheduledTask` ends only that
conhost; on its own the supervisor and node lived on, on the old code (Work PC
2026-12-04). So the supervisor watches the conhost it started under (every
5 s, pid and start time) and, once it is gone, stops its node and exits:
`supervisor: its console host (conhost pid N) ended: the task was stopped`.
`Stop-ScheduledTask` then `Start-ScheduledTask` is a clean restart again (allow
5 s between them). Unless the task is disabled, the 5-minute trigger starts it
again.

**Nothing changes on a PC until Devon re-runs the installer on it** (homepc and
the Work PC), as himself, not elevated:

```
powershell -NoProfile -ExecutionPolicy Bypass -File C:\casa-runner\runner\windows\install-task.ps1 -Config C:\Users\Devon\.config\casa-runner\config.jsonc
```

(`git -C C:\casa-runner pull` first so the new script is there; adjust the
paths to that PC. With no `-Config` it reads the one from the running runner.
It prints `triggers: 2 (1 repeating, every PT5M ...)`; a warning means the
repeating trigger is missing. Add `-Start` only if the runner is not running:
starting stops the old runner.) Any older task that started the
runner is removed, or only disabled while it is still running. `-Start`
starts the new task now.

**Update**: casa's Update button, as on CT105. The runner exits 42 and the
supervisor starts the new code. By hand: `git -C C:\casa-runner pull`, then
`Stop-ScheduledTask casa-runner-supervisor; Start-ScheduledTask casa-runner-supervisor`.
The supervisor brings the dependencies up to date itself (`deps.mjs ensure`),
and stops the old node at its start. **The first update of a runner that predates `update1`**
is a one-off: [windows/BOOTSTRAP.md](windows/BOOTSTRAP.md).

**Logs**: `%LOCALAPPDATA%\casa-runner\runner.log` (the runner's output and
the supervisor's own lines, including a `supervisor: heartbeat` line every
minute, and at each start the previous supervisor's last heartbeat plus the
task's last result, so time of death is pinned to within a minute), rotated at 5 MB into `runner.log.1` … `.5`.
Every in-process exit leaves `[runner] process exit: code N` (src/crash.mjs;
an uncaught error first leaves `FATAL …` with its stack), a `[runner] memory:`
line comes every 10 minutes (a `WARNING` near the heap limit), and a fatal V8
error writes a diagnostic report beside the log. After a non-zero exit the
supervisor logs the runner's last 40 stderr lines and, when node did not log
its own exit, says it was **ended from outside** (TerminateProcess: on Windows
`taskkill /F` and a Node/libuv `process.kill()` both leave exit code 1).
`Get-Content $env:LOCALAPPDATA\casa-runner\runner.log -Tail 50 -Wait` follows
it. The bootstrap's switch-over writes `switch-over.log` beside it.

**Keep-awake** (`src/awake.mjs`): while anything on this runner is working,
and for 2 min after, the runner holds the PC out of idle sleep through one hidden `powershell` child calling
`SetThreadExecutionState(ES_CONTINUOUS | ES_SYSTEM_REQUIRED)`. No admin, and
the display may still sleep. The runner ends the child to release. Each
transition is one `keep-awake:` line in the log; `powercfg /requests` shows
the hold under SYSTEM while it is on. Other platforms do nothing.

**Across a restart** (2026-12-26: homepc slept 2 s after an update's restart
began, twice, 15 sessions down for 18 min each: the runner released on its way
out and the 30 min idle timer had long run out). The same child outlives the
runner: when the runner ends without releasing (update, restart, crash, kill,
task restart) the child holds for 5 min more (`LINGER_MS`) and exits by
itself. The new runner takes its own hold at start (a manager) or when it
resumes its workers (15 s later), so the two overlap; if no runner comes back
the PC may sleep after the 5 min. The startup cleanup does not touch the
child (it is `powershell`, not a `node … main.mjs`). It is started through a
short-lived `cmd /c start /b` (one more process start per
hold): Node's job object kills node's own children with it. An
update in progress also counts as working.

**By hand**, for a gap no runner covers: `node src/awake.mjs hold 20` (minutes,
default 15, max 120) holds the PC and returns once Windows accepted it. Two
uses, both from a casa session on that PC:

- the first update ONTO this fix: the code that restarts is still the old one,
  which releases early. The file needs nothing else, so take it from git:
  `git fetch origin && git show origin/main:runner/src/awake.mjs > "$TEMP/hold.mjs" && node "$TEMP/hold.mjs" hold 30`
  (Git Bash), check it printed `holding this PC awake`, then update.
- a PC that cannot be woken remotely (Work PC): once asleep it stays down until
  someone is at it, so hold it for longer than 5 min before a risky update.

What counts as working (2026-12-18, `sessionWork` and `JobWatch`). homepc slept
16:38-17:38 under a Game Design worker whose turn had *ended* while its Godot
test suite ran as a background task (`run_in_background` Bash plus a Monitor):
the session was `idle`, so only the 2 min grace stood between it and sleep.
Now the PC is held, with **no time limit**, while any session here has:

- a turn in progress (starting/running), including one long tool call with no
  output at all (a 3 h headless test run is fine);
- a question or approval waiting for an answer;
- background tasks it started still running (the SDK's
  `background_tasks_changed`; ambient watchers excluded), whether or not its
  turn has ended. A worker whose team node is put away (reported done/failed/
  blocked, stopped, merged, archived) does not hold for leftovers;
- or this PC has a **harness or ComfyUI job** running or queued (config
  `keepAwakeJobs`, default `true`). The runner polls its own machine every
  30 s: harnessd `GET /v1/lock` (GPU/CPU holders including casa imagegen
  leases, and waiters) and `GET /v1/jobs` (state `queued`, `waiting_gpu` or
  `running`), and ComfyUI `GET /queue` (running or pending prompts, which also
  covers a job from Devon's own browser tab). A daemon that is not running or
  not installed holds nothing (its jobs die with it); any other failure (a
  timeout, an HTTP error) keeps what that service last said, and each new
  error is logged once.

A hung turn is never cut off by time alone. The only exception is a turn that
is **clearly dead**: running, no tool call in flight, no background task, and
nothing at all from Claude Code (not even a stream event) for
`keepAwakeStallMinutes` (default 30; 0 = never). It stops holding the PC, and
the session gets a note ("This turn looks stuck … no longer keeps Home PC
awake. Interrupt it or send a message.") plus a `WARNING keep-awake:` log
line; any later sign of life holds again. Long holds stay visible instead: the
log repeats `keep-awake: still holding the PC awake (N h): <what>` every hour,
and a session that has held the PC for 4 h gets a note ("Still keeping Home
PC awake after 4 h (…). Expected for a long job; if it is stuck, stop it."),
again every 4 h. Each acquire line names what holds it (e.g. `worker
0c75ca26: 2 background tasks still running`).

Managers (config `keepAwakeManagers`, default `true`; 2026-12-18): the hold is
also kept, with no 2 min limit, while any manager session (a top session with
role manager, no parent) is open or resumable on this runner: its team node is
not archived and not stopped/rotated/done/failed/merged. A sleeping PC made
the Game Design manager read offline in the Claude page. It is re-checked on
every status change and each minute, so archiving the last manager starts the
2 min grace. Exiting the runner (or a crash) lets it go 5 min later, as above. Set
`"keepAwakeManagers": false` to hold only while working (above). The Claude page
tells the two apart: a machine casa can wake reads "PC asleep" (a message sent
wakes it); otherwise "Runner offline"; a wake that found the PC up with no
runner says "Runner not running".

## Remote update (feature `update1`)

The hello carries `code: {commit, short, branch, date, dirty, dirtyFiles}`
(`git` in the runner's own checkout; dirty = a tracked file differs) and
`updating` (the id of an update in flight, so a dropped link is not mistaken
for a restart). casa compares `commit` with its own build: `scripts/deploy.sh`
passes the commit it pulled and the 500 before it to the image, which writes
`/app/build-info.json` (`src/build-info.ts` explains why the image and not a
checkout). The page shows "up to date", "N commits behind", "newer than casa's
build", or "not on main".

`POST /api/v1/claude/runners/:runner/update {force?}` (admin, audited) sends
op `self_update {force?}`. The runner answers at once:

- **Refused** (an error) if its checkout is dirty, not on `main`, or not a
  checkout, or if an update is already running.
- **Refused** with `busy: N sessions mid-turn on <machine>, try again shortly`
  if any session is starting, running or waiting — with or without `force`.
  An update never interrupts a turn (2026-12-02: a forced update cut off a
  manager's reply to a message Devon had sent 4 s earlier). casa returns 409
  `runner_busy` with those words.
- `{started: false, refused: "live", live: [...]}` if any session, manager or
  worker is open but idle. casa returns 409 `sessions_live` with their titles,
  and the confirm offers **Update anyway** (`force: true`), which closes those
  idle sessions; they can be resumed afterwards. The mid-turn check, marking
  the update and closing the idle sessions are one synchronous step (no await
  between them), so a message cannot slip in between check and act. While the
  update runs, `start` and `send` (even into a live session) answer
  `runner_updating: …`, which casa treats as retryable: it holds the message
  and delivers it at the next hello. The link's outbox is drained (acked by
  casa) before the tree changes and before the exit.
- `{started: true, id, from}`. Then: `git fetch origin main`; origin/main's
  `package.json` and `package-lock.json` read out of git (`git show`) and
  installed into a NEW directory beside the live one, or an existing install
  of the same lockfile reused (no npm at all); `node_modules` pointed at it
  (see "Dependencies"); `git merge --ff-only <origin/main's sha>`;
  `node --check src/main.mjs`; and a smoke run of the NEW code that imports
  every module and the three dependencies and parses the live config. Each
  step is an ephemeral `update` frame (`{id, state, step, text, from, to}`)
  that casa shows on the machine's card.
- **Any failure** leaves the machine as it was. A failed `npm ci` has changed
  nothing (no merge yet; the live `node_modules` is never touched): "Nothing
  changed". A later failure points `node_modules` back at the old install
  and resets the checkout to the old commit: "Rolled back". Either way the
  runner then checks that the old code's dependencies all import and says
  so ("node_modules checked: … import"); the runner stays up on the code it
  has in memory, and casa shows "Update failed: … Still on <old>". The error
  starts with one summary line, then npm's own last lines (as many as fit
  casa's 1500 characters); runner.log gets the summary and npm's last 40
  lines, written straight to the supervisor's log file (`CASA_RUNNER_LOG`) as
  well, because npm keeps only its last ten debug logs. If the check finds a
  dependency missing, the update says `ROLLBACK FAILED: runner/node_modules is
  missing ws (ERR_MODULE_NOT_FOUND)…` with what to run, and casa's card says
  the checkout needs a hand before its next restart. A legacy plain
  `node_modules` directory that cannot be moved aside (a session's claude.exe
  runs from it) aborts the update before any change, saying so. **Success** sends
  `state: done` with `from → to`, and the process exits **42**. systemd, or
  the Windows supervisor, starts the new code, and its hello confirms the new
  commit. While an update runs, the runner refuses new sessions and usage
  probes.

### Rollback guard for an unattended update (`src/guard.mjs`, Windows)

The updater undoes a failure only BEFORE the restart. After exit 42 the
supervisor starts whatever is on disk, for ever: new code that crashes at
startup, hangs, or is never accepted by casa leaves the PC out of reach until
somebody sits at it. For a PC nobody can get to, arm this by hand from a
session on it (Git Bash), end the turn, then send the update:

```
cd /c/casa-runner/runner
node src/guard.mjs arm            # [--minutes 10] [--expire 60] [--dir <runner folder>] [--log <runner.log>]
node src/guard.mjs status         # or: disarm
```

**The first time**, when the code on that PC does not have it yet, run it from
a copy taken out of git (outside every worktree; Node builtins only):

```
cd /c/casa-runner && git fetch origin && mkdir -p "$TEMP/casa-guard" &&
git archive origin/main runner/src | tar -x -C "$TEMP/casa-guard" &&
node "$TEMP/casa-guard/runner/src/guard.mjs" arm
```

`arm` must print `ARMED`; anything else is `NOT ARMED: <why>` and nothing is
running. It first makes the same checks on the present runner that it will use
on the new one (runner.log says connected, the process is found, its TCP
connection to casa is seen, casa answers), once from the session and once from
the guard's own process, and refuses if one fails (allow 2 min). It keeps a
copy of the present install in `runner/.deps-guard` (some hundred MB, deleted
at the end), because the new code deletes old installs when it starts.

The guard is one hidden process that outlives the session and holds the PC
awake (`awake.mjs`). It looks every 10 s, and ends in one of these ways:

| What it sees | What it does |
|---|---|
| A runner started after the checkout moved logged `connected to casa` (written on casa's `welcome`, so accepted), alive, connected 2 min without a break | `healthy`: exits, changes nothing |
| `--minutes` after the checkout moved: not connected, and casa answers this PC | saves local edits (`guard.diff`), `git reset --hard` to the armed commit, its `node_modules` back, ends the new runner if one runs; the supervisor starts the old code. Waits up to 15 min for it to connect and logs that |
| casa does not answer this PC | waits: that is not the new code's fault. At least 2 min more once it answers |
| runner.log unreadable, silent, or about another process | asks the process list: the runner has a connection to casa, or the list cannot be read: does nothing. No runner, or one without a connection, for 1 min: rolls back |
| No verdict 2 h after the deadline (also: the checkout cannot be read) | `gave up`: changes nothing |
| No update within `--expire`, or `disarm` | exits, changes nothing |

It ends only a `node.exe` that runs this checkout's `src\main.mjs`, is a child
of this checkout's `casa-runner.ps1`, and started before the checkout was put
back. Windows reuses pids, so the runner must also be no older than that
powershell; if either start time is unknown it ends nothing, tries again for
2 h, and says so in the log. It never ends a process tree. It rolls back once,
and is then gone: do not send the same update again before it is fixed and the
guard is armed anew. It logs to `%LOCALAPPDATA%\casa-runner\guard.log`.

**What it does not cover**: a reboot, sign-out or kill of the guard ends it
(`status` says so); a supervisor that is itself dead is Task Scheduler's to
restart (every 5 min); a runner that connects but works badly counts as
healthy; files the newer runner wrote outside the checkout stay as they are.

**Endpoint security** may object to: a hidden, detached node process; a hidden
PowerShell with an encoded command that calls a Windows API (the awake
helper); listing processes and TCP connections; copying `claude.exe` inside
`runner/`; one process ending another. These are ordinary calls and nothing is
disguised. If one is blocked, `arm` refuses or the log says so: report it, do
not work around it.

## Dependencies: installs beside the live one, `node_modules` a junction

**Never run `npm ci` inside a runner's `runner/`.** On 2026-12-09 the Work PC's
update ran `npm ci` in `C:\casa-runner\runner` while the runner ran; npm
emptied most of `node_modules`, then died on `EPERM` unlinking
`@anthropic-ai\claude-agent-sdk-win32-x64\claude.exe`, which every live
session is running. The rollback's `npm ci` failed the same way, leaving `ws`
gone and a runner that would crash at its next restart. Renaming a directory
that holds a running `.exe` fails on NTFS too, so "install then rename into
place" is no answer either. `npm ci` through a link also empties the link's
target, so it must not run there either.

`src/deps.mjs` (node builtins only, so it works with `node_modules` broken):

- `runner/.deps/<lockhash>-<id>/` holds one complete install per lockfile:
  `package.json` and `package-lock.json` copied in, `npm ci --omit=dev` run
  THERE (a fresh directory nothing runs from, so nothing can lock it), every
  dependency import-checked, and only then marked done (`.casa-deps.json`). A
  failed build is removed and never reused. The lockfile hash ignores CRLF.
- `runner/node_modules` is a **directory junction** on Windows (no admin
  rights needed), a relative symlink on Linux, pointing at
  `.deps/<…>/node_modules`. Node resolves `ws` through it and then works from
  the real path inside the complete install (the layout pnpm uses on Windows).
  Switching installs repoints the link (Linux: an atomic rename; Windows:
  remove the junction, make the new one). Removing a junction never touches its
  target, so a claude.exe still running from the old install keeps running.
- At every start the runner deletes installs other than the linked one, and
  old legacy directories, best-effort: anything still held stays for the next
  start. An unmarked install younger than an hour may be a build in progress
  and is left.
- **Legacy layout** (a plain `node_modules` directory, as `npm ci` makes): it
  is moved aside to `node_modules.legacy-<id>` the first time an install is
  pointed at, by an update or by the supervisor at a restart (nothing holds it
  then). If it cannot be moved, nothing is changed and the reason is said.

CLI, from `runner/`: `node src/deps.mjs ensure` (make `node_modules` a link to
a complete install of the current lockfile; reuse when it already is; then
clean up), `repair` (always build fresh and relink; see below), `gc`,
`check` (do all dependencies import from here?). `runner/.gitignore` ignores
`node_modules`, `.deps/` and the legacy directories.

**Repair on Windows**, while the runner and its sessions keep running:
`powershell -NoProfile -ExecutionPolicy Bypass -File C:\casa-runner\runner\windows\repair-node-modules.ps1`.
It lists the claude.exe processes running from `runner\`, then runs
`deps.mjs repair`: a fresh install in `.deps\`, then
- `node_modules` already a junction: repointed;
- `node_modules` a plain directory nothing runs from: renamed aside, junction
  made;
- a plain directory a session's claude.exe runs from (cannot be renamed): it is
  filled in from the new install package by package: each package that can be
  moved aside becomes a junction into the install (this restores a missing
  `ws`); the package holding the running claude.exe stays, and the output says
  so and whether its version matches the lockfile. The supervisor converts the
  directory to a junction at the next restart.
It ends by checking every dependency imports and exits 1 naming what is still
missing. It stops nothing. On Linux the same is `node src/deps.mjs repair`.

## Update when idle: pause, then update (feature `pause1`)

The default **Update when idle** on casa's Machines card. A drain refuses all
new work and can wait for hours on a busy team; a pause refuses nothing and is
bounded:

`POST /api/v1/claude/runners/:runner/pause {on?: true|false, update?: true, minutes?: 10}`
(admin, audited; agents add `"from": "agent", "as": "<name>"`; `minutes` 1-120,
default 10; `update: false` is 400 `bad_update`) sends op
`pause {on, update: true, minutes, by}`. A runner without `pause1` gets the
drain instead (the reply says `fallback: "drain"`).

- **Refused at once** (nothing changes) when the update would be: a dirty
  checkout or one not on `main` ("pause not started: the update would be
  refused: …"), or a drain is on (and a drain is refused while a pause is on).
  A second pause while one runs answers `{already: true}` with the first.
- **Notice.** Every session mid-turn (phone sessions, top managers,
  sub-managers, workers) gets a queued message on its stream (`k: 'user', by:
  'runner'`): "[runner update] The runner updates in ~N min. Commit and push
  your work-in-progress, write down your state, and end your turn when you
  reach a safe point. You will be resumed automatically afterwards." It is an
  ordinary pushed message: the model reads it at its next tool result; nothing
  is interrupted. A session that starts a turn during the pause is told once
  too; one that did not exist when the pause began (a new worker, a new chat)
  is **young** and told instead to start its task and commit as it goes. An
  idle session is not messaged (that would start a turn).
- **Nothing refused.** `start`, `start_worker`, sends, resumes and team nudges
  all go on. A worker's turn end is **held** (`Team` `updateHold`): it is not
  nudged for a missing report, not failed for an interrupted turn, and not
  marked done when its session closes; it stays `working` with detail
  "paused for runner update". A worker that reports is finished as usual.
- **The update** runs at the FIRST moment no session is mid-turn (the drain's
  predicate and its synchronous check-then-`self_update {force}`, on every
  status event plus a 2 s poll), or at the **deadline**. Its first `update`
  frame says why: "Pause: no session was mid-turn after N min; updating now"
  or "Pause: the 10-min deadline passed with N sessions mid-turn; stopping
  them at a safe point and updating now". At the deadline, once the update's
  check has passed, each session still mid-turn is **stopped at a safe
  point**: its running tool call may finish (the session tracks tool_use ids
  until their tool_result) for up to 30 s, then the turn is ended with the
  SDK's `interrupt()`; a note on its stream says so. What it had queued is
  kept. The update's own drain then closes it, and the update proceeds as
  usual (frames, rollback, exit 42).
- **After the restart.** Just before exit 42 every active worker is marked
  `updateRestart {at, reason}` (any `self_update` that restarts does this; a
  pause's reason is "paused for runner update"). `Team.resumeLost` resumes it
  with a `[runner update]` message, and its manager's `[team]` line reads
  "runner updated; resumed (paused for runner update)". These resumes do
  **not** count toward the 3-per-24 h crash cap; they have their own
  allowance (`UPDATE_RESUME_CAP`, 8 per 24 h). A top manager or phone session
  stopped at the deadline is recorded in `team-state-paused.json` (beside the
  team state) and resumed once by the next process (`resumePaused`), told why,
  with the same checks as an auto-resume. Managers that simply went idle are
  closed and resume on their next message, as with any update.
- **Woken while the update runs** (any update, from its start to the exit).
  No session starts, and nothing is lost or thrown. News for a manager at any
  level waits in its inbox, which is part of `team-state.json` (`inbox`,
  `notices`). A start of a worker or sub-manager (`start_worker`,
  `message_worker` to a closed one, a rotation) is kept on its node (`held`)
  and the caller is told so; a top manager's is kept in
  `team-state-held.json`. The next process delivers all of it once, after the
  lost-worker sweep; an update that ends without a restart delivers it at
  once. A worker held before its first start is started with its brief, not
  resumed. A wake that cannot start its session for another reason keeps the
  news, says so once on the manager's stream and tries again every minute.
- **No restart after all** (cancelled, the update refused at the idle moment,
  already up to date, failed and rolled back): whoever was told, held or
  stopped is told to carry on ("[runner update] The runner update was
  cancelled. Carry on …"). A refusal also turns the pause off with
  `{on: false, error}` in the hello's `pause` and a `pause` frame, and an
  `update` frame with `state: failed` ("Pause ended: the update was refused: …").
- **`on: false`** cancels. **Nothing is persisted** but the deadline stop
  record: the pause lives in the runner's memory. The kill guard and team
  limits are unaffected.

The hello's `pause` is `{on, update, since, deadline, minutes, by, waiting,
sessions, told}` (`waiting`: sessions still mid-turn, listed up to 20) or
null; `pause` frames carry the same whenever the mid-turn set changes. casa's
Machines card shows "Pausing: N sessions finishing, update at HH:MM at the
latest" with **Cancel** (confirmed inline), and offers **Update when idle**
(pause) and **Drain (strict)** beside Update.

```
bash /home/agent/casa-work-jobs/casa-api.sh POST /api/v1/claude/runners/workpc/pause \
  '{"update":true,"minutes":10,"from":"agent","as":"casa-manager"}'
bash /home/agent/casa-work-jobs/casa-api.sh POST /api/v1/claude/runners/workpc/pause '{"on":false}'
```

## Drain (strict), then update (feature `drain1`)

Still available as **Drain (strict)** on the card (and the Update when idle of
a runner without `pause1`).

A plain update refuses (or, with Update anyway, holds every message) while
any session is mid-turn. A busy team (workpc's Notivelo team) is almost never
idle all at once, so its runner never got updated. A **drain** winds the
machine down instead:

`POST /api/v1/claude/runners/:runner/drain {on?: true|false, update?: true}`
(admin, audited; agents add `"from": "agent", "as": "<name>"`) sends op
`drain {on, update?, by}`. While a drain is on:

- **Refused** with `runner_draining: …`: op `start` (a new top-level session)
  and a manager's `start_worker` (the manager reads the words verbatim). casa
  answers a new chat on that machine 409 `runner_draining` without sending
  it; it is NOT held, because a drain can outlast the 30-minute queue.
- **Carry on as usual**: messages into existing sessions (even mid-turn),
  resumes of a closed session, team nudges to a manager, auto-resume, Hand
  off. Running turns finish, and no new workers start, so the team winds down
  by itself.
- **With `update: true`**, the checkout is checked first (dirty, not on
  `main`: refused at once, "drain not started: …"). Then, at the FIRST moment
  no session is starting, running or waiting (the same predicate as the
  update's busy check), the runner calls `self_update {force: true}` in the
  same synchronous step as the check: on every session status event, plus a
  2 s poll as a safety net. The idle open sessions are closed (resumable, as
  with Update anyway) and `updating` is set before any message can arrive;
  from there it is the ordinary update (frames, rollback, exit 42). Its first
  `update` frame says "Drain: no session was mid-turn after N min; updating
  now". If nothing is mid-turn when the drain is asked for, the update starts
  in that same request and the reply carries it (`{drain: null, update}`).
- **A refused update** at the idle moment (the checkout became dirty, ...)
  turns the drain OFF, logs it, sends an `update` frame with `state: failed`
  ("Drain ended: the update was refused: …") and leaves `{on: false, error}`
  in the hello's `drain` and a `drain` frame, so casa's card says so.
- **`on: false`** cancels: new sessions and workers start again, no update.

The hello's `drain` is `{on, update, since, by, waiting, sessions}` (waiting
= sessions still mid-turn, listed up to 20) or null; `drain` frames carry the
same whenever the mid-turn set changes. casa's Machines card shows "Draining:
waiting for N sessions to finish a turn; will update then" with **Cancel**
(confirmed inline in the card), and **Update when idle** beside Update.

**Nothing is persisted.** The drain lives in the runner's memory: a restart
(including the update it triggers, or any update started meanwhile) clears it.

```
bash /home/agent/casa-work-jobs/casa-api.sh POST /api/v1/claude/runners/workpc/drain \
  '{"update":true,"from":"agent","as":"casa-manager"}'
bash /home/agent/casa-work-jobs/casa-api.sh POST /api/v1/claude/runners/workpc/drain '{"on":false}'
```

## Live team limits per project (feature `limits1`)

`POST` or `PATCH /api/v1/claude/runners/:runner/projects/:project/limits`
with `{maxWorkers?, selfMax?, maxDepth?, budgetMinutes?, budgetUnits?}` (admin,
audited; agents add `from`/`as`) sends op `project_limits {name, limits}`.
Each value is a number in range (maxWorkers, selfMax 1–50 and maxDepth 1–6, whole;
budgetMinutes 1–2880; budgetUnits 10 000–200 000 000), or `null` to drop
that live value. Anything else is refused (casa 400 `bad_limits`, the runner
says the same reason) and nothing changes.

- Stored in their **own file**, `projectLimitsFile` (default
  `project-limits.json` beside the config), written atomically (temp file,
  fsync, rename). **config.jsonc is never touched.** A file that does not
  parse is logged at start, every set is refused until it is fixed or
  deleted, and it is never written over.
- Strength, lowest first: the runner's defaults, config `teamLimits`, the
  project's own `teamLimits` in config.jsonc, then these live ones.
- **Applied at once**: start_worker reads them at every call (the cap, depth
  and budgets of the next worker). A running manager's system prompt keeps
  the numbers it started with; `list_workers` shows the live cap.
- Kept across restarts (read at start).
- The hello's `project_limits` lists every project's `{name, config, live,
  effective}`; the reply and a `project_limits` frame carry it after a change.
  casa shows them in a manager's team page ("Defaults for …" → team limits on
  this machine) and the live worker cap on the Machines card's project chip.

```
bash /home/agent/casa-work-jobs/casa-api.sh PATCH /api/v1/claude/runners/workpc/projects/Notivelo/limits \
  '{"maxWorkers":8,"from":"agent","as":"casa-manager"}'
```

### Tiered worker cap (Devon, 2026-12-15; standard 10, at most 20 since 2026-12-22)

A team's worker cap has three tiers (`src/projects.mjs` `workerCaps`):

| Tier | Limit | Default | Who |
|---|---|---|---|
| Soft cap: a team's normal size | `maxWorkers` | 10 | not enforced; `start_worker` adds a warning past it |
| What a manager may use unasked | `selfMax` | 10 | the manager's own judgement |
| Heavy use, temporary | `approved {ceiling: 15\|20, until}` | none | **only Devon**, by answering the manager's request |

- **The hard cap** is `max(selfMax, maxWorkers)`, raised to `approved.ceiling`
  while an approval is unexpired. To **lower** the hard cap, set `selfMax`: a
  `maxWorkers` not set beside it comes down with it (`mergeLimits`), so an
  explicit `selfMax` of 8 stays 8. An explicit larger `maxWorkers` still wins.
- **Asking.** The top manager calls `request_more_workers {want: 15|20, why}`.
  It raises an `AskUserQuestion` on the manager's own stream, so casa shows a
  Needs-you card (and a push) with one button per choice: **Approve 15 for
  4 h / Approve 15 for 24 h / Approve 20 for 4 h / Approve 20 for 24 h / Deny**,
  and the tool waits for his answer. 24 h is the longest (`APPROVAL_HOURS`).
  Approve sets `approved {ceiling, until, at, why}` in the project's entry of `project-limits.json` (written
  atomically, kept across restarts, sent to casa as a `project_limits` frame);
  the manager gets `{approved, cap, until, note}`. Deny (or an interrupt)
  changes nothing and says so. Asking again renews it.
- **Nobody else can approve.** Sub-managers and workers do not have the tool
  (a sub-manager's prompt says to ask its manager), the method refuses a
  non-top caller, and a limits change (op `project_limits`, casa's PATCH) may
  only **drop** an approval (`{"approved": null}`), never set one. casa also
  refuses (403 `needs_devon`) an **agent's** limits change (`from: "agent"` or
  `as`) that sets `maxWorkers` or `selfMax` above 10; Devon's own change from
  the page is not limited.
- **It lapses by itself** at `until`: the next `start_worker` is checked
  against `selfMax` again (the refusal says when the approval ended). Workers
  already running above the cap carry on; only new starts wait.
- The hello's `project_limits` entries carry `approved` (`{ceiling, until,
  at}` while it holds, else `null`). casa shows it in the team page's limits
  panel ("Up to 15 workers until 14:31 (Devon approved)", beside the
  "Workers normally" and "Workers without asking" fields) and on the Machines
  card's project chip ("casa · 15 workers until 14:31"). `list_workers` shows
  `caps` with `soft`, `self_max`, `max_active` and `approved`.
- An approval of 10 or 12 stored before 2026-12-22 is still read (and holds
  until it lapses); neither is offered any more.
- **Sub-workers count.** The cap is per top manager's whole team: workers of a
  sub-manager, the sub-manager itself and workers on another machine included.
- **20 workers is heavy.** They load the machine (memory, CPU, a worktree each)
  and drain the Claude accounts' 5-hour and weekly allowances several times
  faster. Nothing throttles by worker count: the memory caps, the disk gate and
  the account limits apply as always and may refuse or pause work first.

## Adding a project live (feature `projects1`)

casa's **New project** (Claude page, Projects) and
`POST /api/v1/claude/runners/:runner/projects {name, path}` send op
`add_project {name, path}`. No restart: running sessions are not touched. The
runner:

- **checks** it: a name (trimmed, up to 60 characters, no `@`, unique on this
  runner case-insensitively), an absolute path to an existing folder under the
  runner user's home or one of config `projectRoots` (judged by its real path,
  so a symlink out does not count), not already a project, not inside the
  runner's own folders (worktrees, the config's folder), and, with teams on,
  not in a git repository that holds `worktreeRoot`;
- **writes** it into the config file by splicing ONE project into the
  `"projects"` array, never re-serialising. The array is found with a small
  JSONC tokenizer (`src/jsonc.mjs`: strings, `//` and block comments aware), so
  any layout works: one-line array, several per line, trailing commas,
  comments, tabs, CRLF (kept), a BOM, entries with extra keys. Every other
  byte stays as it was. The new project goes just before the first project that
  contains it, so `home` (`/home/agent`) stays last; otherwise it is appended.
  The edited text must parse to exactly the old config plus that project, or
  nothing is written. The old file is kept as `<config>.bak`; the new one is
  written to a temp file, fsynced and renamed over it. Only a file that does
  not parse at all (or has no `"projects"` array) is refused, with the reason.
  The runner's own config reader accepts the same JSONC (comments anywhere,
  trailing commas). The file is read fresh, so a hand edit since start-up is
  the base;
- **then** goes live: the reply is `{project, projects}`, a `projects
  {projects}` frame goes to a casa that welcomed `projects1`, and every later
  hello carries the list.

Any refusal is an error with the reason. The runner advertises `projects1`
only when it was started with a config path (always, via `main.mjs`).

casa's route (admin, audited; agents add `"from": "agent", "as": "<name>"`
and are audited under that name) answers 200 `{runner, project, projects}`;
400 `name_required` / `path_required`; 404 for an unknown runner; 409
`runner_offline`, `runner_needs_update` (the runner predates `projects1`;
nothing is sent) or `project_exists` (same name on that runner, any case);
502 `runner_error` with the runner's reason (no such folder, outside the
allowed roots, list not one per line, ...). From an agent on CT105:

```
bash /home/agent/casa-work-jobs/casa-api.sh POST /api/v1/claude/runners/ct105/projects \
  '{"name":"Garden","path":"/home/agent/garden","from":"agent","as":"casa-manager"}'
```

Screenshots of the page's flow: `tools/new-project/shots.mjs` (Playwright,
not part of `npm test`).

## On casa (CT117)

In `/opt/casa/.env`:

```
CASA_CLAUDE_RUNNERS=ct105:personal:<HASH>
```

More runners go in the same variable, comma-separated (`id:account:sha256`).
A machine with tokens for several accounts lists them joined by `+`, in any
order (there is no default account; the order means nothing):
`ct105:personal+work:<HASH>`. See "Several accounts" below.

### Waking a sleeping machine (`wake1`)

casa's Wake button wakes a machine from SLEEP (hibernate or shutdown only if
Wake-on-LAN is set up for them on a wired NIC: docs/ops/wake-homepc.md) with
a Wake-on-LAN magic packet. casa runs in Docker on another box, so an
always-on runner on the same LAN sends it (op `wake`, `src/wake.mjs`: node
dgram to the broadcast, 255.255.255.255 and the machine's address, UDP 9 and
7). casa also sends it itself (casa's `src/wol.ts`; from Docker only the
unicast can leave, so it is "unverified") and falls back through the relay
runners in order: every wake (button, wake_pc, auto-wake, image/harness
`wake: true`, the TV box) goes through casa's `ClaudeHub.sendMagic`, and when
nothing is sent the error names each relay and why. In `/opt/casa/.env`:

```
CASA_CLAUDE_WAKE=homepc:08B4D2EC4F28:192.168.12.255:192.168.12.122:ct105
CASA_CLAUDE_WAKE_DIRECT=1        # default; 0 = casa does not send it itself
```

`<runner>:<mac, 12 hex>:<broadcast>:<directed ip>:<relay runner>[+relay…]`,
comma separated (`…:ct105+lanbox` tries ct105, then lanbox). Bad entries are
logged and shown on Usage → Machines. **Update the relays' runners first**
(they must advertise `wake1`), then casa. docs/ops/wake-homepc.md "Relays"
has what leaves CT117 and how to make casa's own packet reliable.

Every casa-started manager and worker also has **`mcp__casa__wake_pc
{machine, wait_s?}`** (`src/wakepc.mjs`, casa's `src/wake-agent.ts`): the same
path as the button, then it waits (default 300 s) and answers *already up*,
*woke in N s* (timed steps), or *not reachable* with the reason. To give that
reason the waker also **probes** the machine (op `probe`, feature `probe1`):
a TCP handshake to 3389/445/135/5357/22 tells "the PC is awake, its runner is
not running" from "asleep or off" (docs/ops/wake-homepc.md). Without
`probe1` on the waker, wake_pc still works and says it could not tell.

A message sent or a chat started while the machine is offline is queued AND
wakes it automatically (audited as `<user> (auto)`; the same 10 s de-dupe as
the button; after a wake that did not come back, messages do not wake it
again for 3 min and the chat says until when). The chat says "Queued: waking Home PC…", and says plainly if it
did not come back.
In `/opt/casa/config/policy.yaml`, under `surfaces:`:

```
  claude:   { roles: [admin] }
```

`CASA_SIGNING_SECRET` must be set, as it already is for camera images, or
shown files and photos cannot be displayed. Push uses the existing APNs
configuration.

## Protocol

JSON frames over one WebSocket, each typed by `type`; an unknown type is
ignored on both sides. `hello` carries `v` (currently 1), and casa refuses
other versions by name. Runner to casa: `hello`, `ev` (durable, acked),
`file` (durable, acked), `scan` (durable, acked; see below), `delta` and `usage`
(ephemeral), `reply`. casa's `welcome` carries `features` (today `["scan1", "team1", "handoff1", "accounts1", "update1", "xproj1", "projects1"]`);
a runner sends a `scan` frame only to a casa that lists `scan1`, so either side
can be deployed first. Teams (`team1`, still protocol v1): the runner's hello
lists `features: ["team1"]` and casa offers manager mode only to a runner that
does; `start`/`send` for a top manager carry `team: {role, ask_deploy, models}`;
the runner sends a durable `spawn` frame (a worker, or a manager's rotation)
before any of that session's events, and only to a casa that welcomed with
`team1`. New event kinds: `team` (worker state and report), `wask` / `wanswer`
(a worker's question to its manager and the answer). Casa to
runner: `welcome`, `ack`, `reject`, `req` (`start`, `send`, `answer`,
`interrupt`, `mode`, `model`, `close`, `rename`, `upload`, `external_list`,
`external_read`, `takeover_check`, `stop_worker`, `team_settings`).

Retire (`retire1`, always in the runner's hello; casa uses it only when the
hello lists it, so either side can deploy first):
- `stop_manager {sid, why?}` is casa's Archive of a top manager. It stops the
  manager's active workers children-first without telling anyone, closes every
  open process in the tree, drops its wait and pending wake-ups, and marks the
  team `retired` (persisted in `team-state.json`). After that, `kick()` and
  `wake()` never resume it. `unretire {sid}` (Unarchive) clears the mark. So
  does casa resuming the manager with `send`.
- The `account` event carries `name`, the account the session actually runs on
  at every launch and resume, and `reason`, why it was picked when there was a
  choice ("work: its week resets in …"; null otherwise). casa moves the session's
  row to that account, keeps the reason on it, and notes a change on the
  session.
- `start` and `send` carry `from` (`devon`, `handoff`, `casa`). A top
  manager that gets Devon's words owes him a reply: until it writes text, a
  PreToolUse hook refuses EVERY tool call it makes ("Devon wrote to you and has
  had no reply. Write your reply to him now, as plain text, then continue.").
  A hook, because canUseTool is never consulted under bypassPermissions
  (verified against CLI 2.1.333 on 2026-12-01: the hook fired for an MCP tool
  and for `Read`, its deny won, and canUseTool was never called). Text the
  model wrote before it could have read him (mid-turn, before the next tool
  result) does not count. Sub-managers and workers are never gated. Without
  `from` (an older casa), everything but a slash command counts as his.
- There is no blocking wait. `wait_for_workers` returns a snapshot at once; a
  manager ends its turn after delegating and is woken by `[team]` messages
  (reports landing within 1.5 s of each other are one message). A manager
  closed after being idle is resumed by the wake; a retired one never is.
- `notify_devon {text, urgent?}` (top manager only) puts a `notify` event on
  its stream; casa pushes it and shows a Needs-you card until Devon opens the
  chat.

**Push policy** (casa `src/claude-push-policy.ts`; the runner sends no pushes,
it only emits events). Devon's phone is pushed ONLY when something needs him:
a pending approval/question/plan (`ask`), `notify_devon`, or a billing-guard
fault. A finished turn, a manager's reply, an error/limit stop, auto-resume
scheduling and a worker's report to its manager are NOT pushed (they stay as
unread/Needs badges and notes in the UI), unless the user turned on "Also
notify when a chat finishes" (`PUT /api/v1/claude/push-prefs {chat_done}`,
default off, per user).

Hand off (`handoff1`, still protocol v1; casa's `src/handoff.ts` drives it):
the runner always lists `handoff1` in its hello, and casa lists it in `welcome`.
New casa-to-runner ops: `git_state {cwd}` (repo, branch, upstream, unpushed
count, dirty files; credentials stripped from the remote URL), `handoff_save
{name, text}` (writes `<handoffDir>/<name>.md`, default `~/handoffs`, and never
overwrites), `transcript_digest {id, cwd}` (a terminal transcript as bounded
text, refused while live), and `handoff_team {sid, new_sid, content, team}` (a
top manager's team moves to a new session casa already recorded: workers
re-parented, locks and unread reports kept, the old manager closed). `start` and
`send` take `bare: true` for the tool-less handoff writer (SDK `tools: []`, no
MCP tools). Runner to casa: a durable `handoff_req {sid, note}`, which is
`rotate_self` asking casa for the procedure; it is sent only to a casa that
welcomed with `handoff1`, and an older casa still gets the original rotation.
`external_list` now takes `{owned, hidden, page: true, offset, limit}` and
returns `{sessions, total, offset, older}`: every transcript, paged, and
archived ids take no slot. Without `page` it returns a plain array for older
casas. A registry pid counts as live only if it is still Claude Code: on Linux
its `procStart` must match `/proc/<pid>/stat` and its cmdline must name claude.
Elsewhere a live pid fails closed.

Tool approvals are answered ONLY by `req answer`, which casa sends ONLY from
the phone's cookie-authenticated `POST …/answer`. No tool and no other session
has a path to it.

## Teams (manager/worker, feature `team1`)

Devon talks to one MANAGER per project; it does no hands-on work and
delegates to WORKERS, which are ordinary sessions of this runner (`src/team.mjs`,
git in `src/worktree.mjs`).

- **Manager:** built-in tools limited to `Read`, `Grep`, `Glob`,
  `AskUserQuestion` (the SDK `tools` option); its approvals stay on the phone.
  Orchestration tools on the in-process casa MCP server: `start_worker`,
  `list_workers`, `message_worker`, `wait_for_workers` (a snapshot; it never
  blocks), `get_result`, `stop_worker`, `merge_worker`, `compact_self`,
  `notify_devon` and `rotate_self` (both top manager
  only; `rotate_self` calls `Team.handOver()`, which asks casa to run the Hand off procedure.
  The team then moves with `Team.transfer()`). Its system prompt carries "ask before deploy" and the
  project's light/standard/heavy model tiers.
- **Compact tool output** (every turn re-reads every earlier tool result, so
  these sizes recur): `get_result` returns id, title, state, status, the
  summary capped at ~1500 chars (cut at a sentence or line end, with
  "… (N more chars: get_result detail:true)"), notes capped at 600, at most 25
  files and 10 commits (the rest counted), tests as one line of at most 200
  chars, branch and merged; no account, budget, cache or usage. `list_workers`
  gives `self` and `caps` as one line each, one line per account, and one line
  per active, blocked or unread worker (id, state, model, context, title, its
  question or latest line ≤ 120 chars); finished workers are counted in
  `hidden` (with the done-but-unmerged ones named). `all: true` lists every
  worker; `wait_for_workers` lists the same one-liners. `detail: true` on any
  of the three returns the previous full output unchanged. start_worker's
  overlap hints become one line (a count plus 3 examples) past three.
  Measured: a real get_result 20 KB+ -> 3.3 KB; list_workers for 8 active and
  30 finished workers 27.7 KB -> 2.4 KB.
- **start_worker is forgiving where the intent is plain**, and says what it
  did in `warnings`: no or empty `scope.paths` -> the whole tree (a
  sub-manager's worker: the sub-manager's own scope); an absolute path inside
  the project -> made relative; a glob -> its directory. Every refusal of a
  call carrying a task, including the reply-first gate's, keeps the call:
  `start_worker {"again":true}` retries it (fields given with it replace the
  kept ones; kept 30 minutes), so a long brief is not written twice. Refusal
  messages name the fix (the concurrency cap lists the active workers).
- **Workers** run in `bypassPermissions`. The billing guards are unchanged
  (same env builder, preflight and init gate; the init gate checks the mode is
  really bypass), and `settingSources` still loads `~/.claude`, so the guard
  hook fires (verified with a real worker on 2026-12-01). Disallowed:
  `PushNotification`, `SendMessage`, `ListAgents`, `RemoteTrigger`,
  `SendToProject*`, `Cron*`, `ScheduleWakeup`, `Enter/ExitWorktree`. No
  `show_user`. A worker's `AskUserQuestion` (or any approval) goes to its
  DIRECT parent as a `[team]` message and is answered with `message_worker`.
  It never enters the phone's approval table, and casa's `answer`, `send`,
  `mode`, `model`, `interrupt` and `close` refuse worker sessions. Workers get
  `report`, `ask_manager`, `update_manager` and `save_to_library` tools.
- **Isolation:** each worker in a git project gets a worktree and branch
  `casa/<id>-<slug>` under `worktreeRoot`. That defaults to `worktrees/`
  beside this config file, never inside a project; if it sits inside a
  project's repository, teams are turned off at start-up. Scope locks: a
  start whose `scope.paths` overlap a live worker's in the same repo starts
  anyway with a hint naming the other worker (any conflict shows at merge).
  Non-git projects get no worktree, and a warning.
- **Git time limits:** `git worktree add` gets 30 minutes; every other git
  command the runner runs for worktrees and merges gets 10. To change them
  without a restart, set `worktreeAddTimeoutSeconds` / `gitTimeoutSeconds` in
  this runner's config file (read again at each git call). Env
  `CASA_GIT_WORKTREE_TIMEOUT_MS` / `CASA_GIT_TIMEOUT_MS` (ms, read at start)
  win over the config. Past the limit, git and its children are killed, a
  half-made worktree and its new branch are removed, and the error names the
  limit and says whether anything was left behind.
- **Git LFS** (`"lfs"` on a project entry): a new worktree is a full checkout,
  and with git-lfs installed that downloads and writes every tracked binary.
  A project whose workers rarely need them can set `"lfs": "skip"`:
  `worktree add` then runs with `GIT_LFS_SKIP_SMUDGE=1`, LFS files are pointer
  files, and each worker's brief (and `warnings`) says so and how to fetch what
  it needs (`git lfs pull --include="<paths>"`). Nothing is pulled in the
  background. The default, `"full"`, leaves a project that needs its files as
  it was. Read again at each add: no restart.
- **Merge:** dry-run with `git merge-tree` first. It refuses, listing the
  files, on conflict, on a dirty target checkout, on a target on another
  branch, or on a worker with uncommitted files. Fast-forward when possible.
  Cleanup removes the worktree only if clean, and the branch only when it
  holds nothing unmerged (`discard` on `stop_worker` overrides). Nothing
  rewrites history. A kept worktree loses its build outputs (see "Disk
  hygiene" below).
- **Limits** (`teamLimits` in config): depth 2 below the top manager, 6 active
  workers per tree, 240 min and 12M usage units per worker (units: input 1,
  cache write 1.25, cache read 0.1, output 5, a relative weight only). A
  budget is not a kill switch (2026-12-10: 22 workers were cut off mid-tool by
  the usage budget and 18 by the time budget in ten days, each leaving
  uncommitted work and no report; Devon saw it as "workers hit a message limit
  and stop"). At 80 % of either budget (`BUDGET_WARN`) the worker gets a
  `[casa] budget:` message (plan your finish, tell your manager if it will not
  fit) and its manager an update, not woken. At 100 % the worker is told to
  commit and call `report` now, its row shows `budget used up: finishing …;
  stopped at HH:MM UTC`, and its manager is woken: it may raise the budget with
  `message_worker {id, text, budget: {minutes?, units?}}` (new totals, never
  lowered; the worker is told). The most a budget can be, at start or raised
  (`BUDGET_MAX`): 2880 min and 200M units for a sub-manager (role `manager`),
  1440 min and 100M units for a plain or deploy worker; a project default above
  its role's maximum is cut to it, and `message_worker` says so in its result
  (`budget: "capped: 2880 minutes is the most a manager can have (you asked for
  4320)"`). Only past the grace (`BUDGET_GRACE_MS` 15 min
  or `BUDGET_GRACE_UNITS` 15 % more units) is it stopped, and the manager is
  told, as before. A worker that reports in time simply finishes, a
  sub-manager too: its report reaches its manager and sets its state, and its
  budget no longer runs. Its workers still running are not stopped: the report
  names them, and from then on (`Team.managerOf`) their news and questions go
  to its manager, which may message, stop and merge them (into its own
  branch, their merge target from then on). The sub-manager is not woken for them; messaged again, it is working
  again and they are its own again. A sub-manager idle WITHOUT a report is
  waiting for its workers: still working, not nudged. A project entry may carry its
  own `"teamLimits": {maxWorkers, selfMax, maxDepth, budgetMinutes, budgetUnits}`
  (validated the same way; only the keys given override) for teams whose top
  manager is in that project: `{ "name": "Notivelo", "path": "…",
  "teamLimits": { "selfMax": 6 } }`. It is read from the config at start
  (not through the live add-project path, which writes only name and path) and
  is not sent to casa with the project list. To change a project's limits
  without editing the config or restarting, set them live (feature `limits1`,
  above): they override these and persist in `project-limits.json`.
- **State** persists in `team-state.json` beside the config. After a restart,
  in-flight workers (`working`/`asking`) are `lost`, with their branches kept,
  and 15 s after start-up each is decided once (`Team.resumeLost`): resumed
  in its own Claude session and worktree with a `[runner restart]` message
  telling it to continue its task (its remaining time budget re-armed), or
  left `lost` with the reason when that is not safe: its manager gone or
  archived, its working directory missing, its worktree unsafe (below), its
  budget used up, already resumed 3 times after restarts in 24 h (a restart
  the runner made for an update counts separately: 8 in 24 h; see "pause,
  then update"), the runner's
  preflight fault, its account at its limit (or waiting on the usage-limit
  auto-resume). Its direct manager hears about every one in a `[team]`
  update, resumed or not, with the reason.
- **Which branch is checked out does not matter.** A worker may check out
  any branch inside its OWN worktree (`casa/<id>-web`, `rewrite/core-catchup`),
  so auto-resume no longer compares it with the assigned branch. It is
  refused only for a real hazard, each said as the lost reason: the worktree
  is missing or not a git checkout; it is the project's main checkout (a
  plain checkout, not a linked worker worktree) or is no longer registered
  with its repository; a rebase, merge, cherry-pick, revert or bisect is in
  progress in it (a person must finish or abort it; nothing is resumed into
  a half-done operation); it is locked (`git worktree lock`); or another live
  worker or session is using the same path. The resume note (and the
  fresh-session brief, and Devon's Resume) then says where it is: "You are on
  branch X (your assigned branch was Y); continue from there at <sha>;
  clean" (or "N uncommitted file(s)"; a detached HEAD is said so). Top
  managers and phone sessions resumed by `resumePaused` have no worker
  worktree and are unaffected.
- **Lost workers (feature `lost1`).** The same start-up sweep also covers
  workers lost EARLIER (an older runner, an earlier crash) whose manager was
  never told. A worker whose last activity is over 24 h old is never resumed
  by itself: it is listed as "needs your decision". Each direct manager gets
  ONE `[team]` message listing its lost workers with age, reason and whether
  each was resumed; every worker is told once (`lostNotified`, persisted), so
  later starts say nothing new. Lost workers never count as active (the
  `maxWorkers` cap).
  - **A report wins.** `report` records the report at once but the state only
    follows at the turn end; a worker whose runner died in between used to
    come back `lost`. At load, a worker with a real (non-synthetic) report
    and state `working`/`asking`/`lost` becomes `done`/`blocked`/`failed`
    (this also repairs state files an older runner saved), and the sweep tells
    casa and its manager once.
  - **A resume that cannot open falls back.** A resume (message_worker, the
    sweep, Devon's Resume) that ends before the model says a word, with
    status `error` or fault `preflight_failed`/`preflight_unreadable`/`not_init`
    (the old conversation could not be opened, e.g. its transcript is under
    another account), continues as a NEW worker (`Team.continueFresh`) in the
    same worktree and branch. Its brief is the original task, the branch's
    commits, uncommitted files, last report or words, and the message it was
    being resumed with. The old one is `stopped` with `continuedAs`. The
    manager's tools follow the old id to the new one, and the manager is told
    ("RESUMED IN A FRESH SESSION"). Billing faults (API key, wrong
    credential, overage, mode mismatch) stay final. Every failure the manager
    hears carries the fault code and detail.
  - **Ops.** `lost_workers {project?, sweep?}` returns `{swept, lost}` (each:
    id, title, project, manager, branch, last_active, age_ms, reason,
    notified, auto_resume); `sweep: true` runs the sweep first.
    `resume_lost {sid}` is Devon's Resume. casa:
    `GET|POST /api/v1/claude/runners/<r>/lost-workers[?project=]` (POST
    sweeps) and `POST /api/v1/claude/sessions/<id>/resume-lost`. The Claude
    page's team list shows them in their own group, "Lost: needs resume",
    each with its reason and a Resume button.
- **Library:** every manager and worker (top, sub-manager, worker, deploy)
  also gets `save_to_library` (`src/library-save.mjs`), on any runner, plus
  `library_list`, `library_get`, `library_delete`, `library_share`,
  `library_revoke_share`. Phone sessions do not. See "Saving to the Library"
  and "Viewing and deleting" below.

### Workers on another machine (`start_worker {machine}`, feature `rworker1`)

Heavy jobs (ffmpeg, video/image renders, big builds) belong on the **Home
PC**, never on CT105's resources. A manager anywhere starts such a worker with

```
start_worker {"task": "...", "title": "Render", "machine": "homepc"}
```

(`machine` is a casa runner id or its machine name; leaving it out keeps the
old behaviour: the worker runs on the manager's own runner.)

- **Path:** the manager's runner sends a durable `remote_worker {sid, machine,
  args}` frame. casa (`ClaudeHub.remoteWorkerStart`) wakes the machine if it
  is asleep with the **same `wakeRunner`/`sendMagic` as the Wake button**
  (casa itself, then each relay in `CASA_CLAUDE_WAKE`), waits up to 5 min for
  its runner to connect, then checks it and calls its op
  `start_remote_worker`. The answer comes back as `remote_worker_result`.
  When casa takes longer than 12 min (`REMOTE_START_MS`), `start_worker`
  answers `pending`, and the outcome arrives later as a `[team]` note.
- **Waiting and retries:** casa waits for the start 5 min longer than the
  target's `git worktree add` limit (`worktree_add_ms` in its hello; 35 min by
  default). A runner with `rwonce1` never starts the same worker twice: a
  repeat of a running start joins it, and a repeat of a finished one (same casa
  request, or the same task while that worker is active) returns that worker.
  So casa asks again when the link drops mid-start, and when it says it does
  not know the outcome, `start_worker` with the same task is safe.
- **Refused, with the reason**, when the machine:
  - cannot be woken (no wake entry, or each relay's failure);
  - did not come up in time;
  - runs a runner without `rworker1` (update it first);
  - does not have the project registered. The error gives the exact call:
    `POST /api/v1/claude/runners/homepc/projects {"name":"<project>","path":"<its checkout there>"}`.
  - has no account with a usable token (a login is Devon's step).

  Refused starts are kept for `again: true` like any other.
- **Bookkeeping:**
  - On the target runner, a *proxy* of the manager (same sid, `proxyOf`) owns
    the worker, which runs in its own worktree and branch there.
  - On the manager's runner, a *mirror* node (`remoteOn`) shows it in
    `list_workers` as "on homepc". `message_worker` and `stop_worker` on the
    mirror go through casa (`remote_worker_op`). A message wakes the machine;
    a stop does not.
  - The worker's questions, reports and state come back as `remote_team`
    frames. casa holds them in memory while the manager's runner is offline
    and delivers them at its next hello; a casa restart in that window loses
    them, but the worker's state is still on its own runner.
  - After a hand off the worker's runner still knows the worker by the manager
    that started it. casa translates: news goes to the worker's manager now,
    and a message or stop is passed on as the session that started it.
  - Mirrors and proxies are never marked lost and never resumed.
- **Merging:** the branch lives in the other machine's clone, so the worker's
  brief tells it to push its branch (`git push -u origin HEAD`, never main or
  `--force`). `merge_worker` on a mirror refuses and gives the steps:
  `git fetch origin <branch>`, `git merge --ff-only FETCH_HEAD`, then delete
  the remote branch.
- **casa** accepts the worker's `spawn` under a parent on another runner only
  for a runner it asked to start one (table `claude_remote_parents`, so a
  restart during a slow start does not refuse it).
- Tests: `runner/test/remote-worker.test.mjs` (two runners joined by a fake
  casa) and `test/remote-worker.test.mjs` (casa with fake runners; no
  packet is sent).

## Disk hygiene: worktrees, janitor, disk guard (feature `disk1`)

Why: on 2026-12-09 the Work PC's C: drive reached 0 bytes free. Every
finished worker's worktree stayed on disk with GBs of Rust `target/`,
`node_modules` and .NET `bin/obj`, hundreds of GB across projects. Part of it
was a bug: on Windows `git worktree list` prints `C:/Users/...` while the
runner held `C:\Users\...`, so `Worktrees.cleanup` never found the worktree,
said it was removed, and left it (with "branch ... kept: checked out at ...").
`samePath` (src/worktree.mjs) compares them properly now. The rest is
`src/hygiene.mjs`. The rule throughout: **never lose work.**

**Release** (`releaseWorktree`), when a worker finishes (reports `done` or
`failed`; not `blocked`, which waits in its worktree for an answer), is
stopped, or is merged (after the existing cleanup):

- The worktree is **removed** (`git worktree move`, then `git worktree remove`,
  never `--force`; see "Partly removed" below) only
  when its HEAD is **pushed** (a remote-tracking branch contains it, as
  known locally; no fetch) **or merged** (an ancestor of the worker's target
  branch, the main checkout's branch, `main` or `master`) **and** it has no
  uncommitted or untracked non-ignored files, no merge/rebase/cherry-pick/
  revert/bisect in progress, and no `git worktree lock`. Its branch is then
  kept or deleted by the existing rule (deleted only when it holds nothing
  its target lacks).
- Otherwise the worktree is **kept** and only **build outputs git ignores**
  are deleted: the ignored directories `git clean -ndX` lists whose name is
  one of `target`, `node_modules`, `dist`, `build`, `.next`, `.nuxt`,
  `.svelte-kit`, `__pycache__`, `.venv`, `venv`, `.gradle`, `.turbo`,
  `.cache`, plus `bin` and `obj` only beside a `*.csproj`/`*.fsproj`/
  `*.vbproj`, and `.deps` only beside `src/deps.mjs` (a runner's dependency
  store; its `node_modules` link is left dangling, `node src/deps.mjs ensure`
  rebuilds it); each removed with `git clean -fdX -- <that path>` (ignored files
  only, literal pathspecs). Source, non-ignored files and other ignored files
  (`.env`, logs) are never touched, nor is the main checkout.
- The result is in the manager's `[team]` message: `reported done: ...
  [worktree released: freed 3.2 GB]` or `[worktree kept because unpushed:
  ...; build outputs cleaned: 1.4 GB]` (dirty: `kept because dirty: N
  uncommitted/untracked file(s)`). `stop_worker` and `merge_worker` return it
  as `disk` and in the stop detail / merge note. The runner log has a line per
  worktree. A report waits up to 2 min for it.
- A released worker's manager can still `message_worker` it: its worktree is
  put back at the same path (`Worktrees.restore`) and it resumes there. See
  "Release vs launch" below for the order of attempts.

**Partly removed** (homepc, 2026-12-29). Once `git worktree remove` starts
deleting it drops the registration even when a file cannot be deleted. What was
left stayed in the worktree's place, was reported as "worktree kept", and
blocked every resume. Now:

- `Worktrees.removeTree` first renames the worktree to the sibling
  `<id>.leftover-<commit>`. Refused (on Windows, a file in use): nothing was
  deleted, the worktree is kept whole and registered, and the janitor tries
  again. Files that cannot be deleted after that stay in the left-over folder,
  and the report says so: `worktree released: freed ... (not all of its files
  could be deleted, the rest is in ...)`.
- A resume that finds a folder git no longer knows in the worktree's place
  moves it to such a sibling (nothing is deleted), restores the worktree and
  tells the worker and its manager where the old files are. It fails with the
  reason if the folder cannot be moved or is locked.
- The janitor deletes a left-over folder, or a finished worker's remnant still
  in its old place, after the usual 30 min, once git finds nothing in it but
  ignored files and files as they are in its commit (`Worktrees.notInCommit`).
  One with anything else is kept for good and listed in `last.orphans`; the
  answer is remembered 24 h. At most 20 are compared per pass. One whose worker
  the runner no longer knows is left alone.

**Release vs launch** (Work PC, 2026-12-09). Worker 8a24158c's turn-end
hygiene was removing its worktree while `message_worker`'s resume launched
into it. Node's spawn reports a missing cwd as ENOENT, and the SDK words that
as "Claude Code native binary at ...claude.exe exists but failed to launch".
The fresh-session fallback then launched into the same missing folder.
Now:

- **One lock per worktree** (`WorktreeLocks` in `src/worktree.mjs`, keyed by
  path, shared by the team and the janitor). Turn-end hygiene, stop/merge
  cleanup, each janitor item, and the reaper at session end each run under
  it. So does every launch's preparation.
- **Launch intent.** A team node's session registers an intent synchronously
  when the runner creates it (`Team.prepareLaunch`). `message_worker` and
  `continueFresh` do the same before their first await. A release that gets
  the lock while any intent is held does nothing and logs `left alone: a
  session is starting in it`. A turn-end release also skips a worker that
  is no longer finished (its manager messaged it again) and a worktree
  another worker continues in. A launch waits for an in-flight release, then
  restores.
- **Before ANY team node's process spawns** (`message_worker`, a restart
  resume, Devon's Resume, an auto-resume, a pause resume, `continueFresh`),
  its worktree is checked. If it is valid and registered, the launch goes
  ahead at once (synchronously). If not, `Worktrees.restore` tries, in order:
  1. its local branch at the same path;
  2. `origin/<branch>` (fetched if not known locally), which recreates the
     local branch;
  3. a **fresh** branch of the same name from its merge target, then the main
     checkout's branch, then `main`/`master`.

  On case 3 the manager is told `its work is merged (branch X no longer
  exists here or on origin); continuing in a fresh worktree from main`, and
  the worker gets a `[casa]` note. A non-empty folder that is not a worktree
  is moved aside first, never deleted ("Partly removed" above). Failing all of these is a `worktree_missing` fault,
  `worktree missing and could not be restored: <every reason>`, with no
  launch. `message_worker` returns that as its error.
- **Janitor grace.** A worktree whose worker was messaged or resumed in the
  last 10 min (`GRACE_MS`; `touchedAt`, the resume attempt, or the lock's
  last intent) is never released, aggressive or not. Neither is one with a
  pending launch. Each item re-reads the team's nodes under its lock.
- **Launch failures in full.** A preflight that fails is tried once more
  after 2 s (`RETRY_MS`; not for "No conversation found", which is
  deterministic). The retry runs the preparation again, so a vanished
  worktree is put back. The fault detail (up to 4000 chars; whole in
  runner.log as `preflight failed (attempt N): ...`) keeps the SDK's message
  unclipped. It adds the error code and syscall, the process's exit code
  and stderr tail (workers: from the spawner; others: the SDK's `stderr`
  callback), and `cwd <path> exists|is MISSING`. With the cwd missing the
  detail starts `working directory missing: <cwd> does not exist, so Claude
  Code could not start in it`. The manager's `failed:` / fresh-session
  messages carry up to 2000 chars of it.

**Janitor** (`Janitor`), 2 min after start and then **hourly**: every directory
under `worktreeRoot/<project>/` that belongs to a FINISHED worker (`done`,
`failed`, `stopped`, `merged`, `lost` once its restart decision is made) gets
the release above. Skipped: a worker that is working, asking, blocked,
paused or about to be resumed; one with an open session; any worktree a live
session's cwd is inside; anything touched in the last 30 min (the worker's
last activity, its HEAD and HEAD reflog) unless the disk is low; and, even
when the disk is low, anything with a launch pending or messaged/resumed in
the last 10 min. So a finished worker whose branch is merged (or pushed) and
whose tree is clean is reaped about half an hour after it finished, not only
on `merge_worker`. A finished worker that is **dirty or unmerged is never
removed**: its worktree, source, uncommitted files, commits and branch stay;
only its build outputs (node_modules, target/, dist/, the runner's .deps/ …) go, once it has been
idle 6 h (or at once when the disk is low). An **orphan** (no team node) is
removed only when clean AND pushed/merged; a dirty or unmerged orphan is left
alone entirely (not even build-cleaned unless the disk is low) and listed in
`last.orphans` with the reason. Each pass also removes finished cleanup
workers' scratch dirs (`worktreeRoot/.cleanup/<id>`) and the runner's own
old temp entries in the OS temp dir: only names with the runner's prefixes
(`casa-init-`), owned by its user, untouched for 6 h; nobody else's files.
Each pass measures bytes per project; the hello's `worktrees` carries
`{mode, running, at, bytes, projects: [{project, worktrees, bytes}], top:
[{dir, project, bytes, sid, state, branch}] (5 biggest), last: {removed,
cleaned, kept, skipped, freed, would, errors, orphans: [{dir, why}], tmp}}`,
shown on casa's Machines card ("Disk").

**Running something in a worktree that is not yours** (or whose worker is
finished): lock it, `git worktree lock --reason "gate run" <dir>`, and
`git worktree unlock <dir>` afterwards. A locked worktree is left alone by the
janitor (low disk included) and by the release on finish, stop and merge:
nothing in it is killed for being there, cleaned or removed. Only the
worker's own process tree still ends with the worker. The pass's log line and
`last.locked` (`[{dir, project, why}]`) name it with the reason.

Without a lock the janitor kills only what it can show is the finished
worker's own: its process tree, and what has run in the folder since before
the worker ended (`ended` on the node). Any other process there (in an orphan:
any at all) means the worktree is in use, and it is skipped with that process
named. It does not depend on following parents to a live session, which breaks
on Windows when a Git Bash in between has exited. What the start time cannot
tell: another session's process that was already running there when the
folder's own worker finished. That needs the lock. macOS lists carry no start
times, so a leftover there is skipped, not killed.

**Disk guard** (`DiskGuard`): free space on the volume(s) holding
`worktreeRoot` and the config directory, measured at start (before the link
comes up) and every 5 min, with `fs.statfs`, falling back to PowerShell
`DriveInfo` on Windows and `df -Pk` elsewhere. The hello's `disk` and `disk`
frames carry `{state: ok|low|critical|unknown, volumes: [{volume, free,
total, need, state, error}], refusal, warning}`.

- Below the floor (`need`, default **max(20 GB, 8% of the volume)**) new
  sessions (`start`) and new workers (`start_worker`) are refused with
  `disk low: 12.0 GB free on C:, need 40.0 GB; clean worktrees (...)`,
  which the manager reads verbatim; running sessions, sends and resumes carry
  on. The janitor runs at once in aggressive mode (recent worktrees included;
  at most every 15 min).
- Below `criticalFreeGB` (default 5) every top manager with an open session
  gets one `[team] Disk CRITICAL on <machine>: ...` note (again only after it
  recovers and drops back).
- A failed measurement is never a silent pass: `state: unknown`, a `WARNING`
  log line, the hello's `warning`, a warning note on a new session and in
  `start_worker`'s `warnings`, and a red line on the card. Starts are not
  refused on an unmeasured disk.

- **Cleanup workers** are exempt from the floor: `start_worker
  {"purpose":"cleanup","task":"..."}` starts a plain worker in a scratch dir
  (`worktreeRoot/.cleanup/<id>`) with NO worktree and NO branch; it cannot be
  merged (`merge_worker` refuses), gets the biggest-worktrees hint in its
  brief, and may start one over the worker cap. Below the hard floor
  (default **2 GB**, `CASA_RUNNER_CLEANUP_MIN_FREE_GB`) even it is refused
  with `disk too low even for a cleanup worker: ...`. The normal refusal says
  a cleanup worker is still allowed.
- **Alerts, once per trip**: below the soft threshold (`soft`, default
  max(30 GB, 1.5 x need), `CASA_RUNNER_DISK_WARN_GB`) and again below `need`,
  the hello/`disk` frame carry `alert {id, level: warn|gate, at, text}`; casa
  pushes Devon once per new id. A level re-arms only when every volume is
  measured and 1 GB above it; open trips persist in `disk-alert.json` so a
  restart does not push again.
- **What "free" is**: `statfs` bavail, i.e. df "Avail" for the runner's
  (non-root) user, in GB of 1024^3 bytes as `df -h`. Tools that show decimal
  GB (`df -H`) read ~7% more, and ones that show blocks free to root (`stat
  -f` "Free", a root shell's view) add the reserved blocks (5% of ext4 by
  default, ~5 GB on CT105). The refusal says so: `[free = available to this
  runner's user, as df -h "Avail" (...); 5.2 GB more on / is reserved for
  root and not counted; measured 12:03Z]`. Readings are at most 60 s old at a
  start (5 min on the card).

Settings: env `CASA_RUNNER_MIN_FREE_GB` (GB; beats config `minFreeGB`),
config `criticalFreeGB`, env `CASA_RUNNER_JANITOR=off|dry|on` (beats config
`janitor`; default `on`). `dry` measures and logs what would go and deletes
nothing; `off` never scans and adds nothing to the existing stop/merge
cleanup. The disk guard runs in every mode. Housekeeping (bad values warn and
fall back to the default):

| env | default | what |
|---|---|---|
| `CASA_RUNNER_CLEANUP_MIN_FREE_GB` | 2 | hard floor for a cleanup worker |
| `CASA_RUNNER_DISK_WARN_GB` | max(30, 1.5 x need) | early-warning push |
| `CASA_RUNNER_JANITOR_EVERY_MIN` | 60 | janitor interval |
| `CASA_RUNNER_RELEASE_AFTER_MIN` | 30 | idle time before a finished worktree is reaped |
| `CASA_RUNNER_BUILD_CLEAN_HOURS` | 6 | idle time before a kept worktree's build outputs go |
| `CASA_RUNNER_TMP_MAX_AGE_HOURS` | 6 | age of the runner's own temp entries before removal |
| `CASA_RUNNER_TMP_PREFIXES` | (none) | extra temp-name prefixes (comma list, 4+ chars, no `/`) beside `casa-init-` |

## Viewing and deleting (`library_*`)

Same HTTPS channel and runner bearer as `save_to_library`; casa accepts them
only for a team session of the calling runner (casa `docs/library.md`,
"Managing the Library from an agent").

| Tool | Does |
|---|---|
| `mcp__casa__library_list {project?, query?, type?}` | items (id, title, project, note, tags, type, revisions, size, saved_by, saved_at, shared) + usage vs the cap |
| `mcp__casa__library_get {id, rev?, download_to?, overwrite?}` | metadata, revisions, casa link, share links (an active link's URL is shown); `download_to` copies that revision to a path on THIS machine |
| `mcp__casa__library_delete {id, rev?}` | deletes one item (or one revision) by exact id; says what went and the space freed; audited at casa |
| `mcp__casa__library_share {id, days, rev?}` / `library_revoke_share {token}` | open link (1/7/30 days) / revoke it |

`download_to` streams to a temp file beside the target, checks casa's SHA-256,
and refuses to replace an existing file unless `overwrite:true`; it writes only
that one file. No bulk or wildcard delete exists. Failures are the tool's error
result with casa's reason ("casa does not offer agent …" = casa older than the
runner).

## Saving to the Library (`save_to_library`)

`mcp__casa__save_to_library {path, project?, title?, note?, tags?, replaces?, share_days?}`
keeps a file from THIS machine in Devon's Library (casa `docs/library.md`).
It returns the casa link (`https://home.devswartz.com/#library/<id>`) and,
with `share_days` 1, 7 or 30, an open `/s/<token>` link. `project` defaults
to the casa project's name; `replaces` is an item id (new revision of it).

- **Transport:** HTTPS to the host in `casa` (the link's own URL, `wss` read as
  `https`), with the link's own `Authorization: Bearer casarun1.<runner>.<secret>`.
  No new credential, nothing to configure. The file goes in parts (casa says
  how big, 32 MB: under Cloudflare's 100 MB request limit), each streamed from
  disk and hashed on the way; the whole file is never in memory. casa checks
  the SHA-256 at the end, then files it through the normal Library store
  (every Library cap applies).
- **Who:** casa accepts it only for a team session (manager/worker/deploy) that
  belongs to the calling runner, and writes `saved_by` itself, e.g.
  `worker 95711655 · Casa@ct105`. Viewing stays Devon's only.
- **Failures are the tool's error result, with the reason:** no such file, not
  a file, empty, `share_days` not 1/7/30, casa's refusal (too big, over the
  storage cap, unknown `replaces`, not a team session), a part that failed
  (the upload is dropped), "casa does not offer agent saves" (casa older than
  this runner, or an unknown runner). A finish that times out says the file
  may or may not be saved: check the Library before saving again.
- `scripts/casa-save` on CT105 still works (vault key over ssh) as the fallback.

## Reading the vault (`casa-vault`, `vault_search`)

Read-only lookups in Devon's vault through casa (casa `docs/vault.md`). No vault
credential is ever on a runner: casa on CT117 holds the only login.

- **Workers / deploy workers:** `casa-vault search <words>`, `casa-vault get
  <name-or-id> [--field password|username|notes|totp|uri|<custom>]`,
  `casa-vault status` in their shell. The value goes to stdout only, to be piped
  into a file or command; never into chat or a report.
- **Managers** (no shell): `mcp__casa__vault_search {query}` returns ids,
  names, types, usernames and folders, never a value.
- **How:** `src/vault.mjs`'s `VaultRelay` listens on `127.0.0.1`, on a port kept in
  `relay-port` beside the config so that it is the same after a restart (started by `main.mjs` before the first session). Every TEAM session's env
  (`makeEnv(account, compactAt, sid)`) gets `CASA_VAULT_URL`, `CASA_VAULT_TOKEN`
  (`<sid>.<HMAC of the runner's credential>`: the same after a restart, refused
  once the team no longer has the session or it is finished) and `<config dir>/bin` first
  on `PATH` (`Path`, `;` on Windows). `startVault()` copies `scripts/casa-vault`
  there at every start, alone (nothing else of `scripts/` goes on PATH) and with
  LF line endings (Git for Windows checks out CRLF by default); Claude Code's
  Git Bash runs it on Windows. The relay adds the link's bearer and the sid and calls casa's
  `POST /api/v1/vault/agent/{search,item,status}` on the host the link dials;
  casa checks it is a team session of this runner, audits it (never the value)
  and rate-limits it. The runner's bearer never enters a session; the relay
  caches and logs nothing.
- **Failures** carry casa's reason (not configured, vault unreachable, wrong
  password, ambiguous name with the candidates). A relay that did not start is
  logged; `casa-vault` then says it is not available in that session.

## Machine locks (`casa-lock`, `machine_lock`)

Who has a shared PC's `screen`, `gpu` or all of it (`quiet`), with a waiting
line and a time limit. casa's server keeps them; design, rules and API: casa
`docs/ops/machine-lock.md`.

- **Workers:** `casa-lock run --machine homepc --lock screen --reason "UI test"
  -- <command>` (waits, renews, always releases), or `acquire` / `renew` /
  `release` / `status`. `startVault()` installs it next to `casa-vault`; it uses
  the same relay and session token (`POST /lock/<action>`). A wait or a hold
  carries on through a runner update ("Restarts" in the design).
- **Managers and workers:** `mcp__casa__machine_lock` (`src/machine-lock.mjs`),
  same actions.
- A command inside `casa-lock run -- ...` still counts for the heavy slots.

## Image generator (`comfy1`, `generate_image`, `comfy_run`)

casa's image generator (casa `docs/image-gen.md`): ComfyUI + FLUX on homepc,
listening on 127.0.0.1:8188 only. casa reaches it through homepc's own link,
op `comfy {method, path, json?, upload?}` (`src/comfy.mjs`), which allows only
`GET /system_stats`, `/queue`, `/object_info/<node>`, `/history/<id>`,
`/view?…` and `POST /prompt`, `/upload/image`, `/free`; anything else is
refused, and a stopped ComfyUI is the error "ComfyUI is not running on this
machine". Every runner advertises `comfy1`; casa only uses the one named by
`CASA_IMAGEGEN_RUNNER` (default homepc).

Every manager and worker, on any runner, gets `mcp__casa__generate_image`
(prompt → engraving-style image → Library id), `mcp__casa__comfy_run` (any
API-format workflow, input images from this machine or the Library, outputs to
the Library and/or `download_dir`) and `mcp__casa__comfy_status`. Same HTTPS
channel and bearer as `save_to_library`; the routes are casa's
`/api/v1/imagegen/agent/*`. Failures (asleep, ComfyUI down, a failed job) are
the tool's error result with casa's reason.

## Image & 3D harness (`harness1`, `harness_*` tools)

casa's harness (casa `docs/image-3d-harness.md` §10): harnessd on homepc,
listening on 127.0.0.1:8189 only, with a bearer token it writes to
`C:\harness\state\daemon.token` (override: `CASA_HARNESS_TOKEN_FILE`; base
URL: `CASA_HARNESS_URL`). casa reaches it through homepc's own link, op
`harness {method, path, json?, body_b64?, timeout_ms?}` (`src/harness.mjs`),
which allows only the daemon's `/v1` calls in `HARNESS_ROUTES` (health,
capabilities, lock + lease, jobs and their files/manifest/actions/library,
uploads, assets). Job ids, upload ids, asset ids and every `path`/`dir` query
are checked here (relative, no `..`, no drive letter, no `:`); file bytes move
as base64 in chunks of at most 8 MB each way. The token never leaves the
machine. With no daemon the call fails with the plain reason ("harnessd is not
running on this machine … task casa-harness restarts it within 5 minutes", or
"not installed … no token at …"), which casa returns as 503 `harness_down`.
Every runner advertises `harness1`; casa only uses the one named by
`CASA_HARNESS_RUNNER` (default homepc).

Every manager and worker, on any runner, gets `mcp__casa__harness_capabilities`,
`harness_run`, `harness_script`, `harness_job`, `harness_file` (put/get/list),
`harness_cancel`, `harness_save` and `harness_assets`. Local `path` inputs are
uploaded first (32 MB parts to casa, whole-file sha256 at the finish);
`download_dir` / `harness_file get` copy job files back, checking each part's
sha256 and the whole file's, written atomically. Same HTTPS channel and bearer
as `save_to_library`; the routes are casa's `/api/v1/harness/agent/*`.

## Several accounts (feature `accounts1`)

A machine may hold a subscription token for more than one account. Every
NEW session (phone session, manager or worker) is routed by
`src/accounts.mjs`, and then it is **sticky** (Devon, 2026-12-04):

- It stays on its account at every later launch (resume, a message after it
  closed idle, a runner restart: remembered in `accounts-state.json`), because
  a move re-reads its whole context uncached.
- It moves only when that account is **at its limit** (a refused window that
  has not reset, or excluded) and another has room: once, straight away. A
  session whose turn hit the limit carries on on the other account within
  seconds ("continuing on personal now"); a live process idle on a limited
  account is replaced at the next message. The note "Continuing on the X
  account (was Y)" rides its stream, and casa moves the row's account.
- When every account is at its limit it waits for the first reset.
- A session already WAITING for its account's reset is re-checked about
  once a minute (`RECHECK_MS`, in the auto-resume tick): as soon as another
  account has KNOWN room (fresh numbers, never a guess) it moves there at
  once with the switch message, counted against the auto-resume cap. With no
  room anywhere it keeps waiting.
- Every account is usage-checked once when casa welcomes the runner (any
  account unchecked or stale), and again whenever its token file appears or
  changes (polled every `ACCOUNT_TICK_MS`, 60 s), within the per-hour probe
  cap. So a newly configured account (personal on the Work PC) gets work at
  once instead of sitting "not checked yet".

**There is no default account** (Devon, 2026-12-04: "No PC should have a
default - accounts should be picked by availability"). The config's order,
casa's `CASA_CLAUDE_RUNNERS` order and an old `"account"` key mean nothing.
A new phone session or manager first freshens every account whose numbers are
stale or unchecked (a probe, waiting at most `PICK_WAIT_MS`, 20 s); a new
worker does the same inside `choose()`. The pick and its reason are said on
the session's stream ("Running on the work account: work: its week resets in …")
and stored on casa's row.

The routing rule for a new session:

- **Auto** (Devon, 2026-12-28; full rule, settings, simulator and decision table in
  `docs/ops/no-default-account.md`). No account is known by name, only whether
  it has a 5-hour window (work does; stavro and personal do not):
  1. *Hard gates*: known numbers, 5-hour window under 92 %
     (`FIVE_HOUR_CEILING`), week under 97 % (`WEEK_CEILING`; 99.5 % within
     12 h of its own reset); each session started on an account in the last
     5 min counts +1.5 % of its 5-hour window (the reservation).
  2. *Last*: an account whose 5-hour window would reach 90 % within 5 h (or by
     its end) at its load plus this session (max(measured burn, (busy + 1) x
     the learned session cost)): it spills to the others before anyone is cut off.
  3. *First*: an account whose week resets within 24 h with more than 2 % unused.
  4. *Then* an account with a 5-hour window (window time not used is lost),
     unless its week is more than 5 % ahead of its pace (`WINDOWED_AHEAD`).
  5. *The rest* by unused week per hour left to a day before the reset
     (`spareOf`), each running or just started session counted as 1 % of the
     week, so equal accounts share a burst.
  6. Nothing under the gates with known numbers: an account whose usage is
     still unknown, least recently used (never used counts as oldest), then
     alphabetical, said plainly. Config order never decides.
  7. Otherwise nothing qualifies. A new worker is refused, naming every
     account's reason. A phone session or manager stays on its account if it
     has one, else goes to the account (with a usable token) whose limit
     resets first, with a warning note on its stream saying no account has
     room, so the turn meets the limit visibly and auto-resume takes over.
     With no usable token at all, `start` fails with the reason.
  All thresholds come from `CASA_ACCOUNT_*` in the runner's environment
  (`policyFromEnv`; the list is in the header of `src/accounts.mjs`).
- **No usage alert here** (since 2026-12-28): casa works out from all runners'
  readings whether the accounts TOGETHER run short, and sends the one push
  (`src/claude-forecast.ts`). The runner only says, per account, `limit:
  {window, until}` while a refused window lasts, `routing.next` (where a new
  session would go now), and `limited: true` on a turn cut off by a limit.
- **Weekly allowances** (how large each account's week is) are not known here:
  casa measures them from every machine's use (`src/allowance.ts`, since
  2026-12-28). A runner sees only its own sessions, so what it measured was wrong.
- **Simulator**: `node scripts/account-sim.mjs --scenario all --forecast --seeds 20`
  runs the 2026-12-16 rule and the current one over a normal, a heavy and a
  quiet week and from 2026-12-28's numbers, and prints use, cut-offs, waiting,
  the gap between stavro and personal, and how well casa's alert did.
- **Pinned** (`worker_account {mode: "<account>"}` from casa's machine
  popover): every new session on that account, even over its ceilings
  (Devon chose it: a deliberate choice, not a default), refused (never
  swapped) if a hard exclusion below applies. The pin decides where sessions
  START: a running session that meets the pinned account's limit fails over
  by availability like any other (2026-12-10; before, it was parked until the
  pinned account reset), said on its stream (`pinned to personal, which is at
  its limit, so carried on by availability: …`).
- **A new worker prefers 5-hour headroom**: `choose()` first applies a 5-hour
  ceiling of 85 % (`CASA_ACCOUNT_WORKER_5H_CEILING`) instead of 92 %, since a
  worker runs for an hour or more; with no account under it the ordinary
  ceilings decide (never a refusal just for this). Phone sessions and managers
  keep 92 %.

An account is excluded, with the reason on the worker card and in the
manager's `list_workers`, when its token file is missing (a PC may hold only
some accounts: "no token on this PC", unavailable there, not a fault and not a
problem on casa's page) or unreadable or duplicates another account's, its 5-hour window is above 97.5% (`FIVE_HOUR_MAX`), its week is used up, paid overage
was seen on it, or a check failed. Numbers older than 30 minutes are freshened
first with the smallest turn Claude Code can make (Haiku, no tools, no settings,
one turn, `persistSession: false`, through all three billing gates), at most
twice an hour per account. An account never checked yet is treated as
unknown usage (rule 6), not excluded; its first reading records its
fingerprint. Running workers never move.

**Identity is a heuristic.** A setup-token's `accountInfo()` has no email or
organization, and `/api/oauth/usage` (429) and `/api/oauth/profile` (403) refuse
it. What separates two accounts is when their 7-day window resets: fixed per
account, rolling by exactly a week. Each account's reset is recorded the first
time it is seen; a later reading for account A that lands on account B's
(modulo whole weeks, ±5 min) faults that session as `account_mismatch` and
keeps workers off A until A's token file changes. Two real accounts can share a
reset by coincidence; `"allowSharedReset": true` on the account turns the check
off for it, deliberately.

`"fiveHourLimit": false` on an account says it has **no 5-hour window** (Devon,
2026-12-14: stavro works like personal on Ultra). Personal needs no flag: its
API simply reports no `five_hour` window, and routing already treats an absent
5-hour reading as no limit. For an account that DOES report one, the flag makes
the book drop the `five_hour` reading wherever it enters (probe, rate_limit_event,
saved state, a turn's 5-hour limit), so the 92 % gate, the 97.5 % exclusion, the
start reservation, the 5-hour preference and the 5-hour display never see it.
The week still counts. Default: absent = the window applies (work unchanged).

Config (old single-account configs keep working unchanged; an `"account"`
key beside `"accounts"` loads, is ignored and logs one deprecation line):

```jsonc
"accounts": [
  { "name": "personal", "tokenFile": "/home/agent/.claude-token.env" },
  { "name": "work", "tokenFile": "/home/agent/.claude-token-work.env" }
],
// optional: "accountStateFile" (default accounts-state.json beside this file), "tz"
```

The state file holds the Auto/pinned choice, each account's reset fingerprint,
recent readings, faults, each session's account and each account's
`lastUsed` (never a token). Protocol: the hello carries
`accounts` (a summary per account, never a token); `usage` frames name their
`account`; a new ephemeral `accounts` frame carries the summary when it
changes; `spawn` carries `account` and `account_reason`; casa-to-runner op
`worker_account {mode}`. All of it only to a casa that welcomed `accounts1`;
an older casa (it files everything under one account) gets only that account
(`legacyAccount`: the old `"account"` key, else the first) and every session
stays on it. Compatibility both ways: the hello still carries `account` and
`accounts.default` (= that legacy account) because a casa before 2026-12-04
checked them; current casa ignores both and only checks `account` is one of
the runner's. Each account in the summary carries `token_state` (`ok`,
`missing`, `bad`); a casa that sees only the older `token` words derives it.
casa refuses a
hello whose accounts are not all in its `CASA_CLAUDE_RUNNERS` entry, so
**update casa's `.env` before adding an account to a runner.**

### Adding an account

Accounts so far: `personal`, `work`, and `stavro` (third, 2026-12-14).

1. **Token**: on a machine with a browser run `bash /home/agent/claude-add-account.sh <name>`
   (name `[a-z0-9-]+`). It runs `claude setup-token` in an isolated
   `CLAUDE_CONFIG_DIR` (the existing login is untouched), asks you to paste the
   printed token at a hidden prompt, writes
   `CLAUDE_CODE_OAUTH_TOKEN=<token>` to `~/.claude-token-<name>.env` (mode 600)
   and prints only `saved`.
2. **Casa first**: add the name to the runner's entry in casa's
   `CASA_CLAUDE_RUNNERS` (`.env` on CT117), else casa refuses the hello.
3. **Runner**: add `{ "name": "<name>", "tokenFile": "<path>" }` to `accounts` in
   that runner's `config.jsonc` (ct105: `~/.config/casa-runner/config.jsonc`).
   The config is read at start-up, so the runner needs an update/restart to see
   a new entry (the token file itself is re-read with no restart).
4. **Per machine**: a PC with no token file for the account just reports "no
   token on this PC" (unavailable there, not a fault). Windows runners (Home PC,
   Work PC) need the token file on that machine plus the `accounts` entry in its
   own `config.jsonc`. Work PC is offline and Home PC asleep: they pick it up
   when they return and are updated.

**Windows (Home PC, Work PC)**: the token step is
`powershell -NoProfile -ExecutionPolicy Bypass -File C:\casa-runner\scripts\add-claude-account.ps1 <name>`
(after `git -C C:\casa-runner pull`). It runs `claude setup-token` with a temp
`CLAUDE_CONFIG_DIR` (the PC's login is untouched); log in as the new account in
the browser and paste the code back. A transcript captures the printed
`sk-ant-oat...` token (hidden-prompt paste if it cannot), writes
`CLAUDE_CODE_OAUTH_TOKEN=<token>` (no BOM) to
`%USERPROFILE%\.claude-token-<name>.env`, limits it to the current user with
`icacls`, deletes the transcript and temp dir, and prints only `saved <path>`
plus the `tokenFile` line. Put that path in the `accounts` entry of
`C:\Users\Devon\.config\casa-runner\config.jsonc` with doubled backslashes:
`{ "name": "stavro", "tokenFile": "C:\\Users\\Devon\\.claude-token-stavro.env" }`.

## Auto-resume after a usage limit (feature `resume1`)

Every session the runner hosts (phone session, manager, worker; no opt-in)
whose turn ended on the subscription's usage limit is sent a short
"[auto-resume] … pick up where you left off, check state first" message once
the limit resets (`src/autoresume.mjs`). Detection: the CLI's synthetic
assistant message with `error: 'rate_limit'`, and the reset from that turn's
rejected `rate_limit_event` (`resetsAt`).

- Due at the reset + 60 s + up to 60 s jitter. At that time the runner checks
  the session is still wanted (not archived/retired, not a stopped, rotated or
  finished worker, not already running again) and that its account's own
  readings show no window still at its limit (else it moves to that reset).
  When another account has room it does not wait for the reset at all: it is
  due within seconds and resumes there (see "Several accounts"), with a
  message saying it now runs on another subscription.
- No reset time with the limit: shown as "reset time unknown"; never guessed,
  never scheduled. More than `autoResumeCap` (default 3) auto-resumes in 24 h:
  shown as capped, not scheduled. A resume that hits the limit again is
  rescheduled to the new reset and counts toward the cap.
- Off when Devon writes to it, closes, interrupts, stops or archives it, or
  taps "Don't resume" (op `autoresume_cancel {sid}`); also when its next turn
  finishes normally. A limited worker is neither nudged, failed nor marked
  done; a manager waiting for its reset is not woken by worker news.
- State (schedule and 24 h counts) in `resumeStateFile` (default
  `resume-state.json` beside the config file), so a restart keeps it.
- Each change rides the session's stream as `{k:'autoresume', state:
  scheduled|unknown|capped|resumed|off, at, due, count, cap, why}`; casa files
  it on the session row (`resume_state`, `resume_at`, `resume_note`).

## Usage scanner

`src/scanner.mjs` reads EVERY transcript under `<configDir>/projects` (not
only phone sessions: the tmux fleet, Remote Control and `claude -p` share the
subscription) and sends one row per model response, deduped by `message.id`,
in `scan` frames of up to 2000 rows (`v: 1`). Read-only; it never calls a
model. It keeps byte offsets in `scan-state.json` beside the config
(`scanStateFile` overrides), committed only after casa acks, so a crash
re-sends rather than loses, and the first run backfills everything on disk.
Source tag: `casa` for sessions this runner started (casa's own index
overrides), `cron` for any non-`cli` entrypoint (`sdk-cli` = `claude -p`,
`sdk-ts`/`sdk-py` = SDK programs), else `interactive`. `"scan": false` in the
config turns it off; `scanIntervalSec` (default 15) sets the poll.

A read-only dry run over this machine's transcripts, through casa's real
aggregation, connecting to nothing: `npm run build && node tools/usage-dryrun.mjs`
from the repo root.

## Layout

`src/safety.mjs` (the guards), `src/session.mjs` (one SDK session),
`src/normalize.mjs` (SDK message to casa event), `src/runner.mjs` (requests),
`src/link.mjs` (the socket), `src/external.mjs` (sessions not started here),
`src/config.mjs`, `src/main.mjs`, `src/team.mjs` (teams), `src/worktree.mjs` (their git), `src/hygiene.mjs` (worktree release, janitor, disk guard), `src/procguard.mjs` (worker priority, the reaper), `src/heavy.mjs` (heavy slots), `src/load.mjs` (CPU load), `src/spawns.mjs` (process-start counter), `src/repofiles.mjs` (worktrees and branches from git's files), `src/gitexe.mjs` (Windows: git without its wrapper). In-process MCP tools: `show_user` is
built in `RunnerSession.options()`, the team tools in `src/team.mjs`, `save_to_library`'s upload in `src/library-save.mjs`, casa-vault's relay and `vault_search` in `src/vault.mjs`. The usage scanner is `src/scanner.mjs`; agent-to-agent
tools belong in modules of their own beside these.
