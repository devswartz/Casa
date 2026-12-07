# Why Vida's "arrived Home" push came minutes late (2026-12-07)

Devon's question: *"Why did Vida's location ping her arrival to my phone about
four minutes after she actually arrived?"*

The alert was **"Home sweet home! Vida is at Home 🏠"** on 2026-12-07. It was
her most recent arrival.

## Short answer

1. Her iPhone saw her cross into Home within about a second of it happening
   (15:31:12 CST). casa received that report 0.2 s later.
2. casa then **waited on purpose for exactly 3 minutes**. That is the arrival
   dwell, which guards against drive-bys and GPS blips. There is a faster
   60‑second path, but it was refused: her last fix was 1.75 m/s and the rule
   requires 1.0 m/s or less. Her phone then sent no new fix until after the
   3 minutes were up.
3. APNs accepted the push for all six of Devon's registered devices at
   15:34:17, **3 min 05 s after she crossed the boundary** and 2 min 44 s after
   she was in the driveway. casa's data cannot explain the rest of the
   "four minutes". APNs → handset delivery time is not recorded anywhere.

## Method and sources

- The live DB `/opt/casa/data/casa.db` on CT117 was copied with
  `sqlite3 .backup` and only read, through a `mode=ro` connection. Nothing was
  written to the live DB.
