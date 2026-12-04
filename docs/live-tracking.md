# Live tracking: why a moving person's pin jumped, and what makes it glide

Devon, 2026-12-04: "Vida's movements on live tracking are not smooth at all."
This is the measured pipeline, the root causes, and the fix. No coordinates
appear here; every number below is a cadence, a distance or a delay.

## 1. The pipeline, measured (Vida, 2026-12-03/04, read-only on CT117)

| Stage | What happens | Measured |
|---|---|---|
| Phone fix | `CLLocationUpdate.liveUpdates()` burst, client gate ≥10 s and ≥25 m while travelling (ios/COLLECTOR.md §7.2) | 210 moving fix pairs: p10–p90 **10–11 s** apart, ~**200 m** apart at 40 mph; accuracy 2–4 m; speed and course on every fix |
| Phone upload | burst queue drained **at most once every 30 s** (COLLECTOR.md §7.2) | `POST /api/v1/ingest/location` every **30–31 s** during the 16:29 drive, each carrying **2–3 fixes**; event upload lag p50 ≈ 0.25 s |
| Ingest/store | `People.ingest()`: every burst fix stored (no throttle hit at this cadence) | — |
| HA relays | companion `device_tracker` re-reports the phone's fix | 2 relays in 2 days: identical coordinates **0.6 s / 0.8 s** after the casa:ios fix, no speed/course. 2 more HA fixes with their own coordinates 10 s after a casa fix (real readings, kept) |
| Push | `people.onChange` → `MapNudge` (500 ms coalesce) → `WS /api/v1/stream` frame `{type:'people', keys}` → browser re-reads `/api/v1/people` | already built (src/nudge.ts); ~0.5 s + 250 ms debounce + fetch |
| Poll | fallback when the socket is down | was 20 s flat |
| Render | `syncMarks()` → `marker.setLatLng(newest fix)` | **instant jump**, every upload |

So the map got one new position every ~30 s and teleported the pin
**400–600 m** each time; the two older fixes in each upload were thrown away
by the render (only the newest reached `/people`). The 20-second poll was
not the bottleneck (the push already existed); the upload batching plus the
jump-to-newest render were.

## 2. Root causes, in order of payoff

1. **The pin jumped** (client). Fixed: playback animation (§3).
2. **Only the newest fix reached the browser**, so even a perfect animation
   could only draw straight chords between uploads. Fixed: `/people` rows
   carry `live_fixes` (§4).
3. **Phone uploads every 30 s.** Not changed (iOS frozen for now); proposal
   in §6. This sets the floor on lag: the pin trails reality by about one
   upload period (~30–35 s today, ~12–14 s with per-fix uploads).
4. **HA relays** as the newest row carried no speed, so the row's speed came
   from a derived pair instead of the phone's own. Fixed: `liveFixes()` (§4).

## 3. Client: `web/assets/pin-motion.js`

A jitter buffer, like a video player:

- **Playback.** The pin is drawn at display time `vt`, behind the newest fix
  by the *lag* = measured upload period + how late fixes land + 1 s. Its
  position is the real path interpolated at `vt`: continuous motion along the
  fixes at real speed. At steady state the pin reaches the newest fix just as
  the next one lands, so it never guesses.
- **Rate.** `vt` never runs backwards. 1× on target, up to 1.8× when behind,
  down to 0.6× when ahead (`rateFor`).
- **Dead reckoning** only when a batch is late: coast along the last segment's
  direction at the phone's speed, decaying (τ = 3 s, so at most v·3 s of
  travel), stopping at 8 s; none from a fix worse than 65 m, a stopped phone,
  or a still one.
- **Correction.** New fixes while coasting: the pin is re-timed onto the new
  path at the nearest point ahead of where it was (`projectTime`), and any
  sideways remainder is an offset paid off exponentially, never faster than
  half the pin's own speed (so never backwards along the road) nor 25 m/s.
- **Steady.** A non-moving fix inside max(10 m, both accuracies) of the last
  is drawn at the last position (no drifting dot); a moving fix worse than
  25 m is low-passed (factor 25/accuracy, never below 0.35). Append-only, so
  a placed point never shifts. Raw data is never altered server-side.
- **Snap** only for a new place > 3 km away after > 3 min of silence.
- **Frames.** One `requestAnimationFrame` loop moves existing markers with
  `setLatLng` (no icon rebuilds), stops when the tab/page is hidden or nothing
  is moving, re-syncs on return (jumping the clock if > 10 s behind: nobody
  was watching), caps one frame at 100 ms of motion, and is off entirely
  under `prefers-reduced-motion` (pin sits on the newest fix).
