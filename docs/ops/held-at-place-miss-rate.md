# Held at a place: how often does casa:ios miss a departure? (2026-12-03)

Read-only analysis for the HA manager / Devon. Question: Casa's "held at a
place" rule (`src/people.ts` `HELD_MAX_MS` = 12 h, `exitedSince`; commit
3e3b1a0; `docs/ha-location-source.md` §12.4) keeps a silent phone at its last
place for up to 12 h. How often did the phone actually leave while Casa's iOS
collector reported nothing, so the hold was wrong?

**Answer: in the window where casa:ios was reporting, never. 20 of 20
departures caught (10 from Home); the worst detection was 0.7 min behind HA;
the longest a hold outlived a real departure was 0.7 min.** The sample is
4 days, so treat it as "no evidence of a problem", not as a measured rate.

## Data and window

| Source | What | Span |
|---|---|---|
| Casa `location_points`, `source='casa:ios'` (CT117, `sqlite3 -readonly`) | 988 fixes, Devon | 2026-11-29 23:30Z → 2026-12-03 23:06Z |
| Casa `collector_events` | 684 events (edges, bursts) | 2026-12-01 11:36Z → now |
| HA REST history, `device_tracker.devons_iphone` | 410 states | recorder starts 2026-11-23 10:56Z |
| Casa `location_points`, `ha:device_tracker.devons_iphone` | 532 fixes | 2026-11-18 → 2026-12-03 |

- **Window counted: 2026-11-29 23:30Z → 2026-12-03 23:06Z (~4 days)**, the
  span of casa:ios fixes. Departure *edges* (collector events) exist only from
  2026-12-01 11:36Z, so edge lag is measured on the 11 departures after that.
- **Vida: no measurement possible.** Her casa:ios data is 2 fixes on
  2026-12-03 from 20:54Z, one `arrive` edge, no departures yet.
- Places: Home 100 m (`zone.home`), Work / Wolffs / Bend City / YMCA 150 m.

## Method

Truth = the HA companion app (HA history merged with Casa's stored `ha:*` rows). A
departure is an HA fix outside a place's radius after an HA fix inside it.
`t0` = the first HA fix outside. For each departure, Casa's evidence is the
earlier of (a) a collector `edge` `exit`/`departure_exit` for that place (or
place NULL, which `exitedSince` also accepts) after HA's last inside fix, and
(b) the first casa:ios fix outside the radius. Lag = evidence − `t0` (negative =
Casa first). Miss at N min = no evidence by `t0 + N`.

Second, independent sweep: every casa:ios silence of 10 min+ that began inside
a place (33 holds, 17 of them 45 min+, longest 10.2 h) was checked for any HA
fix outside that place before the hold ended (next casa:ios fix, exit edge, or
12 h).

## Results (Devon)

| | All places | Home only |
|---|---|---|
| Departures in window | **20** | **10** |
| Missed at 10 / 30 / 60 min | **0 / 0 / 0** | 0 / 0 / 0 |
| Casa detection lag vs HA, median / p90 / max | 0.0 / +0.2 / +0.7 min (min −1.8) | +0.05 / +0.5 / +0.7 min |
| First casa:ios fix outside, lag vs HA, median / p90 / max | 0.0 / +0.2 / +0.7 min | |
| Exit edge lag (11 departures since 12-01 20:33Z) median / p90 / max | −0.1 / +0.2 / +0.3 min | |

- Departures by place: Home 10, Work 4, YMCA 3, Wolffs 2, Bend City 1.
- **The hold was in force at 6 departures** (Casa's last fix before departure
  was inside Home): 11-30 00:10Z, 11-30 11:14Z, 11-30 21:32Z, 12-01 11:38Z,
  12-01 21:33Z, 12-02 00:16Z. **It wrongly read "home" for 0.2, 0.5, 0.2, 0.7,
  0.1 and 0.0 min** after HA's first outside fix. In the other 14, Casa's last
  fix was already outside when HA saw the departure.
- Hold sweep: of the 33 holds, the only HA fixes outside the place during a
  hold are the departures above, each followed by a casa:ios fix within 1 min.
  No hold ever covered an away stretch. No hold reached the 12 h cap (longest
  10.2 h, a night at Home).
- **List of misses: none.**

## The mitigation: "any fix outside the radius, from any source, ends a hold"

- **What it would have caught here: nothing** — there were no misses. In
  every departure HA's first outside fix and Casa's arrived within ~2 min of
  each other, with Casa first or equal in 14/20.
- **False-positive risk is low on this data.** Across all 600 HA fixes since
  2026-11-18 there is not one isolated "outside" blip between two inside fixes
  at any place. HA accuracy near places: Home median 8 m, p90 17 m, max 40 m;
  Work max 61 m.
- **Implementation trap:** it must judge `ha:*` fixes at ingest, NOT from
  Casa's stored `ha:*` rows. `shouldStore` throttles across sources (`prev` is
  the last point of any source), so an HA fix that lands right after a
  casa:ios fix is often not stored. Measured from stored rows, the first
  `ha:*` outside fix "lagged" HA by median 3 min, p90 37 min, max 183 min
  (12-02 11:48Z, 12-03 11:37Z) — purely a storage artefact, since in those
  cases casa:ios had already moved. When casa:ios is the silent one, the HA
  fix differs in place from the last stored point and would be stored.
