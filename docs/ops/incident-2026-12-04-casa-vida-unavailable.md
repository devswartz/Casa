# Incident 2026-12-04: `device_tracker.casa_vida` went `unavailable` at 15:32Z

Read-only investigation (worker e96b7134). No code, config, container or
deploy was touched.

**Effect.** `device_tracker.casa_vida` went `not_home → unavailable` at
15:32:02.70Z and `person.vida_wolff` (its only tracker) went
`not_home → unknown` at the same instant. It was **still unavailable at
15:40Z**, when this was written: no new contact from her phone since 14:31:53Z.
It comes back on her next fresh `casa:ios` fix (rule 5), most likely when she
drives off and the departure geofence fires.

## Verdict in one line

**Casa did exactly what its design says; the design is what is wrong for this
case.** Vida parked at 14:01Z at a spot that is not a saved place. Her phone,
correctly, went quiet: it had armed a 150 m departure geofence around that
spot and had nothing to report. Outside a saved place the not-held
`staleSec` fuse is 60 min, so 60 min after the last contact (14:31:53Z) the
publisher judged `stale` and sent availability `offline`. Not the restart,
not MQTT, not the docker build, not a dead phone.

## Timeline (UTC; CT117 runs UTC)

| Time | Event | Source |
|---|---|---|
| until 13:45 | at Wolffs (saved place), held | HA attrs `place: Wolffs` |
| 13:45:48–14:00:01 | driving, fixes every ~10–30 s, `casa:ios` | HA history, `location_points` |
| 14:01:10 | stops at 43.39248, -88.26345 (no saved place; nearest, Bend City, is ~7 km off) | `location_points`, `places` |
| 14:06:11 | **last fix** (acc 24 m, speed 0) | `location_points` |
| 14:08:27 | `burst_end motion_stationary`, then `departure_armed` (radius 150 m at the 14:06 fix) | `collector_events` 811/812 |
| 14:31:53.882 | phone wakes once: `burst_refused stale_fix`, motion unknown, same coordinates. The upload calls `noteContact()` → **last contact 14:31:53.882** | `collector_events` 816, `person_contact.ms` = 1796394713882 |
| 14:44:49 | deploy pull `79c8ded` (v=44) | `/opt/casa` reflog |
| 14:46:01 | new casa-api container started; MQTT connected 14:46:02 as the stable id `casa-8d7aa946` | `docker inspect StartedAt`, api log |
| 14:46 (cold start) | `lastContact('vida')` = persisted `person_contact` 14:31:53 (the persisted-contact fix works: without it she would have been stale at 15:06:11, one hour after the last fix) | code + table |
| 15:26:08–13 | Vida's account streams an audiobook through Casa (`/api/v1/s/books/audio/vida/...`): her phone is on and online | api log |
| 15:26:38 | deploy pull `6d85dfa` (v=45): image build fails, old container keeps running | reflog, task brief |
| **15:32:02.699** | api log `ha-mqtt: vida unavailable (stale)` → HA 15:32:02.696 `unavailable`, person `unknown` | api log, HA history |
| 15:40 | still `unavailable`; newest Vida event still 14:31:53, newest fix still 14:06:11 | HA state, DB |

15:32:02.7 − 60 min = 14:32:02.7, i.e. contact 14:31:53.9 + 60 min, noticed on
the next judge tick (`tick()` re-judges everyone; no message needed).

## Which `judge()` rule fired

`src/ha-mqtt.ts` `judge()` at 79c8ded, in order:

1. `paused`: no; the log says `(stale)`.
2. `no_fix` / not `casa:ios`: no; newest fix is `casa:ios`.
3. **`stale`: yes.** `pr.held` is false because `place_id` is null (rule 7:
   only silence INSIDE a saved place is "still there"), so `fuse = staleSec =
   3600 s`; `now − contact = 3600.8 s > fuse`.
4. `awaiting_fresh_fix`: not reached.

## What it was not (with evidence)

