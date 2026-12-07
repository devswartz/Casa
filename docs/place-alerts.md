# Place alerts

Code: `src/place-alerts.ts`. Tests: `test/place-alerts.test.mjs`,
`test/place-alerts-early.test.mjs`.

## Arrival timing: no wait (2026-12-07)

Devon's decision: *"I want the same crossing into home to fire the
notification, no wait. I don't care about drive-bys."* Background:
`docs/investigations/vida-arrival-latency-2026-12-07.md`.

**Rule (`earlyArrival()`).** An ARRIVE alert for any saved place goes out on
the **first confident evidence of being inside**, from whichever source has it
first:

| Evidence | Confident when |
|---|---|
| A fix in the open visit at that place, from casa:ios **or** the HA tracker (`People.arrivalEvidence()`) | accuracy known, ≤ 25 m, and the whole accuracy circle inside the radius (depth inside ≥ accuracy). The same per-fix rule the old fast path used. |
| A collector **entry edge** for that place carrying a fix (`People.entryEdge()`, reasons `arrive` / `ignored_moving` / `ignored_outside`) | the same test on the edge's fix, the edge ≤ 2 min old, no exit edge after it, and no stored fix newer than it (a newer fix is the better witness). A stored entry edge wakes the engine (`People.onEntryEdge`), because it can reach casa before any point does. |

There is no dwell, no speed test and no fix count. The push's time is the
visit's first fix inside, or the edge's time. A coarse fix inside (say ±60 m)
does not fire, and the next good one does. If no confident fix ever arrives,
the old 180 s dwell still confirms the arrival as a fallback.

**One alert per visit (hysteresis).** The track row (`place_alert_track`, new
columns `announced`, `announced_name`, `announced_ms`, `out_since`) remembers an
announced arrival, so these do not alert again:

- **The dwell's own confirmation.** When `step()` later confirms the same
  arrival (180 s), it is not sent a second time.
- **GPS jitter at the edge.** The visit machine already holds the place until
  radius + `CASA_LOCATION_EXIT_MARGIN_M` (50 m). On top of that, an announced
  arrival **re-arms** only after the newest fix has been **confidently
  outside** (beyond radius + max(50 m, its accuracy)) for **3 min**
  (`rearmMs`). Any sighting back inside, or a fix in the margin band, resets
  that clock. A **leave alert** for the place re-arms it too.
- **Judge's cooldown** (unchanged): one push per (person, place, kind) per
  15 min. So a drive-by and a real arrival at the same place within 15 min
  give one alert. The second is counted as `duplicate`.

The announcement survives a restart (it is in SQLite), so a deploy cannot
announce an arrival twice.

**Drive-bys alert, by choice.** The old guarantee, "an alert never fires for
a stop the timeline later folds away", is **dropped for arrivals only**. A
drive-through or a one-minute drop-off now gets an arrival push. No leave
push follows it, because the stay was never confirmed. **Leaves keep that
guarantee.** A departure still needs the full 180 s dwell, floored at
`CASA_LOCATION_MIN_DWELL_SEC`.

**Leaves: unchanged**, with one pairing rule. If someone is still
*confirmed* at A when they arrive at B, which happens on a hop of under
3 min, and the visit machine already has them out of A, then "left A" is sent
immediately before "arrived B". It is not sent after it. Before this change,
the dwell sent the pair together at B + 180 s.

**The timeline is untouched.** `place_visits`, dwell merging and
`CASA_LOCATION_MIN_DWELL_SEC` are not read or written differently. Only the
alert timing changed.

**Arrived together** (below) is decided at the moment of the early arrival.
If the other person's phone reports a minute later, the first arrival has
already been sent, and the second is suppressed as "crossed in together".

**Delivery.** `Push.sendToUser()` sends to all of a user's devices in parallel.
It used to send one at a time (about 1 s each, about 5 s for six devices).
Tokens are tallied and pruned exactly as before.