- **Trail.** On a person's page the day's route is clipped at the newest fix
  the pin has reached and a tail polyline runs to the pin, so the line never
  runs ahead of the person. **Follow** pans with the animated pin each frame.
- Photo pins, stacks (grouped place markers stay at the place), labels and
  fan-out are untouched; only the coordinate fed to the marker changed.
- **Fallback poll**: 5 s while anyone visible is moving (fresh, unpaused,
  ≥ 1 m/s) or before the first payload, 20 s otherwise. Push debounce 100 ms.

Measured in simulation (test/pin-motion.test.mjs, 60 fps, 18 m/s):

| Feed | Max step per frame | No backwards | Mean lag |
|---|---|---|---|
| a fix every 12 s, pushed one by one | 0.30 m | yes | ~14 s |
| a fix every 11 s, uploaded every 30 s (today) | 0.32 m | yes | ~35–40 s |

Render check: `node tools/map-render/drive-motion.mjs [outdir] [seconds]` — a
75 s simulated drive (east then a corner north, a fix every 12 s, the real
Map served by the movies-render mock) sampling Vida's marker on every frame:
max step 1 px (Leaflet rounds to whole pixels), zero backward frames, 1 of 61
seconds without movement, no page errors.

## 4. Server: `live_fixes` and `heading_deg` on `/api/v1/people`

`People.one()` reads the fixes of the last 2 minutes (max 16), removes relays
with `liveFixes()` and sends them oldest first as `{ts, lat, lon, accuracy,
speed, course}`; `heading_deg` is the phone's course while moving, else the
bearing of the newest real displacement, else null.

- **Relay rule:** a non-`casa:` fix repeating the position of an earlier fix
  within 60 s (the trips.ts `RELAY_MS` rule), or older than the newest casa
  fix, or sharing a timestamp. HA fixes with their own coordinates stay.
- The relay-free list also feeds `liveSpeed()`, so a relay no longer hides the
  phone's reported speed.
- **Empty** (and heading null) when paused, stale (same fuse as `stale`), or a
  silence. Rows are filtered by `peopleFor()` exactly like the pin, so a
  hidden person's fixes are never on the wire (test/location-pause.test.mjs).
- Stored rows are untouched: dedupe and smoothing are for the live view only.

**Why no SSE endpoint:** the WebSocket hub already pushes a filtered,
coalesced "look again" frame on every stored point with the same visibility
gates as `/people` (src/nudge.ts, tested). A second transport would duplicate
the auth/visibility/pause logic for no latency gain; the poll floor covers a
dead socket. `ha-mqtt` is unaffected (it coalesces its own publishes).

## 5. What is still true

- Lag ≈ upload period + push delay. Smooth, honest, but behind reality by
  ~30 s with today's phone build. The ages under the pins still say how old
  the newest fix is.
- At a corner during a late batch the pin may coast up to v·3 s past the turn
  and then slide onto the road; bounded, never a jump.

## 6. Proposal: a "being watched" boost for the phone (iOS 1.0.2)

The biggest remaining lever is the 30 s drain. Recommended:

1. **Upload each burst fix as it is taken while someone is watching** (drain
   interval 30 s → per fix, ~11 s). Lag drops from ~35 s to ~13 s. Radio cost:
   ~3× the uploads for the watched minutes only; the GPS is already on during
   a burst, so the marginal battery cost is the cellular wake-ups (small
   payloads, ~5.5 uploads/min). Not worth it unwatched.
2. **How the phone learns it is watched**, cheapest first:
   - piggyback on the existing upload reply: the ingest response gains
     `{"watch_until": <epoch s>}` when a viewer with the Map open can see this
     person (server knows: open `/api/v1/stream` sockets that passed
     `nudgeFor`). Zero new pushes; the phone sees it within one 30 s drain and
     switches to per-fix uploads until `watch_until` (e.g. now + 2 min,
     refreshed while watched). **Recommended.**
   - a silent APNs push (`content-available`) when a viewer opens the Map on a
     moving person: faster first switch, but background pushes are throttled
     by iOS and need the push-to-wake path; only worth it if (a) proves too
     slow.
3. Optionally tighten the travelling gate to ≥5 s / ≥25 m while watched for
   city driving; not needed for smoothness, only for corner fidelity.

iOS changes needed (1.0.2 bundle): read `watch_until` from the ingest reply;
a `CollectorBurstState` flag that makes the drain run per fix while
`now < watch_until`; fall back to the 30 s drain on expiry. Server side:
compute `watch_until` in the ingest route from the live socket set (no new
table). The client animation needs no change: its lag follows the measured
period automatically.
