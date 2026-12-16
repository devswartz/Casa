# No default account (2026-12-04)

Devon: "No PC should have a default - accounts should be picked by availability."

## What changed

- **Runner** (`runner/src/accounts.mjs`, `runner.mjs`): every new session
  (phone, manager, worker) picks its account purely by availability:
  1. stale or never-checked accounts are probed first (a phone session or
     manager waits at most 20 s; a worker inside `choose()`);
  2. use-it-or-lose-it (week resets within 6 h), else **most room left**
     (replaced by the `balanced` policy on 2026-12-04, that by the
     **steady** policy on 2026-12-07, that by **use it or lose it** on
     2026-12-09, and that refined to **urgency, spread and a capacity
     forecast** on 2026-12-16: see below);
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

## Urgency, spread and the capacity forecast (2026-12-16) — the current rule

**Why it changed.** On 2026-12-16 19:36Z the picker sent new sessions to work
(8 % used, 164 h left, 5h at 51 %) while stavro (72 % used, resets in 36 h, 5h at
19 %) sat with 28 % of a large week still to use. Under the 2026-12-09 rule work's
pressure was 0.92 / (164/168) = 0.94; its 5h window was under 30 %, so the fill
bonus made it 1.41, above stavro's 0.28 / (36/168) = 1.29. Stavro was 36 h from
its reset, outside the 24 h waste window, so nothing switched the bonus off. The
flaw: pressure treats every account's week as the same size and the same
burnable speed. Stavro's week is about twice work's (measured 1.89x), and behind a 5-hour limit
it cannot be burned in its last day, so it had to start earlier.

