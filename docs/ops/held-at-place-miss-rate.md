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
