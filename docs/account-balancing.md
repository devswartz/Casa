# Account balancing: which Claude account a session runs on

> **Superseded 2026-12-07** by the `steady` policy (work used up steadily over its week, personal on Ultra
> takes the rest): `docs/ops/no-default-account.md`, "Steady use of work". This document describes the
> `balanced` policy it replaced.

Status: **implemented (2026-12-04) as `balanced` without reserve or forecast**,
per Devon's answers to section 8; what the runner actually does, and how it
differs from the proposal in sections 3-7, is **section 9**. Sections 1-8 are
the design as proposed. Simulator: `tools/account-sim/` (`node tools/account-sim/run.mjs`).
Builds on worker 98d5d75b's branch (no default account; every session is
routed by availability, then sticky; a limited session moves at once).

## 1. The problem

Devon has two Claude subscriptions, **work** and **personal**, with maybe more
later. Each has two limits, reported on every model response
(`rate_limit_event`) as a utilization 0..1 plus a reset time:

| window | how it behaves | role |
|---|---|---|
| **5-hour** | starts at the first use after the last one ended, resets 5 h later | short-term **throughput** cap |
| **7-day** | resets at a **fixed instant per account** (work Wed 10:00, personal Fri 04:00 Chicago) | long-term **budget** |

Every unit spent counts against both. Measured (section 2): **one full 5-hour
window costs about 10% of a week**. A week holds 33.6 five-hour windows but the
weekly budget pays for only ~10 of them. So:

- the **weekly** budget is the scarce resource; capacity left at a reset is
  lost for good ("use it or lose it");
- the **5-hour** window decides how fast we can go right now. A heavy coding
  session (5-8 concurrent workers, 30-45 wu/h) needs more than one account's
  window can sustain (~23 wu/h for work, ~18 wu/h for personal).

Today's rule (`decide()` in `runner/src/accounts.mjs`): use-it-or-lose-it within
6 h of a weekly reset, else **the account with the lowest weekly utilization**,
gated at 97.5% for both windows. It ignores *when* each week resets and never
spreads. That produced what Devon saw: right after work's reset, work had the
most room, so everything went to work, its 5-hour window was run to 100%
again and again while it was already burning its week faster than the week
allows; later the week ran short on work, all sessions were forced onto
personal, and heavy sessions crawled on a single 5-hour window.

**Goal** (Devon): in heavy sessions, use **both** 5-hour windows so neither runs
out; in lighter work, spend from the account that is **ahead on its weekly**
(most spare for the time it has left), so that both weeks stay alive for the
next heavy session and both end their week used up, not wasted.

## 2. Signals and calibration

Available to the runner (all already collected, or derivable):

| signal | source | notes |
|---|---|---|
| `u5`, `r5`, `u7`, `r7` per account | `rate_limit_event` on every response; probe when stale | 2 decimals; stale after 30 min; a stale number can only be too low |
| reset fingerprint per account | `AccountBook.fp` | weekly reset is fixed per account |
| sessions per account, and which are busy | runner (`sessions`, turn state) | the concurrency signal |
| usage units per session | transcripts -> scanner (`unitsOf`, `usage_units` in `list_workers`) | per-session burn rate (wu/h) over the last 30 min |
| history | casa.db `claude_ratelimits` (5,200 readings since 2026-12-01), `claude_usage` (per response, since 2026-11-14) | for calibration and the demand profile |

**Calibration** (read-only on CT117, 2026-12-04). Joining usage units spent
between consecutive `rate_limit_event` readings within the same window:

| account | 5-hour window | week | week / 5 h |
|---|---|---|---|
| work | ~115 wu (from 897 wu observed) | ~1,100 wu (993 wu observed) | ~9.6 |
| personal | ~80-90 wu (204 wu observed: low confidence) | ~900 wu (223 wu observed) | ~11 |

Cross-checks from the reading timeline: work's 5-hour window went 0.08 -> 1.00
while its week went 0.24 -> 0.36 (Dec 3), 0.11 -> 1.00 against 0.57 -> 0.66 (Dec
4): a full window ≈ 9-13% of the week. Per active session: median ~3-7 wu/h,
heavy hours with 5-8 sessions 25-45 wu/h.