Devon's model (2026-12-16): **work** is the light allowance with a 5-hour limit;
**stavro** has a large allowance (the same as personal's) behind a 5-hour limit;
**personal** has a large allowance and **no** 5-hour limit, so it can be burned
hard at the end and stays lowest priority until late. Each account is planned to
run dry **a day before its reset** (a target, not a cutoff). And **the goal is to
never block**: a session should always find an account with room, 5-hour windows
included.

Every new session in Auto, `decide()` in `runner/src/accounts.mjs`:

1. **Hard gates** (unchanged): known numbers, 5h < **92 %**, week < **97 %**
   (**99.5 %** within **12 h** of its own reset), **+1.5 %** of the 5-hour window
   per session started there in the last **5 min**. An account at 100 % is out
   (`personal's week is nearly used (100%, ceiling 97%)`).
2. **Spread.** A 5-hour account whose 5-hour use would reach its cap
   (`spreadFiveHour`, **90 %** of it since 2026-12-16 tuning) within **3 h** (or by its window's end, if sooner)
   at its load plus this session ranks **last** while any account has more room.
   Load = max(the measured 5-hour burn, (sessions busy there + 1) x the learned
   cost of one session). Only an ordering: when every account is that close, the
   usual order decides, and nothing is refused on a projection.
3. **At risk first**: (a) an account that resets within **24 h** with more than
   **2 %** unused (never waste a soon-to-reset allowance, 2026-12-10), then
   (b) a 5-hour account **behind its pace line** by more than **2 %**: it cannot
   catch up with a burst later. The pace line runs from 0 at its week's start to
   100 % at its target (reset - 24 h).
4. **Urgency** within a tier: `unused x burnHours / hours to target` plus, for a
   5-hour account, how far it is behind its pace (`urgencyOf`). Hours to target
   are floored at 1 h, so an account past its target with allowance left is very
   urgent, never cut off. **Burn hours** = hours of flat-out use one whole week
   takes: work **90**, stavro **120**, personal **24** (no 5-hour limit). A full
   5-hour window measured about 10 % of work's week and 12.5 % of stavro's
   (casa.db, Dec 1-16), so flat out about 50 h and 40 h; the simulator found no
   gain from those values, so the defaults stay. An account not named takes 90
   with a 5-hour window, 24 without.
5. **Work's 5-hour window, a soft preference** (kept): while work's 5h is under
   **30 %** and work is not ahead of its pace line, its urgency counts **1.5x**.
   It is off while another account is at risk (3).
6. Unknown accounts, refusals, pins, sticky sessions, the worker 85 % 5h
   preference and "no token on this PC": unchanged (sections below).

Reasons, for example:

- `stavro: its week resets in 36 h with 28% unused, 19% behind its pace (work conserved: 92% unused, resets in 6 d 20 h; urgency 2.90 vs 0.59)` (the 2026-12-16 live case)
- `personal: its week resets in 23 h with 100% unused (stavro conserved: …; urgency 24.00 vs 0.83)`
- `work: its week resets in 5 d with 90% unused, 23% behind its pace (personal conserved: 100% unused, resets in 5 d; urgency 1.08 vs 0.25)`
- `work: stavro's 5h window is 70% used and would reach 145% soon at its load, so the load spreads to work (its week resets in 6 d with 90% unused; …)`
- `work: its 5h window is empty and its week is on pace, so work fills it first (urgency 0.63 vs stavro 0.86)`

Decision table (5-hour windows reset in 2-3 h; personal has none):

| Work | Stavro | Personal | Picked | Why |
|---|---|---|---|---|
| 2 % used, 7 d, 5h 0 % | 70 % used, 38 h, 5h 20 % | — | stavro | behind its pace (20 %): urgency 2.77 vs 0.62 (Devon's case) |
| 80 % used, 1 d, 5h 0 % | 2 % used, 7 d | — | work | at its target with 20 % left: 18.20 vs 0.82 |
| 80 % used, 6 d, 5h 0 % | 2 % used, 7 d | — | stavro | work far ahead of its pace |
| 2 % used, 7 d, 5h 0 % | 2 % used, 7 d, 5h 20 % | — | work | near tie, work's fill preference (0.93 vs 0.82) |
| 2 % used, 7 d, 5h 50 % | 2 % used, 7 d, 5h 20 % | — | stavro | no fill preference over 30 % |
| 10 % used, 6 d, 5h 10 % | 30 % used, 38 h, 5h 70 %, 4 busy | — | work | spread: stavro would reach 145 % of its 5h within 3 h |
| 2 % used, 7 d, 5h 0 % | 2 % used, 7 d | 0 % used, 23 h | personal | past its target, would be wasted |
| 2 % used, 7 d, 5h 50 % | 70 % used, 38 h | 100 % used, 41 h | stavro | personal out at 100 % |
| 10 % used, 5 d, 5h 10 % | — | 0 % used, 5 d | work | work behind its pace; personal burns hard later |
| 3 % used, 6 d, 5h 1 % | — | 91 % used, 9 h | personal | 9 % would be wasted at its reset |
| 50 % used, 6 d, 5h 10 % | — | 75 % used, 16 h | personal | Devon's Thursday: 6.00 vs 0.38 |

### Capacity forecast

`forecastOf()`, run by `AccountBook.forecast()` on every reading. At the burn of
the last **72 h** (each account's rise in weekly use, times its allowance), walk
the next **3 days** hour by hour: demand is drawn from the soonest-resetting
account with allowance left, each at most `allowance / burnHours` an hour (its
5-hour limit); a reset refills that account. The first hour with demand left
over is when we run out:

- `why: 'allowance'`: every account runs dry;
- `why: 'rate'`: allowance is left, but the accounts with room cannot take the
  demand per hour (their 5-hour limits), so sessions would block.

Allowances are in **work-weeks**, each account's from `accounts.allowances`
(below).

### Weekly allowances, measured (2026-12-16)

Devon: allowances should be measured, not guessed. The runner counts the
weighted usage units each session spends on each account (tokens x casa's model
weights from `src/usage.ts`, `unitsOfUsage` in `runner/src/allowance.mjs`;
`AccountBook.spend`, persisted in the account state). Between two readings of the
same week where the weekly use rose by **5 points** or more within **24 h**, units
spent / rise is one estimate of the whole week in units; the **median** over
those intervals (`allowanceOf`; at least **4** of them) is the account's week,
and dividing by work's gives its allowance. The runner's summary carries it as
`accounts.allowances`:

```
{ ref: 'work', accounts: [ { name, allowance, source: 'set'|'measured'|'default',
  measured, samples, wu, spread: [q25, q75], measuredAllowance? } ] }
```

`set` = `CASA_ACCOUNT_ALLOWANCE` or `allowance` on the account in the runner
config (wins; `measuredAllowance` shows what was measured beside it),
`measured` = enough intervals, `default` = the fallback **work 1, stavro 2,
personal 2**. Casa's pace card reads it. The forecast uses it; the picker
compares each account against its own week and does not need it.

Measured from casa.db (Dec 1-16, every machine): work **1121** units a week (46
intervals, IQR 967-1182), stavro **2116** (15, 1986-2133), personal **2255** (53,
1168-2384): **1 : 1.89 : 2.01**, stable for minimum rises of 3, 5 and 10 points.
Devon confirmed about 2x, so 1 : 2 : 2 is the default.

Caveat: a runner counts only its own sessions. Use of the same account on
another machine during an interval raises the weekly use without units here,
which lowers that interval's estimate; the median absorbs the odd one, but an
account used mostly elsewhere reads low on this runner. The runner's summary (hello and accounts frames)
carries `accounts.forecast`: `{warn, why, text, alert, horizon_h, rate_window_h,
coverage_h, rate_per_day, remaining, runs_out_at, relief:{name, at}, short_by,
unit, accounts:[{name, remaining, rate_per_day, resets}]}`, for example `At the
last 72 h's burn (1.92 work-weeks a day) demand outpaces what the accounts with
room can take per hour (their 5-hour limits) in 24 h, 3 d 12 h before personal
resets: sessions would block (2.64 work-weeks left across accounts)`.

`forecast.alert` (`{id, at, text}`) is what a push should key on: a **new id** at
most once per **12 h** while the warning holds, and only once every account's
readings cover a day (a rate from one busy hour is not a trend). A new alert is
logged (`accounts: capacity warning: …`) and sends an accounts frame at once.
**Casa does not push it yet**: casa pushes only session events today, so
`src/claude.ts` needs to send one push per new `accounts.forecast.alert.id`. The
rate limiting is already done here.

Readings are kept densely for 6 h and thinned to one per 25 min before that
(`thinSnaps`, at most 900), so a busy afternoon no longer pushes the days the
forecast measures out of the newest 300.

### Simulator

`runner/scripts/account-sim.mjs` is a deterministic, seeded multi-week run of the
three accounts with their **real reset times** (UTC: work Wed 16:00, stavro Fri
08:00, personal Fri 10:00) and **measured** sizes (2026-12-16, casa.db Dec 1-16):
allowances work 1, stavro 2, personal 2, and a full 5-hour window worth **10 %**
of work's week and **12.5 %** of stavro's (personal has none). The picker sees
what the runner sees: readings, sessions busy, the learned session cost and the
measured 5-hour burn of the last 45 min. Load is Poisson arrivals on a workday
shape plus bursts of 3-6 workers, and optional **heavy stints** (6-10 workers
for 3-6 h). It compares the old picker (2026-12-10) with the current one:

```
node runner/scripts/account-sim.mjs --seeds 40 --weeks 5 --load 1.05 [--stints 0.4] [--forecast]
    [--burn work=90,stavro=120,personal=24] [--lead 24] [--spread 90] [--spread-h 3]
    [--forecast-rate 72] [--allow work=1,stavro=2,personal=2]
```

Results, 40 seeds x 5 weeks (2026-12-16 tuning). Used and wasted are shares of
each account's own week; "unserved" is demand never served, as a share of the
total allowance; a 5h hit is **avoidable** when another account was under its
ceilings at that moment (the rest are overload: nothing else had room, the same
as a refusal):

| Load | Picker | Used by reset-24h: work / stavro / personal | Wasted at reset: work / stavro / personal | 5h hits (avoidable) | Refused picks | Unserved |
|---|---|---|---|---|---|---|
| 0.6 | old | 82 / 41 / 37 % | 0.4 / 43.2 / 52.6 % | 67 (67) | 0 | 0 % |
| 0.6 | new | 85 / 71 / 7 % | 0.7 / 15.8 / 79.7 % | 0.8 (0.8) | 0 | 0 % |
| 0.95 | old | 89 / 77 / 76 % | 0.1 / 5.8 / 6.2 % | 114 (109) | 139 | 0.4 % |
| 0.95 | new | 98.5 / 95 / 57 % | 0.1 / 1.0 / 10.7 % | 9.3 (0.7) | 220 | 0.6 % |
| 1.05 | old | 91 / 90 / 89 % | 0.1 / 0.8 / 0.8 % | 159 (112) | 1701 | 4.4 % |
| 1.05 | new | 98.8 / 97.5 / 83 % | 0.0 / 0.1 / 0.8 % | 58.5 (0.8) | 1811 | 4.7 % |
| 1.05 + heavy stints | old | 93 / 96 / 96 % | 0.0 / 0.1 / 0.1 % | 264 (147) | 5097 | 13.0 % |
| 1.05 + heavy stints | new | 98.7 / 98 / 95 % | 0.1 / 0.0 / 0.1 % | 138 (11) | 5187 | 13.2 % |
| 1.15 | old | 93 / 96 / 96 % | 0.0 / 0.1 / 0.1 % | 217 (106) | 4536 | 11.5 % |
| 1.15 | new | 98.5 / 98 / 95 % | 0.0 / 0.0 / 0.1 % | 120 (0.8) | 4593 | 11.6 % |

(Heavy stints add demand: 1.05 with stints is 119 % of the allowance.)

- **At or over capacity every account is used to the end**: at load 1.05 work
  wastes 0.0 %, stavro 0.1 %, personal 0.8 %; work and stavro are at 98-99 % a
  day before their resets (their pace lines), personal (no 5-hour limit, the
  absorber) at 83 % and burned in its last day.
- **Under capacity some allowance must go unused**, and it lands on personal:
  at load 0.95, 3 % of the total allowance is spare, which is 7.5 % of
  personal's week; work and stavro are still used to 99 %. The total waste is
  the same for both pickers; the old one spread it over stavro and personal.
- **Avoidable 5-hour hits are about 1 in 5 weeks** (old: about 110). The
  remaining hits at 1.05 and above are the overload's: stavro and personal are
  dry before their Friday resets and work alone is left. Spread at **90 % within
  3 h** (was 100 % within 2 h) took the avoidable hits from about 5 to under 1;
  waste and blocks did not move.
- **Blocks and unserved demand are capacity, not picking**: both pickers leave
  about the same demand unserved (within 0.3 % of the allowance). The new one
  has 6 % more refused steps at 1.05, all on Thursday night, when stavro and
  personal are dry and work's 5-hour limit holds it.
- **Forecast**: still warns ahead. At 0.95, 35 of 37 refusal episodes were
  warned at least 12 h ahead (median lead 51 h); at 1.05, 127 of 131 (49 h);
  with heavy stints 158 of 159 (46 h); at 1.15 158 of 158 (47 h); false-alarm
  hours a third fewer than the old picker's.
- **Knobs that did not help** (12 seeds, loads 0.95 and 1.05): personal's burn
  hours at 48, 72, 120 or 168 (personal's waste at 0.95 stays 8-9 %: it is the
  spare capacity), the measured burn hours (work 50, stavro 40), a 12 h target
  lead, and spread horizons of 5 h (no better than 3 h). Spread far below the
  cap (for example 9 %) is harmful: everything goes to personal, which runs dry
  early, and later bursts have nowhere to go.

### Settings (runner environment, read at start-up; a bad value is ignored with a log line)

| Env | Default | Meaning |
|---|---|---|
| `CASA_ACCOUNT_5H_CEILING` | 0.92 | 5-hour gate (share or percent) |
| `CASA_ACCOUNT_WORKER_5H_CEILING` | 0.85 | a new worker's preferred 5-hour ceiling |
| `CASA_ACCOUNT_WEEK_CEILING` | 0.97 | weekly gate |
| `CASA_ACCOUNT_NEAR_RESET_H` / `CASA_ACCOUNT_WEEK_CEILING_NEAR_RESET` | 12 / 0.995 | raised weekly gate near its own reset |
| `CASA_ACCOUNT_RESERVE` / `CASA_ACCOUNT_RESERVE_MIN` | 0.015 / 5 | reservation per session started, and for how long |
| `CASA_ACCOUNT_TARGET_LEAD_H` | 24 | plan each account dry this many hours before its reset (0-144) |
| `CASA_ACCOUNT_BURN_H` | `work=90,stavro=120,personal=24` | burn hours per account (merged; 1-168) |
| `CASA_ACCOUNT_BURN_H_5H` / `CASA_ACCOUNT_BURN_H_NO5H` | 90 / 24 | burn hours of an unnamed account with / without a 5-hour window |
| `CASA_ACCOUNT_PACE_WEIGHT` | 1 | weight of a 5-hour account's pace deficit in its urgency |
| `CASA_ACCOUNT_PACE_SLACK` | 0.02 | "behind" / "ahead" means by more than this |
| `CASA_ACCOUNT_WASTE_H` / `CASA_ACCOUNT_WASTE_MIN_UNUSED` | 24 / 0.02 | at risk of waste: resets within this with more than this unused |
| `CASA_ACCOUNT_FILL` | work | the fill-first account |
| `CASA_ACCOUNT_5H_FLOOR` / `CASA_ACCOUNT_FILL_BONUS` | 0.30 / 1.5 | its soft preference while its 5h is under the floor |
| `CASA_ACCOUNT_SPREAD_5H` / `CASA_ACCOUNT_SPREAD_H` | 0.9 / 3 | spread: 5-hour use projected to reach this (share, at most 1 = the cap) within this many hours |
| `CASA_ACCOUNT_ALLOWANCE` | measured, else `work=1,stavro=2,personal=2` | weekly allowances relative to work's (forecast; overrides the measurement) |
| `CASA_ACCOUNT_FORECAST_H` | 72 | forecast horizon, hours |
| `CASA_ACCOUNT_FORECAST_RATE_H` | 72 | burn measured over this many recent hours |

`CASA_ACCOUNT_FILL_MIN_PRESSURE` is gone (the urgency rule replaced pressure);
if set, it is ignored. `burnHours` and `allowance` can also be set on an
account in the runner config. The live values are in the runner's summary
(`routing.policy`; `routing.accounts[].urgency` beside `pressure`).

## Use it or lose it (2026-12-09) — refined 2026-12-16 (above)

Kept: the hard gates, the waste window, the near-reset ceiling, the reservation and
work's soft preference. Replaced: *pressure* by *urgency* (step 2 below) and the
preference's 0.7 minimum pressure. The examples and the table below show the 2026-12-09
numbers.

Devon: "I want a healthy chunk of the 5 hour to be filled on the work account
always. That account should fill first, since there is no 5 hour on personal;
personal should work as overflow and be the backup once work is full." Then,
refined the same day: the two weeks reset at different times (work Wed 10:00,
personal Fri 04:00 Chicago), so the rule is **reset-aware**: "on a Thursday,
personal at 75% used and work at 50% used -> use personal (its allowance is
about to reset and the remainder is wasted) and conserve work (its reset is
days away)". This **replaces the steady pace line** below: work is no longer
sent away merely for being "ahead of its week".

Every new session in Auto (phone chat, manager, worker, including workers a
manager starts on ct105), `decide()` in `runner/src/accounts.mjs`:

1. **Hard gates.** An account takes a new session only with known numbers, its
   5-hour window under **92 %** and its week under **97 %** (**99.5 %** within
   **12 h** of that account's own weekly reset, so the last of a week is used
   rather than lost; the 5-hour ceiling still applies). Each session
   started on an account in the last **5 min** counts as **+1.5 %** of its
   5-hour window (an in-memory reservation, so a burst of starts does not all
   land on work before its readings catch up).
2. **Pressure.** For each account that passes: *unused share of its week* ÷
   *share of its week still to run* (`pressureOf()`). 1 = on pace to be used up
   exactly at its reset; above 1 it must be burned faster than steady or the
   rest is lost. **The higher pressure wins**; the other is conserved.
3. **Work's 5-hour window, a soft preference.** While work's 5-hour use is
   under **30 %** and work's own pressure is at least **0.7**, work's pressure
   counts **1.5x**: near-ties go to work so its 5-hour window gets filled, but
   a clearly higher personal pressure still wins. **Never global** (Devon,
   2026-12-10: "if personal is near its reset with unused allowance, use
   personal and conserve work"): the bonus is **off while another eligible
   account resets within 24 h with more than 2 % of its week unused**; the true
   pressures then decide. The case that prompted it: work 3 % used, 6 days
   left, 5h 1 % (1.13x, 1.70 with the bonus) vs personal 91 % used resetting in
   9 h (1.68x) went to work, wasting personal's 9 %; now personal.
4. **Nothing passes the gates with known numbers**: an account whose usage is
   still unknown after its probe (least recently used, then alphabetical),
   said plainly. Unknown is never counted as room ahead of a known account.
5. **Nothing at all**: refused with every reason, e.g. `no account can take a
   session: work's 5h window is full (95%, ceiling 92%); personal's week is
   nearly used (98%, ceiling 97%)`. A phone session or manager then goes to
   the account that resets first with a warning note, as before.

Reasons (on the session's stream and casa's `account_reason`), for example:

- `personal: its week resets in 16 h with 25% unused (work conserved: 50% unused, resets in 6 d; needs 2.63x pace vs 0.58x)`
- `personal: resets in 9 h with 9% unused, wasting it otherwise; work conserved (needs 1.68x pace vs work 1.13x, its 5h fill preference set aside)`
- `personal: its week resets in 3 h with 2% unused, its ceiling raised to 99.5% this close to its reset (work conserved: …)`
- `work: its 5h window is empty and its week is on pace, so work fills it first (needs 0.96x pace vs personal 1.05x)`
- `personal: work's 5h window is full (95%, ceiling 92%), so personal (its week resets in 5 d with 70% unused)`
- `work: personal has no token on this PC, so work (its week resets in 3 d with 70% unused)`

**An account with no 5-hour limit** (2026-12-14, Devon: "Stavro also works like
personal, with no 5h limit"). Nothing in the code names personal: it has no 5-hour
limit only because Ultra reports no `five_hour` window, and an absent window is no
limit. Stavro does report one, so the runner config marks it:
`{ "name": "stavro", "tokenFile": "...", "fiveHourLimit": false }`. The book then drops
its `five_hour` reading on entry (probe, rate_limit_event, saved state, a 5-hour
limit from a turn), so the 92 % gate, 97.5 % exclusion, reservation and 5h display
never apply; the weekly gates and pressure do. `work` is unchanged (no flag).
Needs a runner update on the machines that hold the account.

Decision table (work's 5-hour window resets in 2 h; personal is Ultra, no 5-hour window):

| Work | Personal | Picked | Why |
|---|---|---|---|
| 50 % used, resets in 6 d, 5h 10 % | 75 % used, resets in 16 h | personal | Devon's Thursday: personal 2.63x vs work 0.58x |
| 2 % used, resets in 7 d, 5h 0 % | 56 % used, resets in 38 h | personal | 1.95x beats work 0.99x even with work's bonus (1.48) |
| 45 % used, 4 d, 5h 0 % | 40 % used, 4 d | work | near tie: work 0.96x x1.5 beats 1.05x |
| 3 % used, 6 d, 5h 1 % | 91 % used, resets in 9 h | personal | 2026-12-10: personal would waste 9 % at its reset, so no bonus: 1.68x vs 1.13x |
| 3 % used, 6 d, 5h 1 % | 78 % used, resets in 25 h | work | outside 24 h the bonus is back: 1.13x x1.5 beats 1.31x |
| 50 % used, 4 d, 5h 50 % | 98 % used, resets in 3 h | personal | near its reset its ceiling is 99.5 %: 1.12x vs 0.88x |
| 45 % used, 4 d, 5h 50 % | 40 % used, 4 d | personal | no bonus over the 30 % floor |
| 30 % used, 3 d, 5h 95 % | 30 % used, 5 d | personal | work's 5h over 92 % |
| 98 % used, 1 d, 5h 10 % | 60 % used, 2 d | personal | work's week over 97 % |
| 80 % used, 4 d, 5h 10 % | 20 % used, 5 d | personal | work spent too fast (0.35x, no bonus) |
| 70 % used, 2 d, 5h 60 % | 98 % used, 1 d | work | personal's week over 97 % |
| usage unknown | 40 % used, 3 d | personal | known room beats unknown |
| 30 % used, 3 d, 5h 40 % | no token on this PC | work | the only account here |
| 30 % used, 3 d, 5h 89 % + 2 starts just now | 50 % used, 3 d | personal | 89 + 3 = 92 % reaches the ceiling |
| 30 % used, 3 d, 5h 95 % | 98 % used, 1 d | refused | both over a ceiling |

Settings, read from the runner's environment at start-up (shares `0.92` or
percents `92`; a bad value is ignored with a log line):
`CASA_ACCOUNT_5H_CEILING` (0.92), `CASA_ACCOUNT_WEEK_CEILING` (0.97),
`CASA_ACCOUNT_5H_FLOOR` (0.30), `CASA_ACCOUNT_FILL_BONUS` (1.5),
`CASA_ACCOUNT_FILL_MIN_PRESSURE` (0.7), `CASA_ACCOUNT_WASTE_H` (24) and
`CASA_ACCOUNT_WASTE_MIN_UNUSED` (0.02: the bonus is off while another account
resets within that many hours with more than that unused),
`CASA_ACCOUNT_NEAR_RESET_H` (12) and `CASA_ACCOUNT_WEEK_CEILING_NEAR_RESET`
(0.995), `CASA_ACCOUNT_RESERVE` (0.015),
`CASA_ACCOUNT_RESERVE_MIN` (5), `CASA_ACCOUNT_FILL` (work). The runner's
summary (`routing.policy`, `routing.accounts[].pressure`) carries the live values.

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

## Steady use of work (2026-12-07) — superseded 2026-12-09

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
this for new sessions (a running one at its limit still fails over, 2026-12-10); sessions stay **sticky** and **fail over** when their account hits a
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
   then `homepc` when it is awake. **workpc** is offline/restricted (endpoint
   security): do not work around it; it updates when it returns.
3. Optional, Devon's or on the box: remove `"account"` (and a top-level
   `"tokenFile"`) from each runner's config when convenient. Not required; the
   runner logs a deprecation line until then. Never hand-edit a live runner's
   config.jsonc as part of a casa change.
4. The Work PC has no personal token: it shows "no token on this PC" for
   personal and routes everything to work. Adding the token there (Devon's
   credential step) makes personal available within a minute, no restart.
