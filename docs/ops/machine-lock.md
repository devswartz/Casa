# Machine locks: screen, GPU, quiet PC

Agents of several projects share one PC (mostly the Home PC). Some work needs a
part of it alone: UI automation and screenshots need the **screen**, renders
need the **GPU**, audio or timing-sensitive work needs a **quiet** PC. Until now
that was agreed by messages between managers. A machine lock replaces those
messages: take it, wait for it in line, see who has it.

## Design

**Where it lives: casa's server** (`src/machine-lock.ts`), saved in
`data/machine-locks.json`. Every runner already reaches casa, casa already
knows each session's project and title. Holds and the line survive a runner
update and a casa deploy (see "Restarts").

**Locks, per machine**

| Lock | Means | Conflicts with |
|---|---|---|
| `screen` | the desktop: windows, mouse, keyboard, screenshots | `screen`, `quiet` |
| `gpu` | the graphics card | `gpu`, `quiet` |
| `quiet` | the whole PC: nobody else on screen or GPU | everything |

- **Holder** = the casa session. casa fills in project and title from its own
  records; the agent gives the reason. Nobody can take a lock under another name.
- **Several at once**: ask for `screen` and `gpu` in one request, and get both or
  neither. A session that already holds something on a machine cannot ask for
  *more* there (`holds_other`): release first, then ask for all of it. That is
  what makes a deadlock on one machine impossible. (Holding on machine A while
  waiting on machine B is ended by the time limits.)
- **Time limit**: a hold lasts 15 minutes unless asked otherwise (1 to 120),
  and `renew` extends it. An agent that crashed or forgot is freed at that time.
  `casa-lock run` renews by itself and uses 10 minutes.
- **Waiting line**: first come, first served, per machine. A waiter gets its
  locks when they conflict with no holder and with nobody ahead of it, so a
  waiter for `quiet` is not overtaken for ever by `screen` users. A waiter that
  stops asking for 3 minutes (its session died), or whose own wait is over,
  leaves the line. Until then it keeps its place but is given nothing.
- **Never stolen.** Only three things free a lock: its holder, Devon (the Free
  button), or its time limit. A holder that lost it is told so, with when and
  why, at its next `renew` or `release`.

**Restarts.** casa keys holds and places by session and machine, so what a
restart can break is only the way to casa: the runner's 127.0.0.1 relay.

- The relay listens on the same port after a restart (`relay-port` beside the
  runner's `config.jsonc`), and a session's token is derived from the runner's
  credential and the session id, so it stays the same and is stored nowhere. It
  is good as long as the runner's team has the session, not only while its
  process runs. If the port is taken, the runner logs a WARNING and uses another.
- `casa-lock` treats "no answer" as a restart, not a refusal, and says so once:
  `run` and `acquire` ask again until their wait is over, `renew` and `release`
  for 5 minutes, a running `run` until its 10 minutes without a renewal are
  nearly over. It never starts or keeps a command on a lock casa did not confirm.
- A `machine_lock` tool call lives in the runner and is cut off with it; the
  resumed session makes the same request again within 3 minutes and has its place.
- Not kept: the place of a waiter whose runner is away longer than 3 minutes (it
  then stands at the back), and its place in harnessd's own GPU line (30 s),
  which only harness jobs can pass. A command that the restart itself kills is
  not brought back; its lock ends at the time limit, or when its session releases it.

**The harness GPU lock is reused, not copied.** harnessd on the Home PC already
decides who has the GPU (`docs/image-3d-harness.md` §3.3) and its own jobs, the
image generator and ComfyUI go through it. On that machine `gpu` and `quiet` are
granted only once casa also holds harnessd's lease (holder
`imagegen:machine-lock ...`, 120 s, renewed by casa). So harness jobs wait for an
agent's lock and an agent waits for a harness job, in harnessd's one line. If
harnessd cannot be asked (PC asleep, harness stopped), the lock is granted
between agents only, **with a warning on it**, and casa keeps trying to attach.

An agent must not take `gpu` for a harness or image job: those queue by
themselves and would wait for the agent's own lock. casa refuses such a job from
a session holding `gpu` or `quiet` there, with that reason.

**Bad data**: if the saved file cannot be read, every lock request is refused
with the reason, instead of starting empty and handing out a lock someone has.
If a change cannot be saved, it is undone and refused.

**It is an agreement, not a wall.** Nothing stops a program that never asked.

## Using it

Workers, in the shell:

```
casa-lock run --machine homepc --lock screen --reason "UI test" -- ./ui-test.sh
casa-lock acquire --machine homepc --lock screen,gpu --reason "capture" --wait 20m --ttl 30m
casa-lock renew   --machine homepc [--ttl 30m]
casa-lock release --machine homepc
casa-lock status  [--machine homepc]
```

`run` waits, runs the command, renews while it runs and always releases. If the
lock is lost meanwhile it stops the command and exits 4. Without `--wait` it
waits up to 30 minutes; if it never got the lock the command is not started
(exit 1: not given, 3: casa not reachable). Managers (no shell) and
workers also have the tool `mcp__casa__machine_lock` with the same actions.

## API

Agents (runner bearer + `sid` of a team session, like casa-vault):
`POST /api/v1/locks/agent/{acquire,renew,release,status}`.

Devon: `GET /api/v1/locks`; `POST /api/v1/locks/release {machine, sid}`. The
Claude overview carries `machine_locks`; the Claude page shows only its
`problem` (no list of holders or waiters).

| Refusal | |
|---|---|
| 409 `busy` | taken, and you did not wait (or the wait ran out); names the holder |
| 409 `holds_other` | you hold other locks there: release first |
| 409 `not_held` | you do not hold it (any more): says when and why it ended |
| 409 `withdrawn` | your waiting request was taken out of the line (released meanwhile) |
| 409 `own_lock` | on the harness and image routes: you hold `gpu` or `quiet` there, so this job would wait for you |
| 400 `bad_request`, `unknown_lock` / 404 `unknown_machine` | |
| 503 `locks_unavailable` | casa cannot read or save its lock file |
