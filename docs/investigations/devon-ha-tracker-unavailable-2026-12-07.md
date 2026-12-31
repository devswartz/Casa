# Why device_tracker.casa_devon is unavailable in HA (2026-12-07)

Read-only. No coordinates recorded here. Times UTC unless marked (CST = UTC-6).

## Verdict
The publisher is working as designed. **Devon's phone has not sent Casa a single
casa:ios event since 2026-12-05 15:05:18 UTC (09:05 CST).** The last fix was at
`home`, so the saved-place hold ran its 12 h fuse out at 03:05 UTC = **21:05 CST**,
the exact minute HA went unavailable. Nothing is wrong with config, MQTT or code.

## Evidence
(a) Phone -> casa (casa.db on CT117, read-only)
- Last casa:ios fix: 2026-12-05 15:05:04 (place `home`, acc 9 m, trigger burst).
  Last collector event: 15:05:18. Zero casa:ios points or events since (Vida: current).
- The final 93 events were `burst_refused / already_running` (from 14:54:40): a burst
  started 14:49:40 (trigger speed) and was refused over and over, i.e. the phone's
  collector was wedged/stuck. Last phone_health report 15:05:18, nothing after.
- At 15:06:06 a NEW ingest credential (fd38f13e..., "iPhone") was minted: the app was
  re-paired/reinstalled one minute after the last event. Its `last_seen` is 15:06:06
  and has never advanced, so it has uploaded nothing. The old credential was
  superseded. The `devices` row for that iPhone is "seen" today 11:22 (UI use), so
  the app opens but the background collector is not running/delivering.
- Devon still gets ha:device_tracker.devons_iphone points (44 since Dec 5, latest
  today 11:51): HA's companion app works; Casa's own collector does not.
  That explains the grey map icon and the "No location" Day silences (the Day
  timeline only trusts casa:ios).
(b) Publisher: no refusal bug. people.yaml: devon has ha_person, collector: casa
  (so he is published). `judge()` -> casa:ios only (rule 6); pr.held (saved place
  `home`) -> fuse = heldSec 12 h; now - lastContact (15:05:18) > 12 h -> `stale`.
  No pause (location_pauses empty).
(c) MQTT/logs: casa-api was redeployed 12:24 UTC today; its only ha-mqtt lines are
  connect + `devon unavailable (stale)`. The earlier container's log (the 03:05 flip)
  is gone with the container. Broker side consistent: availability offline retained
  for casa/person/devon. I did not read the broker topics (not needed; no contradiction).
(d) Regression check: commits to src/ha-mqtt.ts, people.ts, collector.ts since Dec 5
  21:05 touch only Map-day UI/place-alert logic (7855e58, 395b5d4, 9a1ddd4, 37b79fe)
  and none changes publishing. Fault began Dec 5 15:05, before any of them.

## Why automations did not fire
person.devon_swartzentruber follows the unavailable tracker -> `unknown`; rule 2 says
unknown never counts as away. Correct by design, but silent.

## Most likely cause
Devon's iOS app: the collector wedged at 14:49-15:05 Dec 5 (burst stuck `already_running`)
and the re-pair at 15:06 left the new credential never uploading (collector not running:
likely needs the app opened/foreground once, "Always" location re-confirmed, or the
credential not wired into the collector after re-pair). Verify on the phone, not by code.

## Fix proposals
1. Devon-side: open CasaHub, check Settings -> collector on, location "Always", re-pair if
   needed. One fix should flip everything back (needs a fresh casa:ios fix; rule 5).
2. Fail visibly (the gap): the 34 h silence produced only a HA `unavailable` nobody
   watched. Add a "Devon's phone has not reported to Casa for N h" alert (phone_offline_*
   tables already exist; check why phone_offline_fired did not push, since its pref/threshold
   is probably tuned to the 12 h held case) and show it on the Casa map icon, not only grey.
