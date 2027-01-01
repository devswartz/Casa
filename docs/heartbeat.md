# Phone health: telling "resting" from "disconnected"

Status: live (1.0.2). Keep-up added 2026-12-11 (below). Originally built on branch `casa/a5520fe8-heartbeat-and-phone-heal` (2026-12-04).
Code:
`src/phone-health.ts`, `ios/Casa/CollectorHeartbeat.swift`; tests:
`test/phone-health.test.mjs`, `ios/CasaTests/CollectorHeartbeatTests.swift`.

## Why

Devon (2026-12-04): "Vida's location says 3 hours ago, which makes it seem like
she disabled it or something is off with her phone." A parked phone arms a
150 m departure geofence and goes silent **by design** (battery). So "3 h ago"
looked the same as "location turned off / app killed / phone dead".

What Devon wants, in order:

1. **Reliable tracking.** The phone must notice leaving and arriving and report
   at that moment. This is the geofence work, audited below.
2. **A clear difference** between resting normally and really disconnected,
   **without** a frequent heartbeat. Battery saving stays.

## What people see: two looks only

No "resting", "protected", "armed", "checked in" or "quiet" wording anywhere a
person reads. A person is either:

- **Normal.** Full colour, plain facts: the place name or "Driving 38 mph", and
  a simple time. A parked or held person looks exactly like this. They are
  never greyed and get no extra status words.
- **Disconnected**, only on real evidence. A greyed pin and **one plain line**:
  - "Vida's phone is offline since yesterday at 3:12 PM", or
  - "Vida's location is turned off", when her phone itself said the permission
    is no longer Always.

  The existing Ask button is the only action.

The wire format: every `/api/v1/people` row carries
`connection: { offline, line, since_ms }`. The Map (`web/assets/connection.js`,
`isRecent()` / `heroFacts()` / `miniRow()` in `map-view.js`) and the glance
(`state: 'offline'`, `line`) use **only** that. Everything technical (states,
causes, probe results, Low Power Mode, background refresh, the armed region,
app version) goes to `GET /api/v1/health` → `phone_health` and the server log.

## How "disconnected" is decided (fail closed)

`judge()` in `src/phone-health.ts` is the one place it is decided. It is
**offline** only on one of these:

1. **The phone said so.** Its last health report has `authorization` other
   than Always, and there is no fresh fix (While Using with the app open still
   draws a live pin). Shown as "location is turned off". The episode is dated
   from the **first** bad report, so it alerts once, not once per contact.
2. **Nothing heard for 12 h, and probes went unanswered.** Both are needed.
   12 h (`SILENT_MS`) counts from the last contact or fix, held at a place or
   not. At least 2 *scheduled* probes have been sent since then (any contact
   answers every probe), and the 2nd is at least 10 min old. If the last report
   said Low Power Mode or Background App Refresh off, iOS may withhold the
   probe, so **4** are needed (about a day while resting). "Since" is when the
   phone was last heard from.

**Why 12 h** (2026-12-30). Until then the unanswered probes were enough: about
2 h of silence for a phone not at a saved place. Devon kept getting offline
alerts for phones that were fine. In 7 days casa sent 7 offline pushes; 3 were
proven wrong by data the phone uploaded later, the other 4 phones answered by
themselves hours later. iOS delays silent pushes, and the app's uploads can
wait for hours, so an unanswered probe is not proof. Each late answer also sent
"back online" and started a new episode. (Since 2027-01-01 silence is not pushed
at all, see "The alert"; 12 h is now only when casa calls a phone offline.) Measured over 2026-12-11 to
2026-12-30, both phones together: 25 silences over 2 h, 17 over 3 h, the
longest 10.1 h, none over 12 h. 12 h is also the Map's own held fuse. The cost:
a phone that really dies is shown as offline after 12 h, not 2 h. It is visible
sooner on the Map: a phone not held at a place looks old after 45 min.

These are **never** offline:

- **Paused.** Never probed, never judged, never alerted.
- **An old build** (no `heartbeat` key on its envelope). Its technical state is
  `unknown`, with "unknown: app needs update" in `reasons`. It is never accused.
- **APNs not configured, or no registered device.** "probe not possible: …" in
  `reasons`.
- **A failed probe send.** It is counted as a failure, not as evidence.
- **On-demand probes** (below). They never count.

When none of the evidence is there, the person is normal, whatever the age of
the fix. The existing `stale` fuse still applies as before. It is owned by the
Map/presence work (worker 6de08376: held people look normal), not by this
module.

Technical states in `/api/v1/health` (`phone_health.people[]`):