**Visible.** `place-alerts: early arrival vida at Home 0 s after the first fix
inside (fix, ±3 m, 4 m inside)` is logged. `/api/v1/health` →
`place_alerts.early_arrivals` counts them (this replaces `fast_arrivals`).
`PlaceAlerts({ early: false })` restores the old dwell-only behaviour.

**Replay** (CT117 DB, 12-03 → 12-07, old engine against new): see the
investigation doc's resolution.

# Arrived together

Code: `src/place-alerts.ts` (`arrivedWith()`, `TOGETHER_DEFAULTS`, `PlaceAlerts.togetherCheck()`).
Tests: `test/place-alerts.test.mjs` (section "arrived together").

## What Devon asked for (2026-12-06)

When Devon and Vida arrive at a place **together**, neither is notified about
the other's arrival. When one is already there and the other arrives later,
the one at the place is still told, as before. Arrival alerts stay
**immediate**: there is no hold or grace delay.

## The rule

Decided at the instant a person's arrival is announced (since 2026-12-07,
the first confident fix inside; see "Arrival timing" above), from the other
person's current state. Applies only
to **arrivals** of **people** (members with an HA `person`). Pets are never held
back and never count as a companion. Leave alerts are untouched.

The other person counts as arriving together when either of these holds:

| Case | Condition |
|---|---|
| Crossed in together | The visit machine has them in the **same place**, their visit there began no more than `crossMs` (3 min) before this arrival (or any time after it), and their newest fix is not stale (`maxAgeMs`) and was not implausible |
| Nearby | They are **not** in the place, but their newest fix is ≤ `freshMs` (2 min) old, accuracy ≤ `nearM` (or unknown), and within `nearM` (150 m) of the place's **edge** (distance to centre minus radius) |

Otherwise the alert goes out at once, as before. In particular:

- **Already inside** (in the place since more than `crossMs` before) → sent.
- **Far**, **stale or unknown position**, **paused** → sent. Unknown never
  suppresses anything ("never act on bad data").

When an arrival is suppressed, the partner's own arrival at that place is
remembered as "together" for `rememberMs` (10 min), so it is suppressed too
when it is confirmed shortly after (the case where the partner was parked
outside). The memory is consumed by that one arrival.

Constants (`TOGETHER_DEFAULTS`): `nearM 150`, `freshMs 2 min`, `crossMs 3 min`,
`rememberMs 10 min`. `PlaceAlerts` accepts `together` in its deps to override.

## Order of the gates

Early arrival / step (dwell) → judge (stale / implausible / duplicate) → **arrived together**
→ recipients (permission, per-viewer toggles, quiet hours) → delivery. Only an
arrival that would otherwise be sent is checked, so a stale backlog can never
create a suppression. A suppressed arrival still sets the per-event cooldown,
like a sent one.

## Visible, not silent

Each suppression is logged (`place-alerts: devon arrive Home not sent (arrived
together with vida, nearby)`), counted in `counts.together` (in
`/api/v1/health` → `place_alerts`), and kept in `recent` with verdict
`together`. If reading the companion's state throws, the check logs
`arrived-together check FAILED` and the alert is **sent**.

## Restart

Nothing is held, so nothing can be lost. The 10-minute partner memory is
in-process only: after a restart the partner's later arrival is decided by
the rules above alone, which fails toward **sending** (a test pins this). The
"crossed in" rule needs no memory and keeps working across a restart.

## Open questions

- 150 m / 2 min / 3 min are first guesses. A phone that goes quiet in the car
  can leave the companion's newest fix older than 2 min; then the alert is
  sent (safe direction). Widen `freshMs` if Devon still gets "Vida arrived"
  while they were together.
- Other arrival-ish pushes (Fun "homecoming" cheer is decoration on the same
  push; Drive summary "made it to Work"; Smart alerts "about N min from Home")
  are separate features and are **not** covered by this rule.