3. Optional hardening of the HA side (Devon's call, not safe to do silently): a
   HA binary/sensor from casa/person/devon/availability so HA automations can treat
   "unavailable > X h" as an explicit fault notification instead of unknown-never-away.
4. Collector bug worth a ticket: `already_running` refusals with no burst_end for 15+ min
   (ios/COLLECTOR.md ~1624-1703 documents the fix for age 0; this looks like a recurrence).

## Follow-up (2026-12-07, worker 4bffb81d): corrections, root causes, fixes

### Corrections to the evidence above (read-only, CT117 casa.db)
- **No credential was minted at 15:06:06.** `device_creds` fd38f13e was
  *created* 2026-11-29T23:35:32Z; `last_seen` 2026-12-05T15:06:06Z is its last
  successful authentication. It is not revoked and is Devon's only live one.
- **The burst was not wedged.** Every `already_running` refusal 14:54-15:05
  carries `age 0` (a live fix within the second): the same pattern as every
  normal drive on Dec 4-5. Bursts are in-memory (`burst.running`), so a
  relaunch clears them, and every wake reviews them by wall clock (90 s stall,
  45 min cap). No iOS change was made for this.
- **After the switch to TestFlight the iPhone kept saying it holds a
  credential.** The audit shows ~40 `POST /api/v1/devices` from the iPhone
  (15:06:08 Dec 5 to 11:22 Dec 7), all `has_credential: true,
  want_collector: false`, so the server correctly minted nothing. Only two
  ingest 401s followed (15:18:43, 16:45:40 Dec 5, unattributed), and similar
  401s happened Dec 2/3 while uploads worked. A 401 makes the app clear its
  credential, which would have turned `has_credential` false; it stayed true.
  So the phone holds a credential and posts nothing: the collector is most
  likely disarmed on the phone (`rearm()` stops silently when location
  permission is not Always, the crash-loop stand-down fired, or
  significant-change is unavailable). None of those records an event, and
  the Map card still said "Live location is on."

### Why the "phone offline" push never fired (root cause of the silence)
1. Both phones' last health report has `heartbeat: null` (the App Store build
   sends no heartbeat). `judge()` then returns `unknown: app needs update` by
   its fail-closed design: no probes are ever sent (`phone_probe` is empty),
   so "offline" can never be reached (`phone_offline_fired` is empty).
2. Even when reached, that alert goes only to *other* people
   (`audience()` excludes the person). Devon is never told about his own
   phone, and he is the one who can fix it.

### What changed
- `src/phone-health.ts`: "Casa hasn't heard from your phone since <time>.
  Open CasaHub to fix it." is pushed to the person themself after
  `SELF_SILENT_MS` (3 h) of silence from casa's collector. While the last fix
  is held at a saved place it waits for the 12 h held fuse, because normal
  overnight silences measure 6-10 h. It re-reminds at most once per 24 h,
  defers through quiet hours, skips paused people, settles on contact, and
  logs failures visibly. Separate from the evidence-based viewer alert.
  (Changed 2026-12-30: 12 h for everyone, once per silence, no reminder; see
  `docs/heartbeat.md`.)
- Map (`web/assets/map-view.js`): a stale person's pin label, card and row
  say "Phone hasn't reported since <time>" rather than only an age.
- Own card: holding a credential no longer means "on". It shows
  "Not sending: <plain reason>" (permission not Always, tracking stopped,
  upload refused, uploads stuck, or Casa has heard nothing) with a
  **Reconnect** button. That button asks the server for a fresh credential
  (the old one is revoked) and the app re-arms. It is one tap, never
  automatic.
- `registerDevice` sends the app's collector status. The server audits
  whitelisted scalars (authorization, monitoring, queued, last upload,
  last_error and similar; never coordinates), so the next foreground shows
  WHY a phone is silent.
- Ingest 401s are attributable: the audit says the credential id, the owner
  and the reason (unknown, wrong secret, revoked, expired), never the secret.
