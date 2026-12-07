# No default account (2026-12-04)

Devon: "No PC should have a default - accounts should be picked by availability."

## What changed

- **Runner** (`runner/src/accounts.mjs`, `runner.mjs`): every new session
  (phone, manager, worker) picks its account purely by availability:
  1. stale or never-checked accounts are probed first (a phone session or
     manager waits at most 20 s; a worker inside `choose()`);
  2. use-it-or-lose-it (week resets within 6 h), else **most room left**
     (replaced by the `balanced` policy on 2026-12-04, and that by the
     **steady** policy on 2026-12-07: see "Steady use of work" below);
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

## Steady use of work (2026-12-07)

Devon: "make sure we keep steady use on work so that we don't get to the end
of the week and can't use up capacity." Personal was upgraded to **Ultra** on
2026-12-07: it has **no 5-hour window**, only the weekly one, and its weekly
cap is much larger than work's. Work's weekly allowance is use-it-or-lose-it
(it resets Wed 10:00 Chicago), so it is consumed steadily and fully by its
reset and personal takes the rest.

Every new session in Auto (phone, manager, worker), `decide()` in
`runner/src/accounts.mjs`:

1. **Work while it is behind or on its pace line.** The line runs straight
   from 0 % at work's week start to `STEADY_FINISH` (97 %) at its reset
   (`steadyLine()`); work is picked while its weekly use is at or under the
   line **and** its 5-hour window is at most `STEADY_5H_MAX` (90 %) and it is
   not rate-limited or excluded.
   Reason: `work: behind its week, using it up steadily (40% used, 45% by now)`.
2. **Otherwise personal**, including whenever work is ahead of its line.
   Reason: `personal: work is ahead of its week (52% used, 45% by now)`, or
   `personal: work's 5-hour window is at 95%`, or `personal: work is at its
   5-hour limit until …`.
3. Personal unavailable (no token here, limited, faulted): an account whose
   usage is unknown by the neutral rule, else **work anyway** while it can take
   a turn (`work: personal has no token on this PC, so work although it is
   ahead of its week`). Nothing at all: refused, with every reason.

Unchanged: the **pin** (`worker-account {"mode":"<account>"}`) overrides all of
this; sessions stay **sticky** and **fail over** when their account hits a
limit or errors; stale accounts (no reading for 30 min) are probed first. The
steady account is the one named `work` (`STEADY_ACCOUNT`); a box without one
routes to the account with the most spare for its week. The `balanced`
light/medium/heavy demand levels no longer route anything, so runners report
no demand level (the Machines card stops showing "Demand now"); the pace words
("Work ahead of its week") stay.

**No 5-hour window.** A reading without `five_hour` (null or absent) leaves the
account fresh: staleness is by the reading's age only, so personal is never
marked unknown, re-probed in a loop or "Needs a look" for it. casa marks the
window `absent` once readings of the weekly window keep arriving after the last
5-hour window reset (or with none ever; `src/usage.ts` `windowsOf`), and the
UI then hides the 5h row (sidebar, Claude usage cards, chips, popover, Usage
page) instead of drawing "—". The "Runs out …" line and the pace factor use the
weekly window alone. Old pre-upgrade 5-hour readings stop showing once their
window has reset.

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
   then `homepc` when it is awake. **workpc** is offline/restricted (endpoint
   security): do not work around it; it updates when it returns.
3. Optional, Devon's or on the box: remove `"account"` (and a top-level
   `"tokenFile"`) from each runner's config when convenient. Not required; the
   runner logs a deprecation line until then. Never hand-edit a live runner's
   config.jsonc as part of a casa change.
4. The Work PC has no personal token: it shows "no token on this PC" for
   personal and routes everything to work. Adding the token there (Devon's
   credential step) makes personal available within a minute, no restart.
