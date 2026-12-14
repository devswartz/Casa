# "The Map lags": Vida shown pulling in 3 min after arriving (2026-12-14)

Devon: he opened Maps about 3 minutes after arriving at the YMCA, and it
showed Vida just pulling in.

Read-only diagnosis. Live DB read through `mode=ro` on CT117, `docker logs
casa-api`, `/api/v1/people` and HA `/api/states`. Live code `e522465`. Times
are UTC (CST = UTC−6). No coordinates appear here, only distances.

## Short answer

- **Delivery is not the slow part.** A fix the phone uploads reaches the Map
  in about 1 s, or 30 s at most. The WebSocket push plus a reload on open
  covers the rest.
- **The Map showed the newest position casa had.** When Devon opened Vida's
  card (22:16:54), that fix was from 22:14:21, 2 min 33 s old. It put her
  parked in the lot about 61 m from the YMCA's centre. Casa's next stored
  point for her came at 22:19:22.
- **Her phone did know she had moved on.** It recorded fixes at
  22:16:08–22:16:20, about 45 m further on, walking. Casa received them at
  22:16:12–22:16:32. **They only rode on diagnostic `burst_refused` events,
  and no location point was stored from them.** Once she had stopped, her
  phone used its rest rule (keep a fix only after ≥ 60 s *and* ≥ 60 m), and a
  walk from car to door is less than that. iOS had also paused the burst
  stream because she was stationary.
- **Opening the Map then replayed her arrival.** `/people` sends `live_fixes`
  for the 2 minutes before the *newest fix*, not the 2 minutes before *now*.
  So at 22:16:54 it sent her drive-in from 22:12:22 to 22:14:21. On first
  load, `pin-motion.js` starts playback 40 s (`LAG_MAX_MS`) behind the newest
  fix and runs it at 1.8×. For the first ~20 s the pin literally drives into
  the lot. That is the "just pulling in" Devon saw.
- **No age on the pin.** A person held at a place gets no age label
  (`showAge` is false when `isHeld`), so nothing told him the spot was
  2½ minutes old.

## Hop by hop (Vida, today)

| Hop | Measured |
|---|---|
| Phone sees the arrival | arrival fix 22:13:27 (±17 m, 2.9 m/s); still burst-tracking, so it was refused as an arrival edge (`ignored_moving` at 5.3 m/s) |
| Phone → casa, while driving | burst points drained every ~30 s (logs: an ingest POST every 30–31 s per phone); edge events 0.2–1 s |
| Phone → casa, while parked | last point 22:14:21 (slc). Next point 22:19:22. Walking fixes 22:16:08/12/20 received 12–32 s later, **on events only** |
| casa → HA | not on the Map's path. HA `device_tracker.vidas_phone` = casa's own MQTT publish, updated 22:14:21.9 (+0.9 s). The companion app adds nothing fresher |
| casa → browser | `load()` on open, a WS `people` nudge (~0.5 s coalesce + 100 ms debounce), a 20 s fallback poll (5 s while someone moves). The SW never caches `/api/` |
| On screen at 22:16:54 | newest stored fix 22:14:21 → **2 min 33 s stale** (3 min 27 s after the arrival fix). The first ~20 s replays 22:13:41 → 22:14:21 |

Devon's phone looked the same: last point 22:14:55, a walking fix at 22:16:47
(53 m on) seen only on an event.

## Causes, in order

1. **At rest the phone sends no point for a walk under 60 m** (CollectorCadence
   `restMinMetres` 60 / `restMinInterval` 60 s; burst paused by iOS
   `isStationary`). The fixes it records on `burst_refused` events carry the
   *event* time, not the fix's own timestamp (`record()` uses `Date()`;
   `age_sec` there is the burst's quiet time). So the server **cannot** safely
   promote them to points: it would be acting on data of unknown age.
2. **The replay on open** (`liveOf()` windows on the newest fix; `MotionTrack.push`
   first load starts `lag()` behind it, even when that fix is minutes old).
3. **No age shown for a held person**, so a stale spot looks current.

## Proposed fixes

| # | Fix | Where | Effort | Ships |
|---|---|---|---|---|
| 1 | **Don't replay old fixes on open.** In `MotionTrack.push` first load, if `now + skew − newest.ts > LAG_MAX_MS`, set `vt = newest.ts` (no playback). Optionally also window `live_fixes` on `nowMs` in `liveOf()`. Test in `test/pin-motion.test.mjs` | web (+ server) | XS, ~1 h | deploy |
| 2 | **Say how old a held spot is** once its last fix is more than ~2 min old, e.g. "At YMCA · spot from 4:14 PM", alongside the existing "Still there at …" | web `map-view.js` | XS–S, ~1–2 h | deploy |
| 3 | **Upload the walking fix.** At wake decisions (`decide()` refusals / `already_running`), run the wake fix through `capture(…, forced: false)`. For the first ~10 min at a place, or right after an arrival, use the travelling gate (25 m) instead of rest's 60 m. Alternative: put the fix's own `ts` on events so the server can ingest it through its 25 m / 60 s throttle | iOS `CollectorController`, `CollectorCadence` (+ server if events carry `fix_ts`) | S, ~½ day + tests | **App Store release only** (batch with the next one) |
| 4 | Parked item "fresh location for held phones" (on-open Ask): `canAsk` needs `locate`, which is false for both phones (no `request_location_update` service configured), so it is not a lever today | config / HA companion | — | Devon's go-ahead |

1 and 2 together stop the Map from *looking* like it lags right away: the pin
sits on the newest fix and says how old it is. Only 3 makes it *fresher* after
parking, and with 3 the 22:16:08 fix would have been on the Map at about
22:16:12 (≈ 45 s old at 22:16:54, instead of 2½ min).
