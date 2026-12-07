# Place arrival alerts: where the seconds go (2026-12-06)

> **Superseded for arrivals on 2026-12-07.** The 60 s fast path below was
> removed. Arrivals now fire on the first confident fix inside, with no dwell
> (Devon's decision). See `docs/place-alerts.md` "Arrival timing: no wait" and
> the resolution in `docs/investigations/vida-arrival-latency-2026-12-07.md`.
> The dwell timer (item 1) still applies to departures.

Measured read-only on CT117 (`/opt/casa/data/casa.db`, `docker logs casa-api`).
The sample: 58 away→place arrivals in `place_visits`, 2026-11-18 to 2026-12-06,
for Devon and Vida. Two of them produced real pushes inside the log window.

## Two real pushes

| Arrival | First fix inside (visit opened) | Push sent | Gap |
|---|---|---|---|
| Vida → Home, 12-06 04:07 UTC | 04:07:25.3 (HA companion fix; casa burst fix 13 s later) | 04:10:27.6 | **182 s** |
| Vida → Wolffs, 12-06 05:58 UTC | 05:58:05 (casa burst) | 06:01:27.6 | **203 s** |

## Where the seconds go (before this change)

| Stage | Typical | Evidence |
|---|---|---|
| Crossing → first fix inside the radius | 1–10 s | casa fixes: median gap to the last outside fix 10.5 s, interpolated crossing lag median 3 s (p75 8 s, n=14). HA fixes: interpolated median 1 s (n=44). Bursts sample every ~11 s. |
| Phone → server upload | 0.2–2 s for edges; **0–30 s for burst fixes** | `collector_events.received_ms − ts` for `edge arrive` is 0.2–1.8 s. `location_points` has no receive time. iOS throttles burst uploads to one per 30 s (`CollectorController.swift`), so a burst fix can wait up to 30 s. |
| **Server arrival dwell** | **180 s** | `ALERT_DEFAULTS.arriveDwellMs`, floored at `CASA_LOCATION_MIN_DWELL_SEC=180`. About 90% of the total. |
| Waiting for the next evaluation after the dwell | 0–30 s (mean 15 s) | The phone is usually silent by then, so the 30 s `tick()` decides: +2.3 s and +22.6 s in the two real pushes. |
| Decision → APNs accepted | about 1 s | Track row written 04:10:26.28, "sent" logged 04:10:27.56. No batching or coalescing. |
| APNs → phone | about 1 s | Not measured. |

**Total today: about 3–3.5 min after the first fix inside.**

Why a stopped-evidence path alone cannot fire sooner today: right after the
crossing the phone's fixes are still at driving speed (4–10 m/s, the car is
inside the 100–150 m radius). Then the burst ends and the collector goes
quiet: its cadence filter drops a stopped phone's fixes until it has moved
60 m, and the 300 s heartbeat. The first stopped fix (`slc`, speed ≈ 0)
typically arrives **118–168 s** after the crossing.

## What changed on the server (branch casa/15bb2bdd-place-arrival-alerts-why)

1. **The dwell is evaluated when it ends** (`nextDueMs()` plus a per-person
   timer in `PlaceAlerts.scheduleDue()`), not on the next 30 s tick. Saves a
   mean of 15 s and up to 30 s on every arrival and departure. No guard
   changes.
2. **Fast arrival path** (`fastArrivalOk()`). An ARRIVAL's dwell drops to
   60 s only when all of these hold:
   - at least 2 fixes in the visit, every one with known accuracy ≤ 25 m and
     inside the radius;
   - the newest fix has known speed ≤ 1 m/s, is firmly inside (depth ≥ its
     accuracy) and is ≤ 2 min old;
   - the opening fix is plausible;
   - no collector exit has been reported since the visit opened.

   Departures keep their full dwell. `judge()` still applies its stale,
   implausible and cooldown checks unchanged. Turn it off with `fast: false`.
   The health endpoint shows `place_alerts.fast_arrivals`.
   - **Replay of history:** it would have fired early on 10 of 63 arrival runs
     (saving 5–132 s, median about 55 s), with **0** false alerts. A false
     alert here means a stay shorter than 180 s that the visit machine later
     folds away. Only one such short run exists in the data, so the drive-by
     side is thinly tested.
   - **Residual risk, stated plainly:** a stop of 60–180 s at a place
     followed by leaving (a drop-off, or a long red light inside a 150 m
     place) now produces an arrival push. That stay is later folded out of
     the timeline. The push is still true ("was there, stopped"), but it
     breaks the old invariant "no alert for a stay casa later folds".

## Proposed iOS changes (not made)

Ranked by effect, then risk:

1. **One-shot fix about 30–45 s after the first fix inside a saved place,
   uploaded at once, even if the phone has not moved 60 m.** This gives the
   server the stopped evidence the fast path needs. Arrival goes from about
   180 s to about 60 s for most arrivals. Cost: one fix and one request per
   arrival. Very low risk.
2. **Upload immediately when a fix lands inside a saved place**, bypassing
   the 30 s burst upload throttle in `drainIfDue`. Saves 0–30 s, and up to
   about 300 s when iOS pauses updates. Negligible cost.
3. **Keep the first stopped fix inside a place** (skip the 60 m / 60 s
   filter for it). Saves up to 300 s when the car stops just inside the edge.
4. **Re-check an `ignored_moving` entry edge** 30–60 s later with a one-shot
   fix, instead of losing it. Today iOS never repeats that entry.
5. **An approach region** (radius + 300–500 m) per place that upgrades the
   burst to `.automotiveNavigation`. Saves 30–120 s of iOS entry lag and
   sparse fixes. Costs region slots (19 → about 9 places) and some battery.
6. Accept a cached fix ≤ 60 s old on arrival (today ≤ 30 s). Saves 2–10 s.

With 1 and 2 shipped, the expected path is: crossing → fix inside in about
5 s → stopped fix at about 40 s → push at about 60 s.

Other levers, not taken: lowering `CASA_LOCATION_MIN_DWELL_SEC` or
`arriveDwellMs` across the board would also speed up arrivals for drive-bys and
GPS blips. That weakens the guard instead of replacing it with evidence.