- Tables used: `location_points`, `collector_events` (it has both the phone's
  clock `ts` and casa's clock `received_ms`), `place_visits`, `places`,
  `place_alert_track`, `place_alert_prefs`, `phone_health`, `devices`,
  `device_creds`.
- `docker logs --timestamps casa-api` on CT117 supplied the ingest request
  times and the `place-alerts: sent …` line. casa writes no push row to the DB.
  `audit` has no push entries, and `ha_notify_log` covers only HA-originated
  notifications.
- The live code is `c9cf4a5` (`/opt/casa` HEAD). It is the same commit this
  branch is based on, so the code quoted below is the code that ran.
- Times are **UTC**, with CST (UTC−6) in brackets where it helps. The `Home`
  place is 43.44001, −88.19169, **radius 100 m**. "dist" is the haversine
  distance from the place centre. Depth inside = 100 − dist.

## Timeline (to the second)

| UTC | CST | What | Source | Evidence |
|---|---|---|---|---|
| 21:24:41.039 | 15:24:41 | Phone reports a geofence **exit** from Wolffs (received 21:24:41.250) | casa:ios `collector_events` #1434 | |
| 21:25:32.586 | 15:25:32 | `casa-api` container restarted (deploy of c9cf4a5) | `docker inspect` StartedAt | Not a factor: the alert track is in SQLite, and the dwell timer is re‑armed on the next point. |
| 21:27:42.628 | 15:27:42 | Push "Vida left Wolffs — safe travels 🚗" → devon (6 devices) | container log | Leave dwell: 21:24:41 + 180 s. |
| 21:30:53 | 15:30:53 | fix, dist **208 m**, 15.7 m/s, ±3.5 m | casa:ios burst #5081 | |
| 21:31:04 | 15:31:04 | fix, dist **159 m** (59 m outside), 10.3 m/s, ±4.1 m | casa:ios burst #5082 | Uploaded in the 21:31:06.2 ingest. |
| *≈21:31:11* | | **She crosses the 100 m boundary** (interpolated between the two fixes on either side) | | |
| 21:31:12.061 | 15:31:12 | iPhone **CLMonitor Home entry** edge. Phone clock 21:31:12.061, **received 21:31:12.219** (0.16 s). Fix 96 m, 9.5 m/s, ±2.9 m. Phone verdict `ignored_moving` | casa:ios `collector_events` #1438 | `CollectorBurstPolicy.arrival()` ignores an entry above 5 m/s. Only the phone's burst handling is affected: casa's server does not use edges to confirm arrivals. |
| 21:31:12.335 | 15:31:12 | HA Companion `device_tracker.vidas_phone` reports 96 m, ±2.9 m (the same CoreLocation fix). **This opens the Home visit: `arrived_ms` = 1796679072335** | `ha:device_tracker.vidas_phone` `location_points` #5083; `place_visits` #307 | The HA timestamp is HA's `last_updated`. A casa:ios fix would have opened it 3 s later (21:31:15). Negligible. |
| 21:31:15 | 15:31:15 | fix, dist **65 m** (35 m inside), 10.8 m/s, ±3.3 m | casa:ios burst #5084 | Uploaded in the 21:31:23.8 ingest (batched; the phone drains every 30 s). |
| 21:31:34 | 15:31:34 | fix, dist **10 m** (90 m inside), **1.75 m/s**, ±3.4 m: in the driveway, still rolling | casa:ios burst #5085 | Uploaded in the 21:31:54.3 ingest. **The last fix before the dwell ended.** |
| 21:32:12.3 | 15:32:12 | **Fast arrival path checked and refused.** Visit is 60 s old, 3 fixes all ±≤25 m and inside, but the newest fix is 1.75 m/s > `maxSpeedMps` 1.0 | computed from `fastArrivalOk()` | Reproduced from the DB rows; see below. |
| 21:34:12.385 | 15:34:12 | **Dwell completes.** Per-person timer fires at `arrived_ms + 180 000 + 50 ms`; `place_alert_track` for vida → `home`, `updated_ms` **1796679252388** (21:34:12.388) | `place_alert_track` | Matches `arrived_ms + 180 s + 50 ms` to the millisecond. |
| 21:34:17.909 | 15:34:17 | `place-alerts: sent "Home sweet home! Vida is at Home 🏠" to devon (6 devices)` | container log | All six APNs replies were < 400 (accepted). A failure would have logged `delivery FAILED`. The 5.5 s gap is six sequential sends, each opening a new HTTP/2 connection. |
| 21:35:00 | 15:35:00 | First **stopped** fix: dist 5 m, 0.0 m/s, ±13.8 m, motion `stationary`, trigger `slc`. Received 21:35:00.430 | casa:ios #5086, `collector_events` #1439 | 48 s after the push decision. |
| 21:37:35.041 | 15:37:35 | Burst ends (`motion_stationary`). Departure geofence armed (150 m) | `collector_events` #1440–1441 | |

The push body carries the **event** time, "3:31 PM", not the send time.

### Device time vs received time

On the `collector_events` around the arrival, the phone clock trails casa's
by **0.14–2.0 s** (#1429–#1441). Burst points sit in the phone's queue for up
to 30 s (`drainInterval = 30` in `CollectorController.swift`). The 21:31:34
fix reached casa at 21:31:54. **This did not delay the push.** The dwell is
measured from fix time, not upload time, and the fast path was refused on
speed, not lateness.

## What decided it: the code

`src/place-alerts.ts`, unchanged by any environment override on CT117 (no
`CASA_LOCATION_MIN_DWELL_SEC` or alert variables in `/opt/casa/.env`):

- **Gate 1, `step()`: dwell.** `ALERT_DEFAULTS.arriveDwellMs = 3 * 60_000`.
  `alertConfig()` floors it at `CASA_LOCATION_MIN_DWELL_SEC`, which defaults to
  **180** in `src/config.ts:321`. An arrival is believed only once
  `now − obs.arrived_ms ≥ 180 s`. `arrived_ms` is the first stored fix inside
  the place (`People.alertView()`, `src/people.ts:2348`).
- **Gate 1b, `fastArrivalOk()`: the only way under 180 s.** It needs **all**
  of the following (`FAST_ARRIVAL_DEFAULTS`):
  - ≥ 60 s since the first fix inside
  - ≥ 2 fixes in the visit, every one ±≤ 25 m and inside the radius
  - newest fix ≤ 2 min old, **speed known and ≤ 1.0 m/s**, depth ≥ its own
    accuracy

  How the evidence for this visit (`People.arrivalEvidence()`) scored against
  those conditions:

  | fix | accuracy | speed | depth inside | |
  |---|---|---|---|---|
  | 21:31:12.335 (HA) | ±2.9 m | — | 4 m | ✓ |
  | 21:31:15 | ±3.3 m | 10.8 m/s | 35 m | ✓ |
  | 21:31:34 (newest) | ±3.4 m | **1.75 m/s** | 90 m | **✗ speed > 1.0** |

  `nextDueMs()` therefore scheduled the full dwell. No later fix came before
  21:34:12. On iOS, `CLLocationUpdate.liveUpdates()` goes quiet once the
  phone stops moving, so the "stopped" fix the rule waits for usually never
  arrives in time.
- **Gate 2, `judge()`**: event 180 s old (< 10 min `maxAgeMs`), opening fix
  plausible, no cooldown hit → `send`.
- **Gate 3, `recipients()`**: `place_alert_prefs` (devon, vida, home)
  arrive=1 → devon. No quiet hours row.
- **Delivery, `src/push.ts` `sendToUser()`**: a sequential `for … await` over
  every row in `devices` for devon, opening a fresh HTTP/2 connection and
  making one POST per token. There are **6 tokens**. Only `a4c2fd4c` (iPhone,
  registered 2026-12-07 13:57) and `79f69801` (iPad) have been seen recently.
  The other four are old iPhone registrations that APNs still accepts.

**Rule that fired: the plain 180 s arrival dwell.** The geofence radius
(100 m) and the accuracy filter (±25 m) both passed. The fix count was met
(3 ≥ 2). The only condition that failed was the speed test on the last fix.

## Her phone's settings (latest `phone_health`, 21:37:35)

- Location **Always**, **Precise on**, Motion & Fitness **authorized**
  (`motion_access` on every event).
- Collector running. Bursts and geofences are working: the exit and entry
  edges both fired within about 1 s of the boundary.
- Battery 80 %, unplugged.
- **Low Power Mode, Background App Refresh and app version are `null`.** The
  phone did not report them, so casa cannot say. Nothing in the fix cadence
  suggests throttling: fixes came every 10–11 s while driving, as in other
  drives.

## Attribution of the delay

| Candidate | Verdict | Size |
|---|---|---|
| iPhone didn't send a fix inside the place until late | **No.** CLMonitor entry at 21:31:12.06, ~1 s after the crossing, and fixes inside at +3 s and +22 s | ~1 s |
| Fixes arrived late (device vs received) | **No effect.** Events took 0.16–2 s. Points were batched ≤ 30 s, but the dwell counts from fix time | 0 s |
| **casa waited on purpose** | **Yes.** 180 s arrival dwell. The fast 60 s path was refused because the newest fix was 1.75 m/s (limit 1.0) and the phone sent no slower fix in time | **180.05 s** |
| Push delivery slow | casa side: 5.5 s to hand the push to APNs for six devices one at a time. APNs → handset: **unknown**. casa only records acceptance | 5.5 s + unknown |

Total measured: boundary 21:31:11 → APNs accepted 21:34:17.9 is **≈ 3 min
07 s**. Driveway (21:31:34) → accepted is **2 min 44 s**. Anything beyond that
happened between APNs and Devon's phone. casa cannot see that part.

### This is the normal case, not a one-off

I replayed `fastArrivalOk()` over every named-place arrival since 2026-12-03
(24 arrivals, Vida and Devon). The replay is approximate: it applies the
accuracy, depth, speed and age rules to the stored points and ignores the
exit/plausibility checks. Results:

- **3 of 24** would have qualified for the fast path. Those 3 qualified only
  at +88 s, +163 s and +168 s.
- Every other arrival waited the full 180 s.

The failure is always the same: the last fix before the phone goes quiet is
the car still rolling (1.5–4 m/s), or there is only one fix. Vida's 20:56:27
arrival at Wolffs earlier the same day looks the same: last fix 1.6 m/s at
20:56:49, then nothing until 21:00:55. (The code comment above
`FastArrivalConfig` already notes that the dwell is ~90 % of the wait.)

## Options to make it faster

Ordered by value for effort. None of these is implemented here.

1. **Loosen the fast path's speed test to ~2.0 m/s (walking or crawling),
   keeping the depth rule.**
   - In the replay, fast-path qualifiers go from 3/24 to 9/24. This arrival
     would have fired at 21:32:12, **2 min sooner**.
   - False-alert risk is low. The fix must still be deep inside (depth ≥ its
     accuracy) with every fix in the visit tight.
   - In all the history there are only 3 pass-throughs: casa:ios stretches
     inside a place for < 3 min that then left. They were Vida at Bend City
     12‑06 23:17 and Devon at Home 11‑30 22:22 and 12‑04 23:56, all moving at
     2.4–6.6 m/s. Of those, only Bend City dipped to 2.4 m/s; ≤ 2.0 would
     have excluded it.
   - Battery cost: none.
2. **Have the phone take one fix ~45–60 s after an arrival edge (including an
   `ignored_moving` one) and upload it immediately**, instead of waiting for
   the 30 s drain or for `liveUpdates` to emit.
   - This supplies exactly the "stopped, inside, fresh" fix the fast path
     waits for. Combined with option 1, most arrivals would confirm at
     ~60–65 s.
   - Battery: one extra GPS fix per arrival, negligible.
   - False alerts: none added. The server rules stay the same.
3. **Confirm on the phone's own "stopped" signal.** Accept CoreMotion
   `stationary`, or a burst ending on `motion_stationary`, as the speed
   evidence when the last fixes are deep inside.
   - The phone already knows (`motion` is on every event), but here motion
     only reported `stationary` at 21:35:00, after the dwell. This is useful
     only together with option 2.
4. **Push on the first confident fix inside, with no dwell.** For example:
   the depth inside is ≥ 50 m, ±≤ 25 m, and speed is falling.
   - This would have fired at ~21:31:15–21:31:34.
   - Trade-off: a drive past Home or a slow pass through a 150 m place can
     alert. That has happened 3 times in the history, and Bend City at
     2.4 m/s would have alerted.
   - It also breaks the current guarantee that an alert never fires for a
     stay the timeline later folds away. `alertConfig()` floors the dwell at
     the visit machine's fold threshold for exactly that reason.
5. **A shorter dwell** (e.g. 90 s).
   - It needs `CASA_LOCATION_MIN_DWELL_SEC` lowered as well (it is the
     floor), and that changes how the timeline folds short stops everywhere.
   - It saves 90 s on every arrival, but a 90 s drive-through would then
     alert. Of the options here, this is the bluntest.
6. **A CLCircularRegion / CLMonitor geofence on saved places: already
   there.**
   - The collector registers `CircularGeographicCondition`s for every place
     (`CollectorController.swift`, "edges"). Today it fired within about 1 s.
   - Region entry is not the bottleneck. What the server lacks is a reason to
     trust the entry sooner (options 1–3).
7. **Delivery hygiene** (seconds, not minutes).
   - Send to all of a user's tokens in parallel over one HTTP/2 session, not
     sequentially with a new connection each time.
   - Prune Devon's four stale iPhone tokens (`c2fe857d`, `c490845c`,
     `5f145e97`, `fa705994`; last seen 11‑29 to 12‑07 13:54), which APNs still
     accepts.
   - Together these save ~4–5 s. The send order follows an unordered SELECT,
     so the iPhone in use may currently be the last of the six.

A combination of 1 + 2 would make a typical arrival push land about 1 minute
after arrival. It costs no meaningful battery, and the false-alert rate
measured above stays at zero.

## Resolution (2026-12-07): arrivals fire on the crossing

Devon's decision: *"I want the same crossing into home to fire the
notification, no wait. I don't care about drive-bys."* This is option 4 above
without its "speed falling" condition. It ships with option 7's parallel send
but no token pruning. The rule is in `docs/place-alerts.md`, "Arrival timing:
no wait". In short:

- **What fires an ARRIVE alert.** The first confident evidence of being
  inside, from whichever source arrives first: a fix (casa:ios or the HA
  tracker) with accuracy ≤ 25 m whose accuracy circle lies inside the radius,
  or a collector entry edge carrying such a fix. There is no dwell, no speed
  test and no fix count.
- **This arrival would have fired at 21:31:12.2, not 21:34:12.** The entry
  edge (phone clock 21:31:12.06, fix 96 m ±2.9 m, 4 m inside) reached casa at
  21:31:12.22 and qualifies on its own. The HA fix that opened the visit
  qualifies 0.1 s later, and it is deduplicated. The 21:31:04 fix at 159 m did
  not qualify, because it was outside.
- **One alert per visit.** The dwell's later confirmation is not re-sent.
  Jitter at the edge cannot re-alert: the alert re-arms only after the person
  has been confidently outside (radius + 50 m) for 3 min, or after a leave
  alert. The 15 min per-(person, place, kind) cooldown is unchanged.
- **Leaves are unchanged.** The full 180 s dwell still applies. The timeline
  is unchanged too (`place_visits`, folding, `CASA_LOCATION_MIN_DWELL_SEC`).
- **The guarantee given up, for arrivals only.** An arrival alert can now
  fire for a stop the timeline later folds away: a drive-by or a short
  drop-off. Devon accepts this.
- **Delivery.** All of a user's devices are now sent to in parallel, which
  saves about 4–5 s for six devices. Stale tokens were not pruned.

### Replay, 2026-12-03 → 12-07

**Method.**
- Source: a `.backup` copy of CT117's `casa.db`, opened read-only. The live
  DB was never written. The copies were deleted afterwards.
- All `location_points` and `collector_events` for devon, vida and miley were
  fed in time order into a fresh `People`. Points were fed at their fix time
  and events at their `received_ms`, with 5 s ticks.
- Two engines ran side by side: the old one (`main`, 180 s dwell plus the
  60 s fast path) and the new one.
- Both ran as a dry run, with every preference on and "arrived together"
  off. So these are alert-worthy events, not the pushes Devon received.

| | old | new |
|---|---|---|
| Arrival alerts | 31 | 32 |
| Leave alerts | 31 | 31 (identical people, places and times) |
| Arrivals the new rule misses | — | 0 |

**Matched arrivals (31).**
- The new rule fires **77–188 s earlier: median 182 s, mean 174 s.**
- Measured from the event time (the first fix inside, or the edge), new
  alerts fire after a median of **0.06 s**, max 11.7 s. The 11 s cases are
  ones whose first fix inside was too coarse or poked out of the radius; the
  next fix fired.
- Old alerts came 85–185 s after the event. Only 4 came in under 180 s:
  85 s, 88 s, 163 s and 168 s.
- 12 of the 32 new alerts were fired by an entry edge and 20 by a fix.
- Caveat: casa:ios burst fixes reach casa up to 30 s after their fix time
  (`drainInterval`). For those, the real-world gain is up to 30 s less than
  shown. HA fixes and entry edges arrive within about 1 s.

**Extra alerts (1).** Vida, Bend City, 12-06 23:17:17. This is the
pass-through already named above: moving 2.4–6.6 m/s, and folded out of the
timeline. It is the accepted drive-by cost. The replay produced **no** jitter
re-alerts.