| State | Meaning |
|---|---|
| `live` | fresh fix |
| `resting` | silent, vouched for (`presence().held`: saved place or armed departure geofence) |
| `quiet` | silent, not held, no evidence yet |
| `unknown` | silent, and the build cannot answer probes |
| `location_off` | the phone's own report says not Always |
| `offline` | probes unanswered |
| `paused` | paused |
| `n/a` | not on casa's collector (Home Assistant path) |

Each row also has `reasons[]`, `needs_update`, `last_contact_ms`,
`last_fix_ms`, `last_checkin_ms`, `held`, the probe bookkeeping and the last
`health` report.

## Keep-up: a parked phone stays current (2026-12-11)

Devon (2026-12-11): "I can't have location appearing as stale." and "It needs
to keep up." Vida's phone sat at Wolffs for 14 h with no new fix and, on a
pre-1.0.2 build (never probed), no contact for 9 h overnight, so the Map said
"Vida's phone hasn't reported" while the phone was healthy.

While a person is **held** (a saved place with no reported exit, or the armed
departure circle; `presence('casa:ios').held`), Casa now asks instead of
waiting:

- A **keep-up check-in** every **20 min** (`CASA_KEEP_UP_MIN`, `0` = off): the
  same silent push as the probe, ref `k-…`, so the 1.0.2 app answers it with
  no app change. Every **60 min** instead when the last report said Low Power
  Mode, background app refresh off, or battery ≤ 20 % and not charging. At most
  80 a day (a full day at 20 min is 72).
- Only for a build that answers (`heartbeat`), with a push device, not paused,
  and a last report that **vouches for the hold**: Always, precise not off,
  geofences not stood down. Otherwise nothing is asked and the existing rules
  apply.
- **Not evidence when unanswered.** iOS may withhold background pushes. A
  keep-up is never `pending`; after 2 unanswered it stops until the phone is
  heard from again, and the sparse probe (3 h, 3 h, 6 h …) takes over. A keep-up is never sent while a sparse probe is pending.
- A **confirmation** is any contact while held from a phone whose report vouches
  for the hold (`PhoneHealth.noteContact`, read after the batch's points and
  events are stored, so an exit in the same batch has already ended the hold).
  It is persisted (`phone_probe.last_confirm_ms`), survives restarts, and is
  dropped the moment the hold ends or a newer fix arrives.

What people see: `/api/v1/people` rows carry `confirmed_ms` (held only, newer
than the last fix). The partner card says "At Wolffs since 7:20 PM" and, under
it, **"Still there at 9:40 AM"**; your own row says
"still there at 9:40 AM". Never on a stale, paused, offline or not-held row.
`GET /api/v1/health` → `phone_health.people[]` adds `confirmed_ms`,
`keep_up_due`, `saving_power`, `probe.keep_pending`, `probe.last_keep_ms`.

Faults stay visible: a phone that stops answering still goes stale after the
12 h held fuse (counted from its last contact) and offline at the same 12 h
once the sparse probes are unanswered too; "location is turned off" still comes from the phone's own report.

**What the 1.0.2 app cannot do: send new coordinates.** Its check-in answer is
an events-only batch: `prepareCheckin()` re-arms the collector and heals the
departure circle (`requestLocation()` only when the circle is missing), then
posts `checkin`. So a confirmation is the geofence's word ("has not left"), not
a new fix. Two ways to get real fresh coordinates, neither done here:

