# No default account (2026-12-04)

Devon: "No PC should have a default - accounts should be picked by availability."

## What changed

- **Runner** (`runner/src/accounts.mjs`, `runner.mjs`): every new session
  (phone, manager, worker) picks its account purely by availability:
  1. stale or never-checked accounts are probed first (a phone session or
     manager waits at most 20 s; a worker inside `choose()`);
  2. then the rule below;
  3. no account with known room: an unknown (not excluded) account by a
     neutral rule, **least recently used, then alphabetical**. Never config
     order;
  4. nothing available: a worker is refused with every reason; a phone
     session or manager goes to the account that resets first, with a
     warning note on its stream; with no usable token at all `start` fails.
  Excluded: no token on this PC (unavailable, *not* a fault), bad/duplicate
  token, 5-hour > 97.5 %, week used up, a refused window not yet reset,
  overage, failed check. A 5-hour window the API does not report (null or
  absent) is no 5-hour limit, not an unknown. The pick and its reason go on the session's stream
  and on casa's row (`account_reason`).
- Every account is checked at runner start-up and whenever its token file
  appears or changes; a session waiting for a reset moves as soon as another
  account has known room (re-checked about once a minute).
- **casa**: `CASA_CLAUDE_RUNNERS` order means nothing; no `default` in the
  overview, account view, machine cards or hello checks. A new session's row
  has no account until the runner says which one it picked.
- A manual pin (`worker-account {"mode":"<account>"}`) stays: it is Devon's
  deliberate choice. `auto` = by availability.

## The rule (2026-12-28)

Devon: "Rework the algorithm to reflect that Stavro and personal are now identical, so
usage is a little more balanced. Work needs to be consumed at a higher priority since we
can't consume more than its five hour limit at one time."

A live probe that day showed stavro and personal both with **no 5-hour window**, only a
weekly one; work has both. So the rule knows no account by name, only whether it has a
5-hour window. Every new session in Auto, `decide()` in `runner/src/accounts.mjs`:

1. **Hard gates.** Known numbers, 5-hour window under **92 %** (a new worker prefers one
   under **85 %**), week under **97 %** (**99.5 %** within **12 h** of its own reset).
   Each session started there in the last **5 min** counts as **+1.5 %** of its 5-hour window.
2. **Order** among those:
   1. *Last*: an account whose 5-hour window would reach **90 %** within **5 h** (or by the
      window's end) at its load plus this session. Load = max(measured burn, (sessions busy
      there + 1) x the learned cost of one). This is how work spills to the others before a
      session is cut off. Only an order: nothing is refused on a projection.
   2. *First*: a week that resets within **24 h** with more than **2 %** unused; it is lost otherwise.
   3. *Then* an account **with** a 5-hour window, i.e. work: unused window time is lost. Not
      while its week is more than **5 %** ahead of its pace line (0 at the week's start,
      100 % a day before its reset); then it ranks with the rest, so it is not used up days early.
   4. *The rest* by unused share of the week per hour left to a day before the reset
      (`spareOf`), the same sum for each. Every session running or just started there counts
      as **1 %** of its week already used, so a burst is split over equal accounts.
      Ties: the earlier reset, then the name.
3. **No known room**: an account whose usage is still unknown, least recently used, then
   alphabetical. Nothing at all: refused with every reason (a phone session or manager goes
   to the account that resets first, with a warning).

Unchanged: the pin wins; running sessions are sticky and move only at a limit; an account
refused on a limit is out until that limit's reset, **also on a 5-hour limit when it reports
no 5-hour window** (remembered over a runner restart).

| Work (5h) | Stavro | Personal | Picked | Why |
|---|---|---|---|---|
| 84 %, 52 h, 5h 8 % | 85 %, 92 h | 4 %, 94 h | work | 2026-12-28 as it was: work is on its pace (3 % ahead) |
| 84 %, 4 d, 5h 8 % | 85 %, 92 h | 4 %, 94 h | personal | work is 34 % ahead of its week |
| 30 %, 5 d, 5h 60 %, 4 busy | 50 %, 92 h | 40 %, 94 h | personal | work's window would fill up at its load |
| 30 %, 5 d, 5h 95 % | 50 %, 92 h | 40 %, 94 h | personal | work's window is full |
| 10 %, 6 d, 5h 10 % | 80 %, 20 h | 40 %, 4 d | stavro | 20 % would be lost at its reset |
| — | 30 %, 92 h, 3 busy | 30 %, 94 h | personal | equal, but stavro already runs three |
| — | 50 %, 40 h | 30 %, 6 d | stavro | more unused per hour left |
| 99 %, 20 h | 98 %, 40 h | 90 %, 60 h | personal | the only one under its ceilings |

(percent = share of the week used, then the time to its reset)

