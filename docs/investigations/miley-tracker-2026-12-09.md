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

## Still to do

- Debug logging for `aiotractive` was turned on again after the restart, to
  confirm push works on 2.1.1. It is runtime-only and is lost on the next HA
  restart. Turn it off with `logger.set_level {"aiotractive":"warning"}`.
- casa: nothing to change. `People.reportMs()` reads `last_reported` from
  `state_changed` events, which a same-value write does not send. So in practice
  it is the time of the last *changed* value, and the 12 h `silent` rule still
  works. The note in `docs/pet-find.md` that "the battery sensor's
  `last_reported` moves on each real hardware report" is only half true: in HA
  it also moves on the 30-min refresh, but casa never sees those moves.
- Keep the watchdog after 2.1.1. It is cheap (one REST probe every 2 h) and only
  reloads when HA and the Tractive cloud disagree.