1. **Native (App Store release):** in `CollectorController.prepareCheckin`,
   when the freshest fix is older than ~5 min, `captureCurrent(trigger:
   "checkin")` and wait for it (bounded, inside the push's ~30 s), then drain
   the uploader before the check-in posts. The server already accepts the
   point; every keep-up would then refresh `last_ms` with a real fix.
2. **Home Assistant companion app:** `notify.mobile_app_vidas_phone` exists and
   answers `request_location_update` with a fresh HA fix. It needs a `locate:`
   line in `config/people.yaml` (box config) and lifting LocateLimiter's
   signed-off "no timer" rule (2026-11-29), so it is Devon's call.

## Health with every contact

New builds add these to the `device` envelope of **every** ingest batch
(`src/collector.ts` `ENVELOPE_KEYS`; all optional and tri-state, so old builds
parse as nulls):

| Key | Meaning |
|---|---|
| `heartbeat` | protocol version (1). Present = this build answers probes |
| `app_version` | "1.0.2 (81)" |
| `low_power` | `ProcessInfo.isLowPowerModeEnabled` |
| `background_refresh` | `available` / `denied` / `restricted` |
| `battery_level` | 0–100, omitted when unknown |
| `geofences` | the CLMonitor is up (not stood down) |
| `departure_armed_ts` | when the departure geofence was armed (epoch s) |
| `departure_lat`, `departure_lon` | read but **not stored**: the anchor already arrives on `departure_armed` |

`authorization`, `precise`, `battery_state`, `departure` and
`departure_radius` were already in the envelope. The newest report per person
is persisted in `phone_health` (no coordinates), so a restart keeps it.

## The sparse liveness probe

The probe is a silent APNs push: `apns-push-type: background`,
`apns-priority: 5`, payload
`{"aps":{"content-available":1},"casa":{"kind":"checkin","ref":"<id>"}}`.
A new build answers with an events-only batch on the existing ingest route
(the device credential is only allowed there):

```
{"events":[{"id":"…","ts":<s>,"kind":"checkin","reason":"push","ref":"<id>"}],"device":{…}}
```

When probes go out (`probeDue()`):

- **Only** after silence (no contact and no fresh fix):
  - held: first at **3 h**, then 3 h, 6 h, 12 h (cap 12 h);
  - not held: first at **1 h**, then 1 h, 2 h, 4 h …
- At most **10 a day** per person, scheduled and on-demand together.
- Never while paused, never to an old build, and never when the cause is
  already known (location not Always).
- **On demand** when someone opens the Map (`GET /api/v1/people`, for the
  other people): only after 30 min of silence and 30 min since the last probe.
  It is a chance to refresh, and does not count towards offline.

So a healthy resting phone gets about one probe per 3 h of silence, and none at
all while it is reporting. A phone that never answers gets 4 in its first day
and then 2 a day.

The fallback on the phone is a `BGAppRefreshTask`
(`com.devswartz.casa.heartbeat`, earliest ~4 h, iOS decides when). It sends the
same check-in with `reason: "bg_refresh"`. Any contact counts as an answer.

Every probe wake and BG-refresh wake on the phone also **re-arms** the
collector and heals a missing or stale departure geofence before answering.
The probe is a self-heal, not just a question.

## The alert

**Silence is never pushed** (Devon, 2027-01-01). A phone that stays in one place
can be silent for many hours, and nagging about it is not wanted. This holds for
every recipient (the person themself included) and every length of silence, and
nothing replaces it: no reminder, no "back online". The fault stays visible in
casa: the Map greys the pin and says since when the phone has not been heard
from, and `/api/v1/health` lists it. The silent probes carry on.

The one phone-health push is "Vida's location is turned off." (at once, the
phone's own word); when it clears: "Vida's phone is back online".

- **Per viewer, per person, default ON.** The switch is in Smart alerts as
  "Location turned off" (`PUT /api/v1/smart-alerts {person, kind:"offline", on}`;
  the API kind and the table `phone_offline_pref` keep their old names; a row
  exists only once someone turns it off).
- **The person themself** is not told.
- **Some people are never told** (Devon, 2026-12-30: Vida). A user listed in
  `CASA_PHONE_ALERTS_NEVER` (default `vida`; `none` = nobody) never gets the
  location-off or back-online push. It beats every switch, their page does not
  show the switch, and a "back online" they were still owed is settled without a
  push. Enforced in `PhoneHealth.alertOn()`. Everything else they get is
  unchanged.
- **Once per episode.** The episode is dated from the first bad report. It
  survives restarts (`phone_offline_fired`).
- **Quiet hours defer it.** It is not marked during quiet hours, and is sent
  when they end if still true.
- **Back online:** sent once to whoever was told about location off. A pause
  settles the episode silently.
- **Same mode** as place and smart alerts (`CASA_PLACE_ALERTS`: live / dry-run
  / off), the same permission rule (the `people` surface plus `visible_to`)
  and the same APNs channel.

This is about notices on the phone itself. The dog-outside alert still says when
a silent phone is why casa can't tell whether anybody is with her
(`docs/pet-find.md`).

**Removed on 2027-01-01**: the "Casa hasn't heard from X's phone since ..." push
to others and its "back online", the same push to the person about their own
phone, and the opt-in smart alert "Phone gone quiet" / back online. What they
left in the database stays and is inert: `phone_silent_told`, the `off-` rows of
`phone_offline_fired` (an owed "back online" is settled without a push) and any
`quiet` switch in `smart_alert_on` / `smart_alert_opt`.

## Old builds (1.0.1 and earlier)

- Their envelope has no `heartbeat`, so they are never probed. A silent push
  would wake them, and their handler only reloads widgets and sends nothing.
- `authorization` and `precise` were already on their envelope. A 1.0.1 phone
  that reports While Using can still read as "location is turned off". That is
  the phone's own word, so it is evidence, not an accusation.
- Otherwise they are normal, with `unknown` + `needs_update` in
  `/api/v1/health`. They are **never** declared offline by probes.

## What needs a TestFlight build

Everything on the phone: health keys, the probe answer, the BG refresh, and the
re-arm fixes. It goes in the same unbuilt **1.0.2** bundle (see
`docs/ios-bundle.md`). The server side works without it and simply never probes
until a 1.0.2 phone reports `heartbeat: 1`. Not triggered by this change.

Portal and capability steps (Devon's, credentials):

- Push Notifications is already enabled (`aps-environment: production`).
  Background pushes use the same `.p8` key and topic, and no new capability.
- `UIBackgroundModes` gains `fetch`, and `BGTaskSchedulerPermittedIdentifiers`
  lists `com.devswartz.casa.heartbeat` (`ios/Casa/Info.plist`). These are
  Info.plist keys only, with no portal step. `project.yml` still has no
  `info:` block, which would regenerate the plist and drop them.
- CI (`.github/workflows/ios.yml`) checks `remote-notification` and `location`
  are present, and does not mind `fetch`.

## Departure / arrival reliability: the iOS audit

This was a code audit only, syntax-checked with `swiftc -parse`. Nothing was run
on a phone. Line references are for this branch's `ios/Casa`.

| Situation | Verdict | Notes |
|---|---|---|
| Device reboot | **OK** | CLMonitor conditions and `departureAnchor` (UserDefaults) persist. SLC and regions are believed to survive a reboot. |
| Relaunch before first unlock | **Fixed** | Before: the credential (AfterFirstUnlock) was unreadable, so that process dropped every SLC delivery, never built the monitor, never re-armed after unlock, and wrote defaults it could not read. Now `rearm` waits, `attach()` skips the write, and an unlock observer re-arms. Whether iOS launches apps in that window at all is uncertain. |
| Terminated by the system | **OK**, residual **fixed** | Relaunch → `start`/`rearm`; CLMonitor events are redelivered. A process that died mid-drive left the parked phone with no departure circle. The probe self-heal now arms one. |
| User force-quit | **Gap, unfixable** | Apple documents that silent pushes and BG refresh are not delivered to a force-quit app. Whether region and SLC events still relaunch it is **uncertain** (ambiguous docs). Server effect: probes go unanswered → offline after 12 h, which is honest, because it is not reporting. |
| Always → While Using → Always | **Fixed** | The downgrade correctly stops everything. Going back to Always in Settings left the collector dark until the app was opened. A probe now relaunches, re-arms and heals the departure circle. |
| Precise Location off | **Fixed** (visibility); **unfixable** (geofences) | iOS gives no region monitoring with approximate location. The departure `.unmonitored` event used to be ignored, so the envelope still said armed; it now records `departure_unarmed unmonitored`. `precise: false` is in health. |
| Low Power Mode | **OK** for tracking; **unfixable** for probes | SLC and regions keep working (believed). BG refresh and silent pushes may be withheld. That is reported (`low_power`, `background_refresh`), and the server then needs 4 unanswered probes instead of 2. |
| App update | **Uncertain**, self-healing | Conditions are believed to survive. An update is not a force-quit, so a probe reaches the updated, unopened app and re-arms it. On iOS 18, a service session re-taken in the background may not make Always effective; `session_diag` events would show it. |
| No departure circle armed | **Fixed** | `healDeparture` on every probe and BG wake arms one, or re-anchors when a fresh fix is outside the old circle (`departure_unarmed stale_anchor`, then `departure_armed heal_push`). The SLC spine (~500 m) remains the backstop. `CLVisit` monitoring is **recommended, not added**: its events arrive late and need new server event kinds. |
| Does the phone report "armed"? | **Fixed** | `departure`, `departure_radius`, `departure_armed_ts` and `geofences` are on every batch, plus `departure_armed` / `departure_unarmed` events with reasons. The server's departure hold (`presence().held_by`) reads the events. |

Code paths: `CollectorController.start()` → `rearm()` → `startMonitorLoop()` → `syncConditions()` (departure re-added from `CollectorDefaults.departureAnchor`); `prepareCheckin()` / `healDeparture()`; `CollectorCredential.lockedBeforeFirstUnlock`. Phone-side notes: `ios/COLLECTOR.md` §10.

## Thresholds, in one place

`PHONE_HEALTH_DEFAULTS` in `src/phone-health.ts`:

| Setting | Value |
|---|---|
| fresh fix | `CASA_LOCATION_STALE_SEC` (45 min) |
| first probe | 3 h held / 1 h not held |
| backoff cap | 12 h |
| answer grace | 10 min |
| offline after | 12 h of silence and 2 unanswered scheduled probes (4 with Low Power Mode / BAR off) |
| daily cap | 10 probes |
| on demand | 30 min silence, 30 min gap |
| keep-up while held | 20 min (`CASA_KEEP_UP_MIN`), 60 min saving power, stop after 2 unanswered, 80 a day (a full day at 20 min is 72) |
| tick | 60 s |
