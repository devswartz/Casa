# Incident 2026-12-04: `device_tracker.casa_devon` went `unavailable` at departure

**Effect.** `person.devon_swartzentruber` (its ONLY tracker is
`device_tracker.casa_devon`) went `home → unknown` at 11:35:19Z and
`unknown → not_home` at 11:38:02Z. HA departure automations that trigger
`from: home` never fired; the back door stayed unlocked with the house empty.

## Timeline (all UTC; CT117 runs UTC)

| Time | Event | Source |
|---|---|---|
| 12-03 23:06:17 | Devon's last stored `casa:ios` fix (home). Phone then sat at home; every burst after it was refused client-side (`burst_refused stale_fix`), so no new fixes were stored all night | `location_points`, `collector_events` |
| 12-04 00:07:45 | deploy pull `26c5f4a` (old shutdown code that published `casa/status offline` on SIGTERM) | `/opt/casa` reflog |
| 00:09:43–54 | casa_devon and casa_vida both unavailable 11 s: the old SIGTERM `offline`, already-known bug | HA history |
| 00:21:24–00:36:42 | casa_vida unavailable: last Vida fix 23:21:16 + the 60 min `staleSec` fuse. The running code did not have the held-at-place rule yet | HA history |
| 00:35:30 | deploy pull `3e3b1a0` (adds the delayed Will, stable client id, and held-at-place 12 h) | reflog |
| 00:36:31–42 | casa_devon 11 s blip: the OLD process's last SIGTERM `offline`. Vida came back at 00:36:42 under the new held rule | HA history |
| 00:46 … 11:28 | phone uploads keep arriving (`session_held`, `burst_refused` events). Each upload calls `noteContact()`, so the in-memory contact stays fresh. No fix is stored | `collector_events` |
| **11:34:14** | **deploy pull `729986d` (v=39, Claude page change, nothing touching ha-mqtt)** → casa-api container replaced | reflog |
| **11:35:19** | **casa_devon `unavailable`** (65 s after the pull, i.e. on the new process's first judge) → person `unknown` | HA history |
| 11:38:01 | phone: region `exit home`, `burst_start left_place` | `collector_events` |
| 11:38:02 | first `casa:ios` fix since 23:06 → casa_devon `not_home` → person `not_home` | `location_points`, HA history |

Vida was unaffected at 11:35 because she had fresh fixes, away from home.
Later deploys (12:24, 12:43, 13:11, 13:15) caused no blip because Devon was
on the move with fresh fixes.

## Root cause

`People.contact` (src/people.ts, `private contact = new Map`) holds the
time the phone was last heard from **in memory only**. After a restart,
`lastContact()` falls back to **the newest stored `casa:%` fix** only, which
was 23:06:17, 12 h 29 min old. Devon was held at home, so the fuse was
`heldSec` = 12 h, and `judge()` (src/ha-mqtt.ts) returned `stale` on the
new process's first tick → `casa/person/devon/availability offline`. It
stayed that way until a fresh fix arrived, which was the departure itself.

Before the restart the in-memory contact was fresh (uploads at 11:20 and
11:28), which is why he did not go stale at 11:06:17 (23:06:17 + 12 h).

**What it was not:**
- The MQTT Will or a broker disconnect: that drives `casa/status`, which
  would have taken casa_vida down too (she stayed `not_home`), and the
  restart reconnects within the 60 s Will delay. The outage also lasted
  2 m 43 s and ended exactly on the first fresh fix, not at reconnect.
  Mosquitto's log was not needed and was not read.
- HA re-announcing discovery: nothing in HA history points to it, and the
  timing matches the deploy.
- The geofence exit ending the hold: the exit edge came at 11:38:01, after
  the flip.

**Did our deploys cause it?** Yes: the v=39 deploy (`729986d`, pulled
11:34:14Z) triggered it. The change itself was irrelevant; any restart at
that moment would have done the same. Devon had more than 12 h without a
stored fix while at home, and contact was not persisted. The 00:09 and 00:36
11-second blips came from the pre-`3e3b1a0` SIGTERM `offline`, which is
already fixed.

## Proposed fix (as first written; superseded by "Fix applied" below)

Make contact survive restarts. Every upload that calls `noteContact()`
(src/routes.ts ~2093) also stores its `events` in `collector_events` with
the **server** clock `received_ms`. Events are not stored while paused,
matching `noteContact`'s own pause rule. So on a cold start, take the newer
of the last `casa:%` fix and the last event received:

```diff
--- a/src/people.ts
+++ b/src/people.ts
@@ lastContact(person: string): number | null {
     const known = this.contact.get(person);
     if (known !== undefined) return known;
     if (!this.byKey.has(person)) return null;
-    const p = this.db.prepare(
-      "SELECT ts FROM location_points WHERE person=? AND source LIKE 'casa:%' AND ts<=? ORDER BY ts DESC LIMIT 1",
-    ).get(person, Date.now() + FUTURE_TOLERANCE_MS) as { ts: number } | undefined;
-    if (!p) return null;
-    this.contact.set(person, p.ts);
-    return p.ts;
+    /* Cold start: the in-memory contact died with the old process. A
+       restart must not make a phone that is quietly sitting in a held place
+       look silent (2026-12-04 11:35Z: casa_devon went unavailable on a
+       deploy, and HA's person went unknown at the departure). Collector
+       events are stored on the same uploads that call noteContact(),
+       stamped with the SERVER clock, and are not stored while paused. */
+    const now = Date.now();
+    const p = this.db.prepare(
+      "SELECT ts FROM location_points WHERE person=? AND source LIKE 'casa:%' AND ts<=? ORDER BY ts DESC LIMIT 1",
+    ).get(person, now + FUTURE_TOLERANCE_MS) as { ts: number } | undefined;
+    const e = this.db.prepare(
+      'SELECT MAX(received_ms) AS ms FROM collector_events WHERE person=? AND received_ms<=?',
+    ).get(person, now) as { ms: number | null } | undefined;
+    const ms = Math.max(p?.ts ?? -Infinity, e?.ms ?? -Infinity);
+    if (!Number.isFinite(ms)) return null;
+    this.contact.set(person, ms);
+    return ms;
   }
```

Test to add: a person held at home with a stored fix 12.5 h old and a
collector event received 5 min ago. Construct a fresh `People` on the same
DB to simulate the restart; then `lastContact` is about now and
`HaMqtt.judge` returns `ok`, not `stale`. Positive control: no events → still
`stale`. The index `collector_events_person_ts` is on `ts`, not
`received_ms`. Per person this is a small table, but an index on
`(person, received_ms)` makes the query exact.

Gap this leaves: an upload that carries neither a fix nor events refreshes
contact only in memory. The fuller fix persists contact itself (for example
a `person_contact(person, ms)` row written by `noteContact`, at most once a
minute). Only do that if the events-based version proves insufficient.

### On "a departure must never pass through unavailable/unknown"

- With the patch above, a restart no longer makes a held person stale. The
  Will-delay work already covers the broker side.
- A person who is GENUINELY stale (more than 12 h at home without contact)
  will still go `unavailable` by design (rule 2: never fake presence). If
  that person then leaves, HA sees `unknown → not_home`. Even so, the
  departure is not fully lost on the Casa side: the exit edge and the first
  fix arrive in the same burst, and the state flips to `not_home` at once.
- So the HA automations should not rely on `from: home` alone. They should
  trigger on `to: not_home` (optionally `not_from: not_home`) for the house-empty
  checks. That belongs to the Home Assistant manager, not casa.

## Fix applied (2026-12-04, branch `casa/22997d88-fix-restart-must-not-mak`)

Chosen: **persist contact itself**, with the events query as a backstop.

- New table `person_contact(person PRIMARY KEY, ms)`, server clock.
  `noteContact()` writes it at most once a minute per person
  (`CONTACT_WRITE_MS`); `People.stop()` (called on SIGTERM) flushes the exact
  value. Nothing is written while paused, same as the in-memory value.
- Cold start: `lastContact()` = max(`person_contact.ms`, newest `casa:%` fix,
  `MAX(collector_events.received_ms)`), each capped at now, so a future
  timestamp cannot keep a silent phone alive. New index
  `collector_events(person, received_ms)`.

Why both: the persisted row is the real thing, so it also covers an upload
that carries neither a fix nor events (the gap the events-only patch left),
and it does not depend on a diagnostic table that `purge()` trims. The events
term covers the first boot after this deploy (no row yet) and a crash inside
the one-minute throttle. Losing up to a minute on a crash is nothing against
the 60 min and 12 h fuses.

The rule itself is unchanged: genuine silence past `heldSec` (12 h held) or
`staleSec` (60 min elsewhere) still makes the tracker `unavailable`. Only
"silence" caused by our own restart is gone.

Re-checked, unchanged: `HaMqttPublisher.stop()` publishes nothing (neither
`casa/status` nor any `casa/person/*/availability`) and drops the socket
without DISCONNECT; the stable client id with `clean: false` resumes the
session; the new process re-asserts per-person availability `online` (retained)
on connect, never `offline`, when the person judges `ok`.

Tests (`test/ha-mqtt.test.mjs`, "restart: …"): held at Home, fix 12.5 h old,
contact 5 min old, fresh `People` on the same DB → `ok` (crash, no stop);
same via a collector event only → `ok`; positive controls → `stale` (no
contact; contact itself 12.5 h old; a future contact); throttle and flush;
paused unchanged across a restart; shutdown publishes nothing and the
restarted publisher sends availability `online` only. Four of them fail on the
old `people.ts`, as they should.

Still open (not casa): HA's house-empty automations should trigger on
`to: not_home`, not only `from: home` (see above). Noticed, not changed: the
publisher's post-resume `freshAfter` is in memory, so after a restart a
person resumed earlier is judged on contact/staleness alone.