Honest caveats:
- **wu is a proxy.** casa's weights are list prices, not Anthropic's meter.
  Personal's Nov 25-30 usage ran on `claude-opus-5`, whose cache-read weight
  (0.5 vs 0.2) makes the same work look 1.5-2x bigger; with those weights
  personal's week would look like ~1,600 wu. The profile below re-weights
  opus-5 rows at opus-5-5 weights. Plan sizes are known only to ±25%.
- **Opus / Sonnet 5.6** (agents' default from 2026-12-21) have their own weight rows,
  the same list prices as 5.5 (Opus 4/20, cache read 0.2; Sonnet 2/10, cache read 0.1;
  checked against Claude Code 2.1.354's own cost figures). Without them `claude-opus-5-6`
  would fall to the dearer `claude-opus-5` row by prefix. casa seeds new rows into
  `claude_usage_weights` on start (existing rows are left alone).
- **Usage outside casa runners** (claude.ai, phone app) counts against the
  limits but not in `claude_usage`; it is absorbed into the ratios above.
- **Demand history is censored**: while an account was limited, demand did not
  show up as usage. The profile understates heavy-session demand.
- The **policy does not need wu at all** except for the 5-hour ratio. It works
  on utilizations; the one learned number is each account's `F` (wu per 5-hour
  window), estimable online exactly as above (regression of Δu5 on usage units).

## 3. Pace

**Per-account pace factor** (Devon): `pace_i = u7_i / elapsed_i`, where
`elapsed_i = 1 - (r7_i - now) / 7d` is the fraction of **that account's own**
week gone. 1.0 = exactly on pace; > 1 burning faster than the week allows; < 1
spare. In the first 6 h of a week `elapsed` is floored at 1/28, so a fresh week
reads high rather than infinite.

- **Goal state: the pace factors match.** Light work goes to the account with
  the **lowest** pace factor, so they converge. Heavy demand may skew them,
  because both accounts are drawn on.
- **Different reset days** are handled because each pace is computed in its
  own window. The subtlety: a low pace on an account that **resets soon** is
  capacity about to be lost (use it now); a low pace with **days** to go is
  reserve (keep it for the next burst). The design treats the first as
  *urgent* and the second as *reserve* (section 5).

**Global pace** (to show on the Usage page as "ahead of / behind schedule"):

    G = Σ u7_i · W_i  /  Σ elapsed_i · W_i

with `W_i` each account's weekly capacity (work ~1,100 wu, personal ~900 wu).
G > 1: the household is burning faster than its weeks allow; G < 1: spare.
Live, 2026-12-04 18:22 UTC: work 66% used, 30% of its week gone (pace 2.2);
personal 9% used, 5% gone (pace 1.8, floored); **G = 2.15, far ahead of
schedule.**

G modulates the policy: G < 0.9 (behind) -> use freely, run 5-hour windows full,
drop the reserve to half; 0.9-1.1 -> normal; G > 1.1 (ahead) -> conserve: show a
warning on the Claude page, suggest lighter models (Sonnet for workers) and
fewer parallel workers. The router itself cannot create capacity; in overload
the simulator shows every policy within 2 points of each other (section 6), so
the only real lever then is demand, which is Devon's / the manager's call.

## 4. Demand profile and forecast

`tools/account-sim/profile.mjs` builds an hour-of-week profile from
`claude_usage` (household total, America/Chicago), 4-hour blocks, with
shrinkage: `est = (Σx + K·prior) / (n + K)`, prior = the same time of day
pooled over all weekdays (itself shrunk to the overall mean), K = 2 days.
**Only 17 days of history** (2026-11-18 .. 2026-12-04, 2-3 samples per cell),
so each cell is 50-60% its own data, the rest the time-of-day shape. Treat it
as a rough shape, not a prediction of any given day.

```
Demand profile, wu/h (household, America/Chicago), 17 days of history
        00-04  04-08  08-12  12-16  16-20  20-24    day total   evidence
Mon       4.6   12.1   12.6   10.2   10.2    7.4       229 wu   2 days (conf 0.50)
Tue       5.5   10.3   17.7   13.7   11.0    9.5       271 wu   2 days (conf 0.50)
Wed       8.1   14.8   12.2   13.2   10.3    9.2       271 wu   3 days (conf 0.60)
Thu       3.6   11.8   10.9   10.4    7.7    4.4       195 wu   3 days (conf 0.60)
Fri       6.8   13.2   15.1   11.7    5.8    7.4       240 wu   3 days (conf 0.60)
Sat       9.3   12.8   13.6   16.2   12.9    7.9       290 wu   2 days (conf 0.50)
Sun       4.6   15.4    9.9   13.3    6.9    6.1       225 wu   2 days (conf 0.50)
all       6.3   12.8   12.9   12.5    9.3    7.5       245 wu   (time-of-day prior)
expected week: 1721 wu; overall mean 10.2 wu/h
```

Daily totals vary 50..495 wu. Usage runs round the clock (agents work
overnight); the heaviest blocks are mornings and Saturday/Tuesday daytime.
Demand is rising: the last 7 days were **~2,350 wu**, 37% above the profile's
week and above the combined nominal capacity (~2,000 wu/week). Recent weeks
should weigh more once there is history (an exponential weight per week).

**Forecast for the rest of this week** (from 2026-12-04 18:22 UTC, the profile
as demand):

| account | used | week gone | pace | spare | resets | expected household demand before then | projected unused at reset |
|---|---|---|---|---|---|---|---|
| work | 66% | 30% | 2.20 | ~374 wu | Wed Dec 9 10:00 | ~1,226 wu | 0 |
| personal | 9% | 5% | 1.81 | ~819 wu | Fri Dec 11 04:00 | ~1,605 wu | 0 |

Projected: **no waste; a shortfall of ~30 wu before work resets Wednesday**
even at the (lower) profile rate; at last week's rate, ~500 wu short. Expect
throttling Mon-Wed unless demand drops: a conserve warning would be on now.

Uses in the policy: (a) **use-it-or-lose-it by forecast**: an account is urgent
when its spare exceeds 90% of what it could absorb before its reset if it took
*every* expected unit (capped by its 5-hour windows); (b) **reserve by
forecast**: hold back on each account the expected *overflow* (demand above
what one 5-hour window sustains) before its reset, split across the other
accounts, capped at 50%.

## 5. Proposed algorithm: `balanced`

One rule handles light and heavy, with no separate demand classifier: rank
accounts by weekly priority, and let each take new sessions only up to what
its **5-hour window can sustain until it resets**; past that, demand is heavy
and spills over (water-fill) to the others. The demand level shown to Devon
(light / heavy) is simply "is anything overflowing".

Per account `i` (all from the evaluation the runner already builds):

    eligible_i  = token ok, no fault, fresh, u5 <= 97.5%, u7 < 100%
    pace_i      = u7_i / max(elapsed_i, 1/28)
    load_i      = Σ est. burn of its running sessions (wu/h; 30-min burn, or 6 wu/h for a new one)
    sustain_i   = (1 - u5_i) · F_i / hours_until_5h_reset_i     (a 5-hour window not yet started: F_i / 5)
    reserve_i   = 0 if r7_i within 6 h; else forecast overflow share (fixed 10% without a forecast) × (G < 0.9 ? 0.5 : 1)
    urgent_i    = r7_i within 6 h, or (forecast) spare_i > 0.9 · what i could absorb before r7_i

Order for a new session:
1. **urgent** accounts, earliest weekly reset first (use it or lose it);
2. **free** accounts (spare above their reserve), **lowest pace first**, with
   hysteresis: the current primary stays first unless another's pace is lower
   by more than 0.05 (stable reasons, no flip-flopping);
3. **held** accounts (inside their reserve), most spare first.

Choose the first account in that order with `load_i + rate_new <= 0.9 · sustain_i`.
If none fits, demand is **heavy**: choose the account minimizing
`(load_i + rate_new) / sustain_i × clamp(pace_i, 0.5, 2)`: water-fill across
**all** eligible accounts, reserve included (the reserve exists for exactly
this), with a weekly-poor (high-pace) account loaded least.

**Stickiness.** A running session stays put; each move re-reads its context
uncached (~1.2 wu for 150k tokens of Opus). **New sessions are the balancing
lever.** A session moves only when its account is actually limited, and not
even then if the 5-hour window resets within 20 minutes (waiting is cheaper).
Planned moves ahead of exhaustion were simulated (`+move`) and **did not pay**:
more switches, no less blocking. Not recommended.

**No account below 0 / pinned.** Pinned mode (Devon's choice) is unchanged; hard
exclusions are unchanged (token missing, fault, 5-hour > 97.5%, week used up,
stale and unprobeable).

### Integration with `decide()`

Keep it a pure function, same contract as today's (`{account, reason}` or throw):

    decide(evals, { mode, tz, now, lastUsed, primary, params, forecast, globalPace, rate })
      evals[i]: existing fields + u5, r5 (ms|null), load (wu/h), F (learned wu/5h), W (learned)
      returns { account, reason, level: 'light'|'heavy', primary }   // primary fed back next call (hysteresis)

`AccountBook` additions: `load(name)` from its session map and each session's
recent usage units (the runner already scans them); `F`/`W` learned from
`snaps` + usage units (regression, falls back to 100/1,000 wu); the forecast
profile pulled from casa daily (`/api/v1/claude/usage/profile`, new) or none.
`reason` keeps today's style, e.g. *"personal: lowest pace (0.8 vs work 1.4);
work held for bursts"*, *"heavy: work's 5-hour window can sustain 23 wu/h and
carries 30; personal takes the overflow"*.

### Edge cases

- **Unknown / stale usage**: as today: probe first; a stale account is never
  preferred on its (too low) numbers; if no account has known room, the
  least-recently-used unknown one (98d5d75b's rule). Its load/sustain are not
  trusted: treat it as `held`.
- **One account refused / limited / faulted / token missing**: simply not
  eligible; everything flows to the rest, reason shown.
- **Different reset days**: built in (pace per own week; urgency by own reset).
- **3+ accounts**: nothing pair-specific; the reserve's overflow is split over
  `N-1` accounts. Simulated (section 6).
- **Granularity**: `u5`/`u7` come in whole percent; one percent of a 5-hour
  window ≈ 1 wu, of a week ≈ 10 wu. Pace below a 1-point difference is noise:
  that is what the 0.05 hysteresis band absorbs. Unknown plan sizes enter only
  through `F`; the sensitivity runs show the ranking holds for week/5 h ratios
  6..15.
- **A reset passed since the last reading**: stale (as today), probe.
- **Reading right after a weekly reset**: pace floor 1/28 avoids division blow-up;
  the old "868% projected" failure came from extrapolating burn over a week,
  which this design never does (burn is used only over the current 5-hour window).

## 6. Simulator results

`tools/account-sim/`: 1-minute steps over 14 days, calibrated accounts (work
115/1,100 wu, personal 90/900, a hypothetical third 115/1,100 resetting Sun),
bursty sessions shaped by the profile (4-8 wu/h each, 40-150 min, busy and quiet
blocks, a random day multiplier), fixed arrival times so every policy faces the
same demand; 6 seeds per cell. Limits are enforced every minute (tests). Policies:

- **most-room**: today's rule (with 98d5d75b's move-at-limit).
- **waterfill**: most 5-hour headroom; ignores the week.
- **pace**: lowest pace factor; concentrates, never spreads.
- **balanced**: section 5 with a fixed 10% reserve.
- **balanced+fc**: section 5 with the forecast reserve and urgency.
- **balanced+fc+move**: plus planned moves before a window runs dry.

`blocked h` = session-hours a session wanted to run and could not (throttling);
`5h exh` = 5-hour windows run to 100%; `wasted` = weekly capacity unused at resets.

| scenario (demand vs capacity) | metric | most-room | waterfill | pace | balanced | **balanced+fc** | +move |
|---|---|---|---|---|---|---|---|
| heavy days (62%) | blocked h | 9.2 | **3.7** | 7.9 | 5.5 | 5.3 | 5.1 |
| | 5h exh | 7.5 | 4.0 | 7.0 | 4.0 | **3.8** | 4.0 |
| | wasted | 30% | 29% | 28% | 29% | **27%** | 27% |
| | switches | 44.5 | 16.8 | 32.8 | 11.3 | **9.7** | 18.3 |
| mixed, profile (102%) | blocked h | 628 | 334 | 301 | 295 | **284** | 309 |
| | 5h exh | 9.5 | 4.2 | 4.3 | **2.2** | 2.7 | 3.0 |
| | wasted | 9% | 6% | 5% | 6% | **4%** | 4% |
| | switches | 24.2 | **2.5** | 14.0 | 6.0 | 9.5 | 15.7 |
| three accounts (108%) | done | 93.6% | 96.0% | 96.0% | 96.6% | **96.6%** | 96.4% |
| | blocked h | 4,209 | 2,253 | 2,596 | **2,028** | 2,059 | 2,137 |
| | wasted | 12% | 6% | 4% | 5% | **3%** | 3% |
| | switches | 202 | 102 | 150 | **87** | 91 | 114 |
| last week's level (143%) | done | 82.9% | **85.0%** | 84.0% | 84.4% | 84.5% | 84.2% |
| live state Dec 4 (107%) | done | 92.8% | 93.1% | 92.7% | 92.8% | 92.8% | 92.7% |
| light (42%) | all | no throttling for any policy; waste 43-47% is unavoidable (demand < capacity) |

Full tables, including all-limited hours, weeks run out and forced/planned
moves: `node tools/account-sim/run.mjs`.

**What the numbers say**

- In the realistic range (60-110% of capacity) **balanced+fc** is best or
  near-best on every metric at once: **55% less throttling than today**
  (mixed: 628 -> 284 session-hours), **~3.5x fewer 5-hour exhaustions**
  (9.5 -> 2.7), **half the waste** (9% -> 4% of weekly capacity), **60% fewer
  switches** (24 -> 9.5). With three accounts it completes 3 points more work.
- **waterfill** throttles least on pure burst days (it spreads everything) but
  ignores the weeks: more waste, and it is the policy that recreates Devon's
  problem when weeks are uneven. **pace** keeps the weeks matched and wastes
  little, but concentrates bursts on one window (7 exhaustions in heavy days,
  like today's). **balanced** is the combination: pace order in light demand,
  spreading in heavy.
- The forecast adds a little (waste 6% -> 4%, mixed) but not much yet: 17 days
  of history. Worth keeping; it improves with data, and costs nothing when absent.
- **Overload** (last week's level, and the live state): all policies within
  ~2 points; routing cannot create capacity. Here the global-pace warning
  (conserve) is the lever, not the router.
- **Planned moves** (+move) cost more switches and did not reduce throttling.
- **Sensitivity**: with the true week/5 h ratio 6 or 15 instead of the assumed
  10, or personal's plan 2x larger than assumed, the ranking holds (balanced
  and balanced+fc stay best on throttling and switches; most-room worst). With
  personal 2x bigger, everything fits and balanced needs ~2 switches in 14 days
  vs 29 for most-room.

Not simulated: the global-pace modulation (reserve halved when G < 0.9; the conserve
warning), and stale/unknown readings (the runner's existing probe logic covers those).

Limits of the model: sessions burn at a constant rate (real turns are spiky);
demand does not react to throttling (in reality Devon waits or does
something else); the switch cost is a guess (1.2 wu); usage outside casa is
ignored; plan sizes are ±25%.

## 7. Recommended defaults

| parameter | value | why |
|---|---|---|
| hard gates | 5-hour > 97.5%, week ≥ 100% | unchanged |
| use-it-or-lose-it | within 6 h of reset, or forecast says it cannot be spent | unchanged + forecast |
| pace floor | elapsed ≥ 1/28 (6 h) | no blow-up right after a reset |
| pace hysteresis | 0.05 | ~ the reporting granularity at mid-week |
| fill margin | take new sessions up to 90% of a window's sustainable rate | headroom for burn spikes |
| new-session burn estimate | 6 wu/h, then the session's own 30-min burn | median active worker |
| reserve | forecast overflow share, capped 50%; 10% (≈ one 5-hour window) without a forecast; halved when G < 0.9 | keeps both windows for the next burst |
| move at limit | yes, unless the 5-hour window resets within 20 min | 98d5d75b's behaviour, plus the wait |
| planned moves | **off** | simulated: no gain, more switches |
| global pace bands | < 0.9 behind (use freely), > 1.1 ahead (warn, conserve) | shown on the Usage page |
| F / W | learned per account from readings + usage units; fallback 100 / 1,000 wu | calibrated: work 115/1,100, personal ~90/900 |

## 8. Questions for Devon

1. **Adopt `balanced` with the forecast** (recommended), and drop planned
   moves? Implementation is a new pure `decide()` in the runner plus a load and
   capacity estimate; nothing else changes for sessions.
2. **When the household is ahead of schedule (G > 1.1, as now at 2.15)**, should
   casa only warn, or also act: e.g. default new workers to Sonnet, or cap
   parallel workers? (The router alone cannot fix overload.)
3. **Reserve size**: hold ~one 5-hour window's worth (10%) on the weekly-richer
   account for bursts, or let light work spend down to 0 and accept slower
   heavy sessions late in a week?
4. **Plan sizes**: are work and personal the same plan? If you know (e.g. Max
   5x vs 20x), the capacities can be set instead of learned; personal's numbers
   rest on few readings.

## 9. As implemented (2026-12-04)

Devon's answers to section 8: (1) adopt `balanced`, drop planned moves;
(2) **no warnings and no conserve actions** when the household is ahead of
schedule (no Sonnet default, no worker cap): the policy only routes;
(3) **no reserve** on any account (the forecast is not used for routing);
(4) work and personal are both **Claude Max**: no plan sizes are hard-coded,
capacities are learned per account from readings with one shared prior.

`decide()` / `assess()` in `runner/src/accounts.mjs` (pure; unit tests in
`runner/test/balanced.test.mjs`):

1. **Gates unchanged**: token missing (unavailable here), bad token, fault,
   5-hour > 97.5%, week used up, a refused window not yet reset are excluded;
   a week at ≥ 97.5% is left alone unless it resets within 6 h; stale or
   unchecked accounts are probed first; with no known room the least recently
   used unknown account; nothing: refused with every reason. Pinned is pinned.
2. **Use it or lose it**: an account whose week resets within 6 h and has
   room comes first, earliest reset first (as before).
3. **Light / medium demand**: the account with the **lowest pace**
   (`u7 / max(elapsed of its own week, 1/28)`): "most spare for its week".
   The account that took the last new session keeps that place unless
   another's pace is lower by more than **0.05** (no flip-flopping). An
   account at **≥ 95%** of its week with days to go is used by light work only
   when no other has more (Devon's 2026-12-02 rule: do not run a week out a
   day early while another account has plenty; this is the old 97.5% gate
   softened for light work, **not** a reserve: heavy demand still uses it).
4. **Heavy demand**: when the preferred account's 5-hour window cannot carry
   what runs there plus one more session within 90% of what it can sustain
   until its reset, new sessions are **water-filled**: the account whose
   window would be least full with one more, weighted by
   `clamp(pace, 0.5, 2)` so the account burning its week fastest takes the
   least; a window that would run dry before its reset (fill > 1) only after
   every window that would not.
5. **Demand level** (`light` / `medium` / `heavy`), shown on the Machines
   card: the preferred account's fill = (load + one session) / sustain, with
   hysteresis: heavy above 0.9 and until it drops under 0.75; medium above 0.6
   and until under 0.5. Load = the measured 5-hour burn over the last 45 min,
   or busy sessions × per-session cost, whichever is more.
6. **Stickiness unchanged**: a running session stays on its account and moves
   only when that account is at its limit (the existing move-at-limit path).

**Units.** The runner never needs usage units: everything is in shares of
each account's own 5-hour window per hour. `sustain = (1 - u5) / hours to the
5-hour reset` (an unstarted window: 1 per 5 h). The per-session `cost` is
learned per account (`AccountBook.costOf`): across each 15-90 min stretch
inside one 5-hour window, the rise in 5-hour utilization per hour per busy
session, shrunk toward **one prior for every account** (0.05 of a window per
session-hour, ≈ 6 wu/h of a ~115 wu window) with weight 8 samples, newest 40
samples. The calibration's ~1,100 vs ~900 weekly units are therefore not a
tier: if personal's windows really are smaller, its learned cost rises and
the router sees it.

**Reasons** (on the session's stream and casa's row, `account_reason`), e.g.
*"personal: most spare for its week (9% used, 5% of its week gone: ahead) vs
work 66% used, 30% of its week gone (ahead)"*, *"work: both windows needed:
spreading (work 5-hour 20%, 2 busy, ahead for its week) vs personal 5-hour
70%, 3 busy, behind"*, *"…: use it or lose it"*.

**Casa** shows the router's view read-only: each account card on the Usage
list says *Behind its week* / *On pace for its week* / *Ahead of its week*;
each machine card says *Demand now: light · Work ahead of its week ·
Personal behind its week*. No pace factors, no warnings. An older runner
sends no `routing` and nothing is shown; a new runner with an older casa: the
extra field is ignored.

**Not implemented** (by decision): the forecast reserve and forecast
urgency, the global-pace warning and conserve actions, planned moves, the
20-minute "wait for the 5-hour reset instead of moving" (the runner's move at
limit is unchanged). `profile.mjs` / `globalPace` remain in the simulator for
the doc only.

### Simulator check (no reserve, no forecast)

The simulator's `balanced` **is** the runner's `decide()`, imported
(`tools/account-sim/test/parity.test.mjs` runs it through a spy and checks
it is the same call for call). Divergences, by construction: the simulator
sees every reading (the probe / unknown path never runs); `balanced` uses the
converged learned cost (`6 wu/h ÷ F`) and the sessions' summed rates as burn,
`balanced/prior` the shared prior and no measured burn (a runner with no
readings yet). 6 seeds per cell, `node tools/account-sim/run.mjs`:

| scenario (demand vs capacity) | metric | most-room (old rule) | waterfill | pace | **balanced (runner)** | balanced/prior | design (10% reserve) | design+fc |
|---|---|---|---|---|---|---|---|---|
| heavy days (62%) | blocked h | 9.2 | **3.7** | 7.9 | 5.5 | 5.8 | 5.5 | 5.3 |
| | 5h exh | 7.5 | 4.0 | 7.0 | 4.8 | 4.8 | 4.0 | **3.8** |
| | wasted | 30% | 29% | 28% | 29% | 29% | 29% | **27%** |
| | switches | 44.5 | 16.8 | 32.8 | 15.5 | 17.2 | 11.3 | **9.7** |
| mixed, profile (102%) | blocked h | 628 | 334 | 301 | 305 | **277** | 295 | 284 |
| | 5h exh | 9.5 | 4.2 | 4.3 | 2.8 | 2.3 | **2.2** | 2.7 |
| | wasted | 9% | 6% | 5% | 6% | 6% | 6% | **4%** |
| | switches | 24.2 | **2.5** | 14.0 | 5.2 | 5.0 | 6.0 | 9.5 |
| live state Dec 4 (107%) | done | 92.8% | 93.1% | 92.7% | **93.1%** | **93.1%** | 92.8% | 92.8% |
| | switches | 166 | 141 | 159 | 137 | **137** | 156 | 156 |
| three accounts (108%) | blocked h | 4,209 | 2,253 | 2,596 | 2,185 | 2,078 | **2,028** | 2,059 |
| | wasted | 12% | 6% | 4% | 5% | 5% | 5% | **3%** |
| | switches | 202 | 102 | 150 | 105 | 90 | **87** | 91 |
| last week's level (143%) | done | 82.9% | 85.0% | 84.0% | **85.2%** | 85.1% | 84.4% | 84.5% |
| light (42%) | all | no throttling for any policy; 43-47% waste is unavoidable | | | | | | |

**Balanced (as implemented, no reserve, no forecast) beats the old
most-room rule on every realistic scenario at once**: mixed weeks 628 -> 305
blocked session-hours (-51%), 9.5 -> 2.8 five-hour exhaustions, waste 9% ->
6%, switches 24 -> 5; heavy days 9.2 -> 5.5 blocked h, 44.5 -> 15.5 switches;
three accounts 4,209 -> 2,185 blocked h, waste 12% -> 5%. Against the doc's
reserve/forecast variants it is within noise on throttling and 5-hour
exhaustions; what the forecast reserve still buys is ~2 points of weekly
waste (mixed 6% -> 4%), the price of Devon's "no reserve". `balanced/prior`
(no learned cost yet) is as good or slightly better than the converged
`balanced`: the learned cost is not load-bearing. Sensitivity (true week/5 h
ratio 6 or 15, personal's plan 2x bigger): the ranking holds; with personal
2x bigger balanced needs ~3 switches in 14 days vs 29 for most-room.