Reason on the stream and in `account_reason`, for example: `work: room in its 5h window (8%
used), which is lost if unused; 16% of its week unused, resets in 2 d 4 h (personal 96% of
its week unused, resets in 3 d 22 h; stavro …)`.

## Usage alerts (2026-12-28)

Devon: "make sure usage alerts are balanced across all accounts, so high usage on one
account doesn't trigger one."

**One usage push, from casa, about all accounts together** (`src/claude-forecast.ts`,
`ClaudeHub.capacityPush`), titled "Claude usage: all accounts". casa works it out from the
readings of every runner. It fires only when

- no account has room now, or
- the demand of the last **72 h** (at least a day of readings) runs through everything that
  is left within **72 h**, resets included, by at least 6 hours' worth;

and that has held for **10 min**, at most once per **12 h** (kept over a casa restart).
One account high or full while another has room pushes nothing; its card still shows it.

An account casa cannot count is named on the pace card ("Not counted: Stavro (no token on any
connected machine)"):

- *not usable* (no token or a bad one on every connected machine, a fault): no capacity;
- *unknown* (never read, its week reset since, a failed usage check, no machine connected): not
  shown as spare, but no alert either, because it may have room. The pick itself probes it.

Every other push that concerns usage:

| Push | Now |
|---|---|
| Runner forecast, one per runner | gone: runners send none, and an older runner's is ignored |
| A chat stopped by a limit (only with "Also notify when a chat finishes" on) | only when it will **not** resume by itself |
| Token, billing guard, account mismatch | unchanged |
| Disk and memory | unchanged, not about usage |

### Runners of different versions

Each runner picks by itself, from its own readings; alerts are casa's alone, so they cannot
be doubled or contradict each other.

- **Older runner, new casa**: that machine keeps the 2026-12-16 picking rule until updated;
  its own forecast alert is ignored. It does not mark a turn cut off by a limit, so there the
  opt-in push above can still come for a chat that resumes itself. "New sessions going to …" is
  shown from an updated runner.
- **New runner, older casa**: no usage push at all, since the runner no longer sends a
  forecast. So **deploy casa first**.

## Weekly allowances, measured by casa (2026-12-28)

How large each account's week is, relative to work's. Only casa's pace card and usage alert need it, because
they add weeks up over accounts; the picker compares each account with its own week.

casa measures it once, from its own database (`src/allowance.ts`): all machines' use (`claude_usage`) against
the weekly readings (`claude_ratelimits`) of the last **14 days**, again every hour.

- An **interval** is a stretch of one week, at most 24 h, in which the weekly use rose by 5 points or more. The
  highest reading of any machine counts, so a machine that lags adds nothing.
- In each, `rise x the account's week = sum over model generations of charge x weighted units`. The **charge** is
  fitted with the weeks (robust least squares): 5.6 moves the weekly limit at about **0.55** of its list price,
  5.5 as listed, Fable 5.2 slightly above. Without it, an account that runs more 5.6 looks like a bigger week.
- Accounts **without a 5-hour window share one value** (Devon: stavro and personal are the same plan). Decided from
  the readings, not by name.
- **Fallback** 1 for an account with a 5-hour window, 2 without: when a week has fewer than 8 intervals, or the
  intervals disagree (median misfit over 25 %). The pace then says "estimated".
- **Override**: `CASA_CLAUDE_ALLOWANCE=work=1,stavro=2,personal=2` in casa's `.env` (any subset) wins.

Measured, work : stavro : personal, each on its own: Dec 1-16 **1 : 1.89 : 2.01**; Dec 14-28 **1 : 1.99 : 1.94**.
Shared: **1.98**, and between 1.92 and 1.99 for every window of 7 to 28 days ending Dec 21 to 28. The ratio has not changed.

### Why not on the runners any more

From 2026-12-16 each runner measured from its own sessions and casa used the first runner's answer. But the weekly
use rises from every machine's sessions, so each runner divided only its share of the spending by the whole
rise. On 2026-12-28 they sent (work : stavro : personal) ct105 1 : 1.23 : 0.95, workpc 1 : 0.75 : 3.11, homepc
1 : 2.80 : 1.31. With ct105's numbers casa warned "all accounts together run out in ~2 days"; with the right ones the
same readings give no warning. casa ignores what older runners still send, whatever its source; `CASA_ACCOUNT_ALLOWANCE` and
`allowance` in a runner's config do nothing any more.

## Simulator