- **Not a restart.** casa-api `StartedAt` 14:46:01, 46 min before the flip;
  the failed v=45 build never replaced it. Contact survived the 14:46
  restart via `person_contact` (14:31:53 is exactly what judge used).
- **Not MQTT / the Will / Casa's health.** The api log since 14:40 has
  exactly three MQTT lines: connect, connected (14:46:02), and the
  `vida unavailable (stale)` line; no disconnect, error or reconnect. A
  `casa/status` offline would have taken `casa_devon` down too
  (`availability_mode: all`); it stayed `not_home` throughout.
- **Not CPU/memory starvation from the docker build.** CT117: no OOM or hung
  task in `dmesg`; 1.3 GB available of 2 GB, 72 MB swap; PSI memory
  `full` 0.00, CPU `some` avg300 0.97 %. The flip lands on the minute the
  60 min fuse expires, not on a stall. (`docker stats` history does not
  exist; `docker events` for the window returned nothing within 20 s, so it
  was not used as evidence either way.)
- **Not the collector being off, iOS killing it, Low Power Mode or no signal,
  as far as can be seen.** The collector's own 14:08 decision was "stationary,
  geofence armed, stop": silence is its normal behaviour at rest. It woke and
  uploaded at 14:31:53, and her phone was streaming from Casa at 15:26. iOS
  cannot be ruled out of having dropped the region, but nothing points to it.

## So: phone-side or Casa-side?