- **It is not independent evidence.** 88 of 166 HA history fixes in the window
  are within 10 s of a casa:ios fix. Both apps are woken by the same iOS
  mechanisms (region exits, significant-location changes), so the case that
  matters — iOS not waking apps at all — would likely silence both. It helps
  only when CasaHub specifically fails (killed by the user, crashed, a
  collector bug) while the companion app still runs.

## Conclusions and recommendation

1. The held rule did not keep Devon at a place he had left for more than
   0.7 min in 4 days / 20 departures. The 12 h hold is safe on this evidence.
2. Sample is small and short (4 days, 20 departures, 10 from Home; one person;
   edges only for the last 2.5 days). No sample from Vida.
3. Recommendation: **keep the rule as is; do not build the any-source
   mitigation now.** It would have changed nothing, costs a cross-source rule
   that §12.1 deliberately avoided (the published tracker would again depend
   on HA's app), and shares iOS's failure modes. Revisit if a re-run of this
   analysis after ~2–4 more weeks (and Vida's first weeks) shows any miss. If
   built later, apply it at ingest (above), as negative evidence only.
4. Cheaper visibility instead: a hold that ends with the next casa:ios fix
   resolving to a different place with no exit edge in between is a detectable
   "missed exit" — worth logging so a miss shows up without this analysis.

## Caveats

- Truth is HA's app, which is correlated with CasaHub (above). A departure
  both apps missed is invisible here. Also HA's departure time is itself late:
  HA's first outside fix was a median 344 m (112–632 m) from the place and a
  median 23 min after its last inside fix, i.e. both apps woke on the iOS
  region exit, not at the doorstep. Lags are relative to that wake, not to
  the real moment of leaving.
- The hold check uses geometry (last casa:ios fix inside the radius), not the
  live `place_visits` row the server actually reads; the 12-01 11:38Z case was
  minutes after a CasaHub restart (its launch re-reported every region).
- No event in the window shows the app killed, low-power mode, or background
  refresh off; none of those were exercised, and they are exactly the
  conditions that would cause a miss. The `stale_fix` refusals (165) and
  `burst_refused` events were not involved in any departure.
- Times are phone clocks (`ts`); `location_points` has no received time.
  Collector events' `received_ms − ts` was 0–38 s for edges.

## Addendum: departure-by-departure, with drive detection (requested 2026-12-03)

Same data and window as above, re-pulled read-only (Casa's data unchanged
since the first pass: 988 casa:ios fixes, 684 collector events for Devon).
"True departure" = the earliest evidence from any source: HA's first fix
outside the radius, or Casa's evidence if that came first. So the lag below is
never negative. "Drive start" = a collector `burst_start` event (reasons
`left_place`, `speed`, `motion_automotive`, …; `ios/COLLECTOR.md`) between
HA's last inside fix and 30 min after the departure. Mode is drive if any fix
from either app in the 30 min after departure reports ≥ 6.7 m/s
(`src/trips.ts` `driveMps`), walk if it stays under 400 m. Otherwise it is
marked unclear.

### (1) Departures in the casa:ios window

| Person | casa:ios window | From Home | All places |
|---|---|---|---|
| Devon | 2026-11-29 23:30Z → 2026-12-03 23:06Z (4.0 days) | **10** | 20 |
| Vida | 2026-12-03 20:54Z → 23:21Z (2 fixes, 2.5 h) | **0** | 0 |

**Sample: 10 Home departures and 20 in total, all Devon's, over 4 days. That
is small, and Vida has no sample at all.**

### (2) Misses

| Threshold | Home (n=10) | All places (n=20) |
|---|---|---|
| No casa:ios exit edge / outside fix within 10 min | **0** | 0 |
| within 30 min | **0** | 0 |
| within 60 min | **0** | 0 |

**List of misses: none.**

### (3) Lag from true departure to Casa's first evidence

| | Home (n=10) | All (n=20) |
|---|---|---|
| Median / p90 / max | 4 s / 31 s / 41 s | 0 s / 13 s / 41 s |
| Same, measured against HA's first outside fix instead | 4 s / 31 s / 41 s | −1 s / 13 s / 41 s |

| Bucket | < 1 min | 1–5 min | 5–15 min | 15–60 min | > 60 min |
|---|---|---|---|---|---|
| Home | 10 | 0 | 0 | 0 | 0 |
| All places | 20 | 0 | 0 | 0 | 0 |

The 4 Home departures where Casa was behind HA (13 s, 31 s, 13 s, 41 s,
rows 1, 4, 6, 9) all came before collector events existed, or (row 9) 2 min
after a CasaHub restart. In those, the first outside casa:ios fix landed 7–41 s
after HA's. Since 12-01 20:33Z every departure's Casa evidence came at the
same second as HA's or before it, by up to 1.8 min.

### (4) Drive detection

- **All 20 departures were drives**: max speed 13–33 m/s in the following
  30 min, 1.7–19.7 km away. No walks and no short hops under 400 m happened in
  the window, so the walk path is untested.
- Collector events exist from 2026-12-01 11:36Z. That covers **12 departures
  (5 Home)**. A drive start fired at **12 of 12**; **0 departures had no drive
  detected.** 11 had a `burst_start` at the departure (7 `left_place`,
  2 `speed`, 1 `motion_automotive`). One (row 12, YMCA 12-01 22:21Z) had a
  burst still running from the 21:39Z arrival drive; it rolled over at
  22:24Z, and the exit fix and edge arrived during it.
- **Drive start → first Casa evidence: 0 s in 10 of 11** (same second; the
  exit edge and `left_place` burst are one wake). In the other, `speed` at
  12-02 21:37:58Z and the outside fix came at the same second, and the
  `departure_exit` edge came 10 s later.
- 8 departures (rows 1–8, 11-29 to 12-01 11:36Z) predate the event log. Drive
  starts can't be checked for them; they were caught by the first outside fix.
- In the hold rule itself, only an `edge` `exit`/`departure_exit` or a new fix
  ends a hold. A `burst_start` on its own does not. In this data that never
  mattered, because every drive start came with an outside fix in the same
  second.

### Per-departure table (Devon; times UTC, phone clock)

| # | Place | True departure (earliest evidence) | HA first fix outside (dist) | Mode (max speed, max dist in 30 min) | Casa caught by | Casa lag vs true / vs HA | Drive start (collector) | Drive start → Casa evidence | Hold in force |
|---|---|---|---|---|---|---|---|---|---|
| 1 | home | 11-30 00:10:18Z | 11-30 00:10:18Z (151 m) | drive (20.5 m/s, 5.2 km) | first outside fix | 13 s / +13 s | n/a (no event log yet) | — | yes |
| 2 | wolffs | 11-30 01:06:19Z | 11-30 01:06:20Z (632 m) | drive (32.8 m/s, 9.9 km) | first outside fix | 0 s / -2 s | n/a (no event log yet) | — | no |
| 3 | wolffs | 11-30 03:24:50Z | 11-30 03:24:50Z (518 m) | drive (20.9 m/s, 5.2 km) | first outside fix | 0 s / -1 s | n/a (no event log yet) | — | no |
| 4 | home | 11-30 11:14:24Z | 11-30 11:14:24Z (345 m) | drive (26.8 m/s, 19.6 km) | first outside fix | 31 s / +31 s | n/a (no event log yet) | — | yes |
| 5 | work | 11-30 20:19:01Z | 11-30 20:19:01Z (553 m) | drive (27.4 m/s, 19.5 km) | first outside fix | 0 s / -1 s | n/a (no event log yet) | — | no |
| 6 | home | 11-30 21:32:37Z | 11-30 21:32:37Z (343 m) | drive (13 m/s, 1.7 km) | first outside fix | 13 s / +13 s | n/a (no event log yet) | — | yes |
| 7 | ymca | 11-30 22:17:54Z | 11-30 22:17:55Z (519 m) | drive (21.3 m/s, 3.7 km) | first outside fix | 0 s / -2 s | n/a (no event log yet) | — | no |
| 8 | home | 11-30 22:25:19Z | 11-30 22:25:20Z (127 m) | drive (21.3 m/s, 3.8 km) | first outside fix | 0 s / -1 s | n/a (no event log yet) | — | no |
| 9 | home | 12-01 11:38:25Z | 12-01 11:38:25Z (261 m) | drive (27.9 m/s, 19.2 km) | first outside fix | 41 s / +41 s | burst_start speed 12-01 11:39:06Z | -0 s | yes |
| 10 | work | 12-01 20:33:32Z | 12-01 20:33:32Z (179 m) | drive (29.0 m/s, 19.5 km) | first outside fix | 0 s / -1 s | burst_start motion_automotive 12-01 20:33:32Z | -0 s | no |
| 11 | home | 12-01 21:33:46Z | 12-01 21:33:46Z (328 m) | drive (16.7 m/s, 1.7 km) | first outside fix | 7 s / +7 s | burst_start left_place 12-01 21:33:53Z | -0 s | yes |
| 12 | ymca | 12-01 22:21:17Z | 12-01 22:22:29Z (565 m) | drive (16.3 m/s, 1.7 km) | first outside fix | 0 s / -73 s | burst already running (started 12-01 21:39:02Z motion_automotive; rolled over 22:24:03Z) | — | no |
| 13 | home | 12-02 00:16:27Z | 12-02 00:16:27Z (328 m) | drive (16.2 m/s, 4.8 km) | first outside fix | 1 s / +1 s | burst_start left_place 12-02 00:16:29Z | -0 s | yes |
| 14 | bend-city | 12-02 00:56:00Z | 12-02 00:56:42Z (496 m) | drive (15.7 m/s, 4.4 km) | first outside fix | 0 s / -43 s | burst_start left_place 12-02 00:56:00Z | -0 s | no |
| 15 | home | 12-02 11:48:36Z | 12-02 11:48:43Z (342 m) | drive (31.1 m/s, 19.7 km) | first outside fix | 0 s / -8 s | burst_start left_place 12-02 11:48:36Z | -0 s | no |
| 16 | work | 12-02 20:09:13Z | 12-02 20:09:55Z (453 m) | drive (31.5 m/s, 19.5 km) | first outside fix | 0 s / -42 s | burst_start left_place 12-02 20:09:13Z | -0 s | no |
| 17 | home | 12-02 21:37:58Z | 12-02 21:37:59Z (112 m) | drive (13.9 m/s, 1.7 km) | first outside fix | 0 s / -1 s | burst_start speed 12-02 21:37:58Z | -0 s | no |
| 18 | ymca | 12-02 22:27:21Z | 12-02 22:27:47Z (564 m) | drive (14.3 m/s, 1.7 km) | first outside fix | 0 s / -27 s | burst_start left_place 12-02 22:27:21Z | -0 s | no |
| 19 | home | 12-03 11:37:39Z | 12-03 11:37:40Z (306 m) | drive (31.6 m/s, 19.7 km) | edge exit | 0 s / -1 s | burst_start left_place 12-03 11:37:39Z | -0 s | no |
| 20 | work | 12-03 20:46:20Z | 12-03 20:48:05Z (519 m) | drive (28.7 m/s, 19.5 km) | edge exit | 0 s / -105 s | burst_start left_place 12-03 20:46:20Z | -0 s | no |

"Hold in force" = Casa's last casa:ios fix before the departure was inside the
place, so the held rule was what kept it there. The hold ended at the "Casa
lag vs HA" value: 13 s, 31 s, 13 s, 41 s, 7 s and 2 s for the six rows marked
yes. Rows 1–8: the edge exit/departure_exit times in the raw data are from
2026-12-01, when the event log began, so they are not listed as the catch.

### Verdict for Devon's question

On this sample, yes: drive tracking caught every departure almost
immediately. All 20 (10 from Home) were caught in under 1 min, median 0–4 s.
Every departure since the event log started had a drive start, and the evidence
came in the same second. No departure was missed at 10, 30 or 60 min. Limits:
4 days and one person, all departures by car, none with the app killed or in
low power, and the companion app shares CasaHub's iOS wake-ups (see Caveats).
