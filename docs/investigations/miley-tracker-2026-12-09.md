# Miley's collar silent in HA / casa while the Tractive app is fresh (2026-12-09)

**Root cause:** a bug in aiotractive 2.0.0 (bundled with HA core 2026.11.x). Its
push channel can go dead without raising any error: it stays "connected" but
delivers no tracker events, so HA's Tractive entities freeze at their last values
until the config entry is reloaded. Upstream issue
[zhulik/aiotractive#238](https://github.com/zhulik/aiotractive/issues/238),
fixed in aiotractive **2.1.1** (#241 "Fix the hanging of `Channel.listen()`"),
which ships in **HA core 2026.12.1**. We ran 2026.11.3; HA was updated to
2026.12.1 the same night (see below).

## What we saw

- 2026-12-08 03:29 UTC to 2026-12-09 01:32 UTC: no hardware or position event reached HA.
  It showed `device_tracker` `home` (the power-saving-zone coordinates, accuracy 30),
  battery 90, `power_saving` on. casa correctly showed the collar as silent.
- At 01:32 UTC a reload of the config entry fetched the truth over REST:
  `not_home` about 5 km NE of Home, GPS accuracy 2 m, battery 84, power saving off.
  Push events (`tracker_status`) arrived again from 01:41 UTC (checked with
  aiotractive debug logging).
- The same thing happened from 2026-12-03 14:47 to 2026-12-05 16:11 (battery
  frozen at 44%; fixed by a reload). Both stalls came after brief
  `unavailable` blips, which are the 5 logged channel errors
  (`429 Too Many Requests` from `channel.tractive.com/3/channel`), and after a
  burst of power-saving-zone events. Both match #238 exactly.
- Nothing is logged during a stall: no error, warning or reconnect.

## Why the old HA watchdog never fired

`automation.tractive_watchdog_reload_when_miley_s_collar_goes_silent` reloaded
the entry only if the newest of `device_tracker.last_reported`,
`battery.last_reported` and `battery.last_updated` was more than 12 h old. That
can never be true:

1. aiotractive refreshes the pet details every 30 min and then notifies the
   coordinator, so **every** Tractive entity is written every 30 min, even while
   the channel is dead.
2. The `device_tracker` is a `TrackerEntity`, which has `force_update`, so each
   of those writes also moves `last_updated`/`last_changed`. That is the
   30-min "heartbeat" in its history.
3. The battery's `last_reported` moves on each of those writes too. In the state
   machine (templates) this is visible. **`/api/states` (REST) returns a cached,
   older `last_reported`**: at 01:50 UTC, REST said 01:32 and a template said
   01:41. So do not use REST to check `last_reported`.

Its trace shows `condition/0` failing at 01:00 and 01:30 UTC, during the stall.

## Watchdog now (HA, same automation id `tractive_watchdog_reload`)

Every 2 h at :07 the watchdog does this:

1. It saves what HA shows (lat/lon, battery, power saving, charging).
2. It calls `homeassistant.update_entity` on the tracker. That is one REST
   fetch, about 4 calls to Tractive, and gets the cloud's current data.
3. It compares the two. If the cloud disagrees (moved more than about 50 m, or
   battery, power saving or charging changed), the channel had stalled. It then
   reloads the entry and pushes Devon's iPhone: "Miley's collar data in Home
   Assistant had gone stale (…); reloaded Tractive." If the entities do not come
   back, the push says so.

It reloads at most once per 6 h (`input_datetime.tractive_watchdog_last_reload`).
A collar that is genuinely silent (asleep at Home, flat battery) agrees with the
cloud, so nothing is reloaded. The REST probe also corrects HA's values itself,
so data is at most about 2 h stale even before the reload. casa only sees
`state_changed`, so a probe that finds the same values does not make the collar
look as if it reported.

Tested on 2026-12-09:

- **In sync:** no reload (run `e286eaf5…`).
- **Fake stale battery and power-saving values** set through `POST /api/states`:
  the probe found `battery 90 -> 84%, power saving on -> off`, reloaded, and
  pushed Devon.
- **Run again inside the cool-down:** the change was found but nothing was reloaded.
- The position was not faked on purpose, because that could trigger casa's
  "Miley left Home" alert.

## HA core updated to 2026.12.1 (Devon approved, 2026-12-09 02:20 UTC)

- The pre-update backup is `92a63672` ("Automatic backup 2026.11.3", 2026-12-08 20:20 local).
  It is the restore point if a rollback is ever needed.
- aiotractive in the container is now **2.1.1**. All 73 config entries are
  `loaded`, as before. The automations are 28 on and 1 off, as before. The
  watchdog is on. casa shows Miley fresh again (`report_ms` set, not
  silent, battery 84).
- New in the log after the update. None of it affects tracking:
  - `sensor.miley_scratch_status` (a new Tractive health sensor in 2026.12)
    fails to add: `state value 'occasional', which is not in the list of
    options`. This is an upstream HA bug; that one entity is unavailable.
  - `configuration.yaml:17`: `lovelace: mode: storage` "has been removed,
    please remove it". It is harmless and the dashboards still load. Delete the
    line at the next config edit.
  - Not new: the HomeKit "Basement TV" startup error (`media_player.basement_tv`
    was already missing before the update), the Alexa "communications settings"
    warnings, and frigate's deprecated-constant warning.

## Verified and remaining notes

- On 2.1.1, push `tracker_status` events arrived at 02:31 UTC, confirmed with
  temporary debug logging. Debug logging was turned back off (`warning`) afterwards.
- casa: nothing to change. `People.reportMs()` reads `last_reported` from
  `state_changed` events, which a same-value write does not send. So in practice
  it is the time of the last *changed* value, and the 12 h `silent` rule still
  works. The note in `docs/pet-find.md` that "the battery sensor's
  `last_reported` moves on each real hardware report" is only half true: in HA
  it also moves on the 30-min refresh, but casa never sees those moves.
- Keep the watchdog after 2.1.1. It is cheap (one REST probe every 2 h) and only
  reloads when HA and the Tractive cloud disagree.

## Follow-up: the drive home on 2026-12-08 evening (investigated 2026-12-09)

Devon said Miley's track had no points for the drive back from Wolffs.
**The Tractive cloud recorded the drive. HA never had it, so casa never had
it.** casa dropped nothing it was given.

All times are UTC. CST is UTC−6.

| UTC | Source | What |
|---|---|---|
| 02:01 to 03:31:31 | HA `device_tracker.tracker_myxphexp` | One update about every 10 min at Wolffs. Power saving off, live tracking off. |
| 03:33:14 to 03:40:44 | casa `casa:ios` (Devon's iPhone) | The drive, one fix every ~11 s, 44 points. |
| 03:33:14, 03:35:45, 03:38:13, 03:40:47 | **Tractive cloud** | The collar's fixes during the drive: 12.4, 18.2 and 18.8 m/s, then Home. |
| 03:40:50 | HA | Battery 83→82. This write re-stamps the old Wolffs position. |
| 03:40:51 | HA | The next position HA had: already at Home. |
| 03:41:15 onwards | HA + cloud | Power saving on (Home). KNOWN_WIFI fixes only, about one every 15 min, then the 12 h quiet. |

- Cloud history (`GET graph.tractive.com/4/tracker/MYXPHEXP/positions?format=json_segments`,
  called from inside the HA container with the integration's own login):
  2026-12-08 03:00Z to 2026-12-09 04:00Z has **120 fixes (113 GPS, 7 KNOWN_WIFI)**.
  Outside the power-saving zone there is a fix every ~150 s. The only big gaps
  are power saving at Home: 12 h after 2026-12-08 03:44 and 8.4 h after 15:44.
- From 03:00 to 04:00Z on 2026-12-09 the cloud had 18 fixes. HA had 5 distinct
  positions. The integration's push channel only delivers the *latest*
  position, about every 10 min. aiotractive 2.1.1 has no history call any more:
  `Tracker.positions()` was removed.
- Every distinct HA position in the window is in casa's `location_points`. So
  casa's de-dup and throttle removed nothing.
- Small artefact: casa stamps an HA collar row with HA's `last_updated`. So the
  03:40:50 battery write is stored as "at Wolffs" one second before the Home fix.

**Fix: `src/tractive-history.ts`.** casa now asks the Tractive cloud for the
collar's position history every 10 min (`CASA_TRACTIVE_HISTORY_MIN`). It reads
from 20 min before its newest stored cloud fix, or 24 h back on the first run,
up to now. Each fix goes through `People.ingest()` with its real fix time and
source `tractive:cloud`, so the throttle, pause rule, places and
`UNIQUE(person, ts, source)` all apply. The overlap between polls costs
nothing. Status (configured, last ok, last error, counts) is on
`/api/v1/health` as `tractive_history`. A failed poll stores nothing and keeps
its reason. The collar's freshness and silence still come only from HA's
sensors (`reportMs()`).

**To turn it on** (credential step, Devon's or with his approval): put the
Tractive login in `/opt/casa/.env` as `CASA_TRACTIVE_EMAIL` and
`CASA_TRACTIVE_PASSWORD`. It is the same login HA's Tractive integration
uses. The tracker id comes from `device_tracker.tracker_<id>` in the people
config, or from `CASA_TRACTIVE_TRACKER`. Without them it stays off, and health
says `configured: false`. Its first poll fills in the last 24 h. Older drives
can be backfilled once, with a longer `MAX_LOOKBACK_MS` run, if wanted.

## Follow-up: "2 locations from Devon's phone couldn't be used"

- The bar is the in-memory `refused` count on `/api/v1/people`. It covers
  24 h and is reset when casa restarts (the casa container restarted
  2026-12-09 03:43:16 UTC). On 2026-12-09 at about 12:05 UTC it showed
  `devon: 2 × bad_accuracy`, last at 03:48:09 UTC.
- Cause: at 03:48:09 the iPhone posted two points (`req-3e`, `req-3f`) from an
  iOS cell-tower fix at **±14,472 m**, about 1.6 km from Home. Its matching
  `collector_events` row is `burst_refused/already_running`, accuracy 14472.
  The server refuses a fix with accuracy over `CASA_INGEST_MAX_ACCURACY_M`
  (10 km), and counted it as a *fault*.
- Nothing was lost. The phone's GPS fixes before and after were stored:
  519 `casa:ios` points for Devon in the 24 h. So the iPhone **is** posting
  now. The earlier "TestFlight not posting" problem no longer shows.
- Fix (branch `casa/59a5b665-…`): an accuracy over the cap is now refused as
  `coarse_fix`, and that reason is in `INGEST_ROUTINE`. A coarse cell fix is
  still not stored, but it no longer lights the amber bar. A negative accuracy
  is still `bad_accuracy` and still a fault.