Phone-side behaviour was **correct and by design** (COLLECTOR.md §8.2: a
departure geofence around wherever the phone settles; exiting it starts a
burst at once). Casa also behaved **per its current design** (rule 7: only a
saved place earns the 12 h hold). The mismatch: the server's hold rule knows
about saved places but not about the departure geofence, which is the very
same "silence means still there" guarantee from the phone, just around an
unnamed spot. Any stop longer than ~60 min somewhere unsaved (a shop, a
friend's house, a doctor) will make her `unknown` in HA. For Devon this
happened less often only because his stops are mostly saved places.

## HA impact

While she is `not_home` the damage is limited but real:

- Anything conditioned on "everyone away" (house-empty checks) now sees
  Vida `unknown`, so per rule 2 the house never counts as empty while she is
  stale, even though she is 7+ km away. That is the safe direction for
  presence but the unsafe one for "lock up / arm when empty".
- Her eventual return arrives as `unknown → home` (or `unknown → not_home →
  home`): automations with `to: home` still fire; any with `from: not_home`
  miss it. If she goes stale while held at Home past 12 h and then leaves,
  `from: home` departure triggers miss too (the 2026-12-04 11:35 Devon case).

## Change needed: yes (proposal, not implemented)

### 1. Casa (casa owner): treat an armed departure geofence as a hold

In `People.presence()` (`src/people.ts`, the `held:` computation, ~line 1897
on main), make `held` also true when the phone has told us it is watching a
departure geofence around the last fix and has not reported leaving it:

```
held = !gap && (
  (placeId !== null && !exitedSince(person, placeId, last.ts))
  || armedAtLastFix(person, last)          // new
)
```

`armedAtLastFix`: the newest `departure_armed` / `departure_unarmed` /
`edge` event for the person (by `received_ms`) is a `departure_armed`,
received at or after the last fix, whose `lat/lon` is within its `radius` of
the last fix; and no `edge` with `departure_exit` / `exit` and no
`burst_start` since it. (Both `departure_armed` events from today carry
`lat`, `lon`, `radius`, and are stored with the server clock.)

Effect: the fuse becomes `heldSec` (12 h) at an unnamed resting spot exactly
as at a saved place; state stays `not_home`, `place` stays `null`. The 12 h
cap, pause, the rule-5 fresh-fix-after-stale, and "never fall back to HA"
are unchanged. A tracker never claims presence the phone has not vouched
for: the geofence IS the phone vouching. The residual risk (iOS silently
dropping the region, or a force-quit app not being relaunched for it) is the
same one the saved-place hold already carries, measured at 20/20 departures
caught (`docs/ops/held-at-place-miss-rate.md`); a cheap guard is to require
the app's later wakes, when any, to report the same position (14:31:53 did).

Also worth surfacing on the health endpoint: `reason: 'stale'` with a
`held_by: place | departure | none` field, so the next one of these explains
itself.

Tests to add (`test/ha-mqtt.test.mjs`): last fix outside any place, a
`departure_armed` at that fix, contact 61 min old → `ok`; same with a
later `departure_exit` edge → `stale`; armed event far from the fix →
`stale`; armed before the fix (older spot) → `stale`; 12.5 h → `stale`.

Rejected alternatives: raising `staleSec` globally (would hide a phone that
genuinely died mid-drive); saving every stop as a place (does not scale; Devon
can still save this spot if it is a regular one).

### 2. Home Assistant (HA manager, not casa)

Independent of (1), automations should not depend on passing through a known
state: departures on `to: not_home`, arrivals on `to: home` (no `from:`), and
house-empty conditions should decide explicitly what `unknown` means. This
was already raised in `incident-2026-12-04-casa-devon-unavailable.md`.

## Commands used (all read-only)

- HA: `GET /api/history/period/...` for `device_tracker.casa_vida`,
  `person.vida_wolff`, `device_tracker.casa_devon` (with attributes);
  `GET /api/states/...`.
- CT117: `git reflog`, `docker inspect -f '{{.State.StartedAt}}'`,
  `docker logs --since 2026-12-04T14:40:00Z casa-api`, `dmesg`, `free -m`,
  `/proc/pressure/*`, `sqlite3 -readonly data/casa.db` on `location_points`,
  `collector_events`, `person_contact`, `places`.

## Fix applied (2026-12-04, branch `casa/33519afe-fix-armed-departure-geof`)

Proposal (1) implemented, with the guards tightened. Not deployed.

**Code.** `People.presence()` (`src/people.ts`) now returns
`held_by: 'place' | 'departure' | null` next to `held`. A saved place is
checked first and works as before. If there is no place hold,
`People.armedAtFix()` decides `'departure'`, reading only the database, so a
restart changes nothing. It needs all of these:

- **The arm is sane.** The newest `departure_armed` (ordered by phone clock,
  then id) has lat/lon, `0 < radius <= 400` and anchor accuracy known and
  `<= 200 m`. Those are the bounds in `CollectorBurstPolicy`
  (`departureRadiusMax`, `anchorAccuracyMax`). It is not stamped in the
  future (beyond `FUTURE_TOLERANCE_MS`) and was not received in the future.
- **Same stop.** The last fix is inside that circle and not moving
  (speed `<= 2 m/s`). Its own accuracy must be known and no wider than the
  circle or 200 m. A coarse or accuracy-less fix is not a hold. The phone
  only anchors at a fix at most 5 min old, and that anchor ties the arm to
  this spot.
- **Nothing since the arm says she moved.**
  - Every fix of the same source taken after the arm is inside the circle
    and not moving.
  - No collector event after the arm is one of: an `edge` `exit` or
    `departure_exit` (any place), `burst_start`, `departure_unarmed`, or
    the collector standing down (`burst_end stopped`, `session_released`,
    which `stop()` records as it removes every condition).
- **No pause since the arm.** Events are not stored while paused, so an
  exit during a pause would be invisible. A paused person is never held, and
  after a resume the phone has to arm again.

`judge()` (`src/ha-mqtt.ts`) still applies `heldSec` to the **last
contact**, exactly as for a saved place. Genuine silence past 12 h still
goes `unavailable`, and rule 5 (a fresh fix after pause or stale) is
unchanged. The health endpoint now reports `held_by` per person.

**Tests** (`test/ha-mqtt.test.mjs`, fake clock driving both `People` and
the publisher). These replay Vida's exact timeline: Wolffs exit 13:45:47,
the drive, park 14:01:10, last fix 14:06:11 (24 m), `departure_armed`
14:08:27 at that fix (r = 150 m), `burst_refused stale_fix` 14:31:53.882.

- 15:32:02.7 → `ok`, `not_home`, `held_by: departure`. Positive control
  without the arm → `ok` at 59:59 and `stale` at 15:32:02.7, which
  reproduces the incident.
- contact + 12 h − 1 s → `ok`, + 1 s → `stale`, arm + 12.5 h → `stale`.
  The bound counts from the last contact (14:31:53), not from the arm.
- A fresh `People` on the same DB (restart) → still `ok`/`departure`.
- Each of these after the arm → not held, `stale` at 15:32:
  `departure_exit`, `exit`, `burst_start`, `departure_unarmed`, and
  stood-down. So does a moving fix, a fix outside the circle, or
  left-and-came-back. A resting fix inside the circle keeps the hold.
- Each of these → not held: arm 1 km away, no radius, 5 km radius, anchor
  accuracy unknown or 350 m, last fix accuracy 300 m or null, moving last
  fix, arm stamped in the future, newest arm at an older spot (Wolffs).
- Pause → `paused` and not held. After resume → not held until a new arm.
- A saved place still reports `held_by: place`.

Suite: `npm run build && timeout 600 npm test` gives 1267 tests, 1266
pass, 0 fail, 1 skipped (the opt-in real-Mosquitto test).

### Reviewed and left alone (no evidence for a change)

- **Significant-location-change.** The spine runs whenever the collector
  is on and records no "armed" event. Its silence only means "not ~500 m
  from somewhere", which is weaker than the 150 m departure circle and
  already covered by it. No change.
- **Low Power Mode.** The collector neither reads nor reports it (no
  `lowPower` anywhere in `ios/Casa` or `src`). Nothing on the server can
  act on it. No change.
- **`burst_paused` / `burst_resumed`.** These happen inside a running burst
  while fixes are flowing, so they never cause a long silence.
- **`session_diag` (e.g. `always_authorization_denied`).** This could mean
  geofences stop being delivered, which would undermine BOTH holds. Nothing
  so far shows it happening at rest, so it does not end a hold yet. If a
  miss is ever traced to it, add it to the clearing set (and to
  `exitedSince` for places).
- **Asymmetry, noted.** The saved-place hold still ends only on an exit edge
  or a new fix. It ignores `burst_start` and pauses, as before. The
  departure hold is deliberately stricter, because an unnamed spot has no
  second line of defence.
- **The Map's own `held` (`People.one()`, ~45 min `locationStaleSec`).**
  Still place-only, so the Map greys Vida out at an unsaved stop while HA
  keeps her. Out of scope here. Adopting `presence().held_by` there would be
  a one-line follow-up.
- **`server.ts` `someoneHome()`** uses `presence().held`. It now treats a
  departure-held person as known-not-home for up to 12 h instead of 60 min.
  That is the intended reading.

## Follow-up: the Map no longer greys a held person (2026-12-04)

Devon: Vida's picture was grey in the tracker while she sat at the unsaved stop.
Cause: `People.one()` (the Map payload) computed `held` from the saved place
only, so `stale` ran on the 45 min fuse. Now `one()` takes `held`/`held_by` from
`presence()`, the same verdict HA publishing uses, and counts the 12 h limit
from the last contact (`max(last fix, lastContact)`), as `judge()` does.
`stale` therefore agrees with HA's `unavailable`. New fields: `held_by`,
`rest_since_ms` (start of the unbroken run of resting fixes inside the armed
circle). A held person is not a `gap` ("no data") either. The card reads
"Resting here since 9:06 AM" with the age chip as the last update; the glance
says "Resting here since …". Not held and silent (moving, exited, paused-then-
resumed without a new arm, no arm) still greys after 45 min with "last seen".
Unchanged on purpose: smart-alert/pet/live/together freshness (they use their
own 45 min fuse on the last fix, so an alert never fires on a quiet phone's old
position), and `someoneHome()` (already used `presence().held`).