`runner/scripts/account-sim.mjs`: a seeded run of the three accounts over several weeks with their real
reset times (UTC: work Wed 16:00, stavro Fri 08:00, personal Fri 10:00), measured sizes (1 : 2 : 2; a full
5-hour window is 10 % of work's week) and what a runner sees. `old` is the 2026-12-16 rule, given the same
facts (stavro without a 5-hour window).

```
node runner/scripts/account-sim.mjs --scenario all --forecast --seeds 20
```

2026-12-28, 20 seeds. *Gap*: mean difference between stavro's and personal's weekly use. *Avoidable*: a
5-hour cut-off while another account had room. *Unserved*: demand never served.

| Scenario | Rule | Work used by its reset | Stavro / personal used | Gap | 5h cut-offs a week (avoidable) | Unserved | Waiting, session-h |
|---|---|---|---|---|---|---|---|
| normal week (demand 79 %) | old | 99.8 % | 93 / 52 % | 38.9 % | 4.0 (4.0) | 0 % | 0 |
| | new | 99.9 % | 72 / 73 % | 3.7 % | 1.3 (1.3) | 0 % | 0 |
| heavy week (117 %) | old | 100 % | 100 / 100 % | 41.3 % | 118.8 (2.5) | 11.7 % | 361 |
| | new | 100 % | 100 / 100 % | 2.8 % | 118.8 (2.4) | 11.9 % | 368 |
| quiet week (31 %) | old | 85.8 % | 33 / 1 % | 10.5 % | 0.2 (0.2) | 0 % | 0 |
| | new | 86.3 % | 17 / 17 % | 3.0 % | 0.2 (0.2) | 0 % | 0 |
| from 2026-12-28's numbers | old | 100 % | 99.8 / 99.1 % | 33.9 % | 6.0 (0.8) | 1.6 % | 10.0 |
| | new | 99.9 % | 99.0 / 98.9 % | 18.6 % | 3.6 (0.1) | 1.0 % | 5.9 |

- In a heavy week nothing helps but more allowance: both rules leave the same demand unserved.
- Work is at its weekly ceiling for the last hours of its week a little longer than before (normal week:
  14.8 h against 11.9 h), with the others taking over.
- **Alert**: none in the normal and quiet weeks. Heavy: 63 of 79 shortages warned at least 12 h ahead, 30 h
  in the median; 27 of 4102 warning hours were false. Starting from 2026-12-28's numbers with no history
  the 8 shortages were warned only as they began, and 102 of 314 warning hours had no shortage after them.

## Settings (runner environment, read at start-up; a bad value is ignored with a log line)

| Env | Default | Meaning |
|---|---|---|
| `CASA_ACCOUNT_5H_CEILING` | 0.92 | 5-hour gate (share or percent) |
| `CASA_ACCOUNT_WORKER_5H_CEILING` | 0.85 | a new worker's preferred 5-hour ceiling |
| `CASA_ACCOUNT_WEEK_CEILING` | 0.97 | weekly gate |
| `CASA_ACCOUNT_NEAR_RESET_H` / `CASA_ACCOUNT_WEEK_CEILING_NEAR_RESET` | 12 / 0.995 | raised weekly gate near its own reset |
| `CASA_ACCOUNT_RESERVE` / `CASA_ACCOUNT_RESERVE_MIN` | 0.015 / 5 | 5-hour share per session just started, and for how many minutes |
| `CASA_ACCOUNT_SPREAD_5H` / `CASA_ACCOUNT_SPREAD_H` | 0.9 / 5 | a 5-hour window heading for this share within this many hours goes last |
| `CASA_ACCOUNT_WASTE_H` / `CASA_ACCOUNT_WASTE_MIN_UNUSED` | 24 / 0.02 | a week resetting this soon with more than this unused goes first |
| `CASA_ACCOUNT_WINDOWED_AHEAD` | 0.05 | an account with a 5-hour window goes first until its week is this far ahead of its pace |
| `CASA_ACCOUNT_SESSION_WEEK` | 0.01 | week share each running session counts as in the comparison |
| `CASA_ACCOUNT_TARGET_LEAD_H` | 24 | plan each account dry this many hours before its reset (0-144) |

Gone, and only logged if still set: `CASA_ACCOUNT_FILL`, `_5H_FLOOR`, `_FILL_BONUS`, `_PACE_SLACK`,
`_PACE_WEIGHT`, `_BURN_H`, `_BURN_H_5H`, `_BURN_H_NO5H`, `_FORECAST_H`, `_FORECAST_RATE_H`, `_ALLOWANCE`. The live
values are in the runner's summary (`routing.policy`, `routing.accounts[].spare`). casa's push goes to
`CASA_CLAUDE_FORECAST_PUSH_TO` (casa's environment, default `devon`). The weekly allowances' override is casa's too: `CASA_CLAUDE_ALLOWANCE`.

## An account with no 5-hour window

A reading without `five_hour` (null or absent) is no 5-hour limit, not an unknown: the account stays
fresh, is not probed again for it, and casa hides the 5h row (`src/usage.ts` `windowsOf`) once weekly
readings keep arriving after its last 5-hour window reset. If it is refused on a 5-hour limit all the
same, it is out until the reset the refusal named.

`"fiveHourLimit": false` on an account in the runner config drops a `five_hour` reading the API does
report. Stavro needed it from 2026-12-14; the 2026-12-28 probe shows none reported, so it is not needed now.

## Workers that "hit a limit and stop" (2026-12-10)

Devon: "I keep having workers hit a message limit and then stopping." The
evidence (casa's `claude_events`, 2026-12-01 to 12-10): the last real
subscription limit was hit on **2026-12-07** (two Work PC workers, personal's
5-hour window; both failed over to work within a minute), and every limit hit
since 12-03 was auto-resumed or failed over. What stopped workers was casa's
own **per-worker budget**: **22** workers stopped "over its usage budget
(4014K of 4000K units)" and **18** "over its time budget", killed mid-tool
(turn `error_during_execution`, state stopped), mostly long Opus workers on the
Work PC. Changes:

- **Budget**: a warning at 80 %, a grace at 100 % (commit and report; 15 min
  or 15 % more units), the manager can raise it (`message_worker` `budget`),
  stopped only past the grace (runner README, team "Limits").
- **Pin**: a running session at the pinned account's limit fails over by
  availability instead of waiting for the reset; the pin still decides where
  new sessions start.
- **New workers** prefer accounts whose 5-hour window is under **85 %**
  (`CASA_ACCOUNT_WORKER_5H_CEILING`), falling back to the 92 % rule.

Not covered: per-model weekly limits (`seven_day_opus`) are recorded as the
account's whole week (conservative; none seen in the data); the near-reset
99.5 % ceiling still lets a worker start just before a week runs out, relying on
failover (or the wait for the reset) when it does.

Unchanged: the **pin** (`worker-account {"mode":"<account>"}`) overrides all of
this for new sessions (a running one at its limit still fails over, 2026-12-10); an account with **no token on a PC** is unavailable there; sessions stay
**sticky** (a manager's own session and its resumes keep their account until it
is at its limit; only new sessions are routed) and **fail over** at a limit;
stale accounts are **probed first**. The cards still show each account's pace
words ("Ahead of its week") as information; they no longer route anything.

**Needs a runner update** to take effect (the picker is in the runner); casa
only displays the reasons and the Machines-card wording.

## Earlier rules

| From | Rule | Replaced because |
|---|---|---|
| 2026-12-04 | `balanced`, most room left (`docs/account-balancing.md`) | work's week was left unused |
| 2026-12-07 | `steady`: work along its pace line, personal the rest | personal's last share was lost at its reset |
| 2026-12-09 | use it or lose it: unused share over time left, work's empty window x1.5 | weeks of different size compared as equal |
| 2026-12-16 | urgency with burn hours per account (work 90, stavro 120, personal 24), a forecast per runner | stavro has no 5-hour window any more; personal was held back; one alert per runner |

## Adding an account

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

## Compatibility

- `CASA_CLAUDE_RUNNERS=ct105:work+personal:<hash>` keeps parsing; order ignored.
- A runner config with `"account"` beside `"accounts"` still loads; the key is
  ignored with one deprecation line in the runner log (`[runner] runner
  config: "account": … is deprecated and ignored`).
- New casa with an OLD runner: the old runner's hello `account` must only be
  one of its configured accounts (was: the first); its `default` fields are
  ignored. It keeps routing as before until updated.
- New runner with an OLD casa: the hello still carries `account` and
  `accounts.default` (the deprecated config key, else the first account), so
  an old casa accepts it. Deploy casa first anyway.

## Migration (in this order)

1. Merge, deploy casa (`ssh root@192.168.12.151 'bash /opt/casa/scripts/deploy.sh'`).
   No `.env` change is needed: the order in `CASA_CLAUDE_RUNNERS` no longer
   matters. Optional tidy-up only.
2. Update runners gently (drain, never force):
   `bash /home/agent/casa-work-jobs/casa-api.sh POST /api/v1/claude/runners/ct105/update '{}'`,
   then `homepc` when it is awake. **workpc** runs under endpoint security
   that has killed its runner before (online at 2026-12-31 14:08 UTC): use it only
   outside 6am-3pm US Central, keep work light, never work around its endpoint
   security; it updates when it is reachable.
3. Optional, Devon's or on the box: remove `"account"` (and a top-level
   `"tokenFile"`) from each runner's config when convenient. Not required; the
   runner logs a deprecation line until then. Never hand-edit a live runner's
   config.jsonc as part of a casa change.
4. The Work PC has no personal token: it shows "no token on this PC" for
   personal and routes everything to work. Adding the token there (Devon's
   credential step) makes personal available within a minute, no restart.
