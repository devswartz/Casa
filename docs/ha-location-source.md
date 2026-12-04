# Casa as Home Assistant's source of truth for location

Status: **design only** — nothing in HA, on CT117 or in Casa's code has been
changed. Investigation 2026-12-03 (read-only: HA REST/websocket, HA config files
copied out through the guest agent with md5 check, Casa's DB opened `mode=ro`).

Goal (Devon): Casa decides where Devon (and later Vida) is; Home Assistant's
`person.*` entities follow Casa. When a person **pauses sharing** in Casa, HA
must not get a stale or made-up location.

---

## 1. Current state (evidence)

### 1.1 HA people and their trackers

HA 2026.11.3, `http://192.168.12.180`. `person/list`:

| person | `device_trackers` (in order) | currently `source` |
|---|---|---|
| `person.devon_swartzentruber` | `device_tracker.devons_iphone` (mobile_app, GPS), `device_tracker.nmap_tracker_ea_04_ac_90_b0_60` (nmap, router) | `device_tracker.devons_iphone` |
| `person.vida_wolff` | `device_tracker.vidas_phone` (mobile_app, GPS) | `device_tracker.vidas_phone` |

Both people are linked to HA users (`user_id` set). Vida **already has** a
person entity and a working companion-app tracker (iPhone15,4, ~2–5 m accuracy).

Other `device_tracker.*` in HA, none attached to a person:

- `device_tracker.devons_ipad` — mobile_app, last moved 2026-12-01, sits at home.
- `device_tracker.tracker_myxphexp` — Tractive collar (Miley the dog).
- ~95 `nmap_tracker` router entities (16 enabled, the rest
  `disabled_by: integration`), plus `device_tracker.1_1_1_1` (ping, disabled).
- **No** `device_tracker.casa_*` exists, and there is no `known_devices.yaml`:
  Casa's existing push (see 1.4) has never been switched on.

Devon's nmap tracker is stale and harmful-in-waiting: it uses a randomised
private MAC (`ea:04:…`), says `not_home` with
`reason: Device not found in initial scan`, and has not updated since
2026-12-01 22:03. **HA's person logic lets a router tracker that says `home`
override every GPS tracker** — so while it stays on the person, it could
report Devon `home` even when Casa says otherwise or is paused.

### 1.2 Integrations involved

`mobile_app` (Devon's iPhone, Devon's iPad, Vida's phone), `nmap_tracker`,
`tractive`, `ping`, and `mqtt` (Mosquitto add-on `core_mosquitto` 7.1.3,
started, boot auto; already serving 39 MQTT-discovery entities; 1 login
configured; **port 1883 is reachable from CT117**, 8883 is not listening).
No `owntracks`, `gpslogger`, `traccar`, `icloud` or `life360`.

### 1.3 What depends on presence

Swept the live `automations.yaml`, `automations_webhooks.yaml`, `scripts.yaml`,
`scenes.yaml`, `configuration.yaml`, all `dashboards/*.yaml`, `.storage/lovelace*`
and `.storage/homeassistant.exposed_entities` with `rg --no-ignore --hidden`
(positive control: `light.` matched 18/12/22 times in the same files).

| automation (id) | trigger / condition | action |
|---|---|---|
| `garage_door_arrival_open` | **zone enter** `zone.home` on **`device_tracker.devons_iphone`** (not the person) | **opens garage door**, notifies Devon |
| `locks_unlock_on_arrival` | **zone enter** `zone.home`, either person | **unlocks front + back doors** |
| `locks_relock_after_late_arrival` | zone enter `zone.home`, 20:00–06:00 | relock after 15 min |
| `locks_lock_when_house_empty` | either person `to: not_home`, both `not_home` | lock doors |
| `lights_off_when_house_empty` | same | `script.all_lights_off` |
| `wax_melt_presence_schedule` | person `to: home` / `to: not_home` + quiet hours | wax melt on/off |
| `christmas_tree_presence_schedule` | same | tree on/off |

- Scripts, scenes, `configuration.yaml`, YAML dashboards: no person/tracker/zone
  references (the only `zone:` hit is the ComfortSync thermostat's HVAC zone).
- Dashboard **Map** (`/map`, storage mode, `strategy: map`) auto-shows every
  person and zone.
- Exposure: only `zone.home` appears in `exposed_entities` (conversation:
  not exposed). Person/tracker entities are not exposed to Alexa/HomeKit/Assist.
- Notifications use `notify.mobile_app_devons_iphone` (many automations) and
  `notify.mobile_app_vidas_phone` (2). **The companion app has to stay
  installed for notifications** even after it stops supplying location.

### 1.4 Zones vs Casa places

HA: **only `zone.home`** (core config, 43.44011, -88.19184, **radius 100 m**);
`zone/list` (storage zones) is empty.

Casa (`places` table, live DB on CT117):

| id | radius | `ha_zone` |
|---|---|---|
| home | **150 m** | `zone.home` |
| wolffs, bend-city, ymca, work | 150 m | — |

So the two have **already diverged**. Casa seeded Home from `zone.home` once;
`CASA_PLACE_RADIUS_M` (150) then made every place 150 m. HA thinks "home" is
a 100 m circle, Casa a 150 m one, with a 50 m exit margin on top. Casa's other
four places don't exist in HA.

### 1.5 What Casa already does with HA

Casa already talks to HA a lot (`src/ha.ts`: one websocket state stream plus
REST `callService`; `CASA_HA_URL` / `CASA_HA_TOKEN` set in `/opt/casa/.env`).
For location specifically:

- **Reads**: `People` subscribes to tracker state changes and calls `ingest()`
  with source `ha:<entity_id>` (`src/people.ts` header, `onTrackerState`).
- **Own collector**: the CasaHub iOS app posts to `POST /api/v1/ingest/location`
  with source `casa:ios`. Only members with `collector: casa` in
  `config/people.yaml` can enrol — today **Devon only**. Running since
  2026-11-29 23:30Z.
- **Write-back exists but is off**: `pushToHa()` (`src/people.ts:2306`) calls
  `device_tracker.see` with `dev_id: casa_<person>` for `casa:*` points, gated
  by `CASA_LOCATION_PUSH_HA` (default `false`, not set in `.env`).
- **Zones**: `seedPlaces()` copies `zone.*` into `places` once; Casa refuses to
  delete a place that mirrors an HA zone; it never writes zones back to HA.
- `config/people.yaml` on CT117: Devon `trackers: [device_tracker.devons_iphone]`,
  `collector: casa`; Vida `trackers: [device_tracker.vidas_phone]` (HA-sourced);
  Miley `trackers: [device_tracker.tracker_myxphexp]`, no `ha_person`.

Data quality, Devon, last 24 h (stored after Casa's 25 m / 60 s throttle):

| source | stored points | mean accuracy | with battery | with speed |
|---|---|---|---|---|
| `casa:ios` | 227 | 3.1 m | 227 | 208 |
| `ha:device_tracker.devons_iphone` | 21 | 9.7 m | 21 | 0 |

Casa's collector is already about 10× denser and more precise than the
companion app. **Casa is ready to be the source.**

---

## 2. Requirements this design has to meet

1. HA's `person.*` follows Casa's decision for anyone with `collector: casa`.
2. **Pause**: no new location reaches HA, and HA does **not** keep showing the
   last one. The person becomes `unknown` and never a made-up `home`/`not_home`.
3. **Stale** (no word from the phone for too long) → `unknown`, the same as
   pause but with a visible reason.
4. **Casa down / unreachable** → visible in HA (entity `unavailable`), never a
   frozen last state.
5. **HA restart** must not bring a stale position back.
6. One place definition. No second geofence that disagrees.
7. Credentials live only in `/opt/casa/.env` on CT117. Devon makes them.
8. Rollback is one step.

---

## 3. Options for feeding HA from Casa

| Option | How | Attributes | Pause / stale → unknown | Casa down → visible | HA restart | Auth | Verdict |
|---|---|---|---|---|---|---|---|
| **A. `device_tracker.see`** (legacy; code already exists) | REST service call per fix | gps, gps_accuracy, battery; no speed/course | **No.** Legacy trackers can't go unavailable. Only hack: `location_name: "unknown"` | **No.** Keeps its last state forever | **Restores last state** (RestoreEntity) → stale position after restart | existing HA token | Reject: breaks requirements 2, 4, 5. Legacy platform, writes `known_devices.yaml`, no unique_id/device. |
| **B. Pretend to be a `mobile_app`** (register a fake companion device per person, push `update_location` to its webhook) | REST registration, then webhook | full (accuracy, battery, speed, course, altitude) | **No.** No unavailable state; restores last state | No | Restores last state | user token to register; the webhook id is a bearer secret | Reject: same staleness problem, and it impersonates the companion app (adds a phantom `notify.mobile_app_*`). |
| **C. MQTT discovery `device_tracker`** (recommended) | Casa publishes discovery config + state + JSON attributes + availability to Mosquitto | anything: latitude, longitude, gps_accuracy, battery_level, speed, course, altitude, plus Casa extras | **Yes.** Per-person availability `offline` → `unavailable` → person `unknown` | **Yes.** MQTT Last Will on `casa/status` → every Casa tracker `unavailable` within the keep-alive | MQTT entities don't restore state. Non-retained state means `unknown` until Casa republishes on HA's birth message | one MQTT login (Mosquitto add-on) | **Recommended.** Broker already running and in use; 1883 reachable from CT117; proper entities with unique_id and device; no HA-side code. |
| **D. Custom HA integration** (`custom_components/casa`, pulls Casa's API/SSE) | HA polls or subscribes to Casa | anything | Yes | Yes (pull fails → unavailable) | Clean | Casa API token stored in HA | Strong but heavy: Python code to maintain inside HAOS, deployed through the guest agent, HA restart per update. Keep as the fallback if MQTT is unwanted. |
| **E. `POST /api/states/device_tracker.casa_x`** (write raw state) | REST | anything | can write `unavailable` | No (nothing flips it if Casa dies) | Vanishes on restart (OK) | HA token | Reject: not a real entity. HA documents it as display-only. Nothing marks it unavailable when Casa dies. |
| F. OwnTracks/GPSLogger/Traccar-shaped webhook | HA integration + Casa mimics the protocol | partial | No unavailable | No | Restores | webhook id | Reject: same as B, plus a protocol to mimic. |

### Trade-offs that apply to every option

- **Attributes**: HA's person copies `latitude`, `longitude`, `gps_accuracy`
  from its source tracker. Battery, speed and course show up only on the
  tracker. C and D can carry all of them. A carries only battery.
- **Zones**: with lat/lon only, HA works out home/not_home from its own zones.
  With an explicit state, Casa decides. See §5.
- **Rate**: every attribute change is a recorder row (10-day purge). Publishing
  only stored points (25 m / 60 s throttle, ~230/day for Devon) is fine.
  Never put a "last seen" timestamp that changes on every heartbeat into the
  attributes.
- **Security**: the garage door and door locks will act on Casa's word. Casa's
  ingest endpoint is reachable from the internet. So is the companion app's,
  through HA's external URL, so this is not new exposure, but it moves the
  trust onto the Casa collector credential. (Noted only. No hardening proposed.)

---

## 4. Recommended design

### 4.1 Shape

```
CasaHub iOS ──POST /api/v1/ingest/location──▶ Casa (CT117)
                                               │ ingest() → places/visits (hysteresis)
                                               │ HaPresencePublisher
                                               ▼
                        MQTT 192.168.12.180:1883 (Mosquitto add-on, login "casa")
                                               ▼
     HA mqtt integration → device_tracker.casa_devon ──▶ person.devon_swartzentruber
```

New Casa module `src/ha-presence.ts` (replaces the `device_tracker.see` path in
`pushToHa()`), connected with the `mqtt` npm package.

**Topics** (prefix `casa/`; discovery under HA's default `homeassistant/`):

| topic | retained | payload |
|---|---|---|
| `casa/status` | yes | `online` on connect. **Last Will** `offline` |
| `homeassistant/device_tracker/casa_<key>/config` | yes | discovery config (below) |
| `casa/person/<key>/availability` | yes | `online` / `offline` |
| `casa/person/<key>/state` | **no** | `home` \| `<place name>` \| `not_home` |
| `casa/person/<key>/attributes` | **no** | JSON (below) |

Retained availability is safe: it can only ever say "offline", or "online"
while Casa is connected. If Casa dies, the LWT overrides it through
`availability_mode: all`.

Discovery config for Devon (`default_entity_id` replaced the deprecated
`object_id` in HA 2025.10; confirm against the running 2026.11 when building T1):

```json
{
  "name": null,
  "unique_id": "casa_devon_location",
  "default_entity_id": "device_tracker.casa_devon",
  "device": { "identifiers": ["casa_person_devon"], "name": "Devon (Casa)",
              "manufacturer": "Casa", "model": "Location" },
  "source_type": "gps",
  "state_topic": "casa/person/devon/state",
  "json_attributes_topic": "casa/person/devon/attributes",
  "payload_home": "home",
  "payload_not_home": "not_home",
  "availability_mode": "all",
  "availability": [
    { "topic": "casa/status" },
    { "topic": "casa/person/devon/availability" }
  ],
  "icon": "mdi:map-marker-account"
}
```

Attributes:

```json
{ "latitude": 43.46919, "longitude": -88.06941, "gps_accuracy": 3,
  "battery_level": 95, "speed": 25, "course": 270, "altitude": 250,
  "casa_place": "work", "fix_ts": "2026-12-03T20:54:50Z", "source": "casa:ios" }
```

Send `speed`/`course`/`altitude`/`battery_level` only when the phone reported
them, and never guess them. `fix_ts` is the phone's fix time, not publish time.
It changes only when there is a new fix, so it adds no recorder churn.

### 4.2 Who decides home/not_home: Casa

Casa publishes an explicit **state** (`home`, a place name, or `not_home`)
worked out by its own place resolver, with the 50 m exit margin and the 3-min
dwell rule. HA's MQTT tracker uses an explicit state as-is, so HA's zone maths
doesn't pick the state. This gives one decision-maker with hysteresis, and a
phone jittering at the boundary can no longer flip the house's locks.

Consequence: HA **zone triggers** (`trigger: zone, event: enter`) still use
HA's own zone geometry on the lat/lon, and ignore the state. Three automations
use them (garage, unlock, relock). As part of the cutover they become
**state triggers on the person**:

```yaml
trigger: state
entity_id: [person.devon_swartzentruber, person.vida_wolff]
from: not_home        # explicit: unknown/unavailable → home must NOT unlock
to: home
```

`from: not_home` matters. A person coming back from `unknown` (pause, stale,
Casa restart) must not count as an "arrival" that unlocks the doors or opens
the garage. The garage automation moves from `device_tracker.devons_iphone` to
`person.devon_swartzentruber` with the same `from: not_home`. These HA edits go
through the manager and Devon, with the `ha-config` skill. They're listed in §9
and not done here.

### 4.3 Pause, stale, offline: what HA sees

| Situation | Casa publishes | tracker | person (Casa tracker as its only tracker) |
|---|---|---|---|
| Normal | state + attributes on each stored fix and on every place change | `home` / place / `not_home` | same |
| **Paused** (Casa sharing toggle) | `casa/person/<k>/availability = offline` at once; **no** state/attributes while paused | `unavailable` | **`unknown`**, no lat/lon |
| **Stale**: no fix *and* no heartbeat for `CASA_HA_STALE_SEC` | availability `offline`, reason logged and shown on Casa's People page | `unavailable` | `unknown` |
| Resume / fresh fix after stale | availability `online`, then the new fix (never the old one) | new state | new state |
| **Casa process down** / CT117 down / network cut | broker fires LWT `casa/status = offline` (keep-alive 30 s → ~45 s) | `unavailable` | `unknown` |
| **HA restarts** | Casa sees `homeassistant/status = online` (birth) and republishes discovery, availability and the *current* fix if fresh and not paused | `unknown` until then (state not retained) | `unknown`, then current |
| Broker down | Casa's publish fails. Casa shows "HA presence: broker unreachable" on its status/People page (fail visibly); HA's MQTT entities go unavailable on their own | `unavailable` | `unknown` |

How the automations handle `unknown`:

- `lights_off` / `locks_lock_when_empty`: trigger on `to: not_home` and need
  **both** `not_home`. A paused or unknown person never counts as away, so the
  house won't lock itself or turn off the lights while someone's status is
  unknown. That's the conservative direction. **Devon should confirm it**
  (question Q3): the other possible reading is "paused counts as away".
- Arrival automations (after §4.2): `from: not_home` → never fire from unknown.
- Wax melt / Christmas tree: `to: home` with no `from` → would turn on when
  `unknown → home`. Harmless (quiet hours still apply), but add `from: not_home`
  for consistency.

Staleness has to be measured on **last contact** (any ingest batch or
envelope from the phone, which the collector already sends with `device`
diagnostics), not on the last *movement*. Otherwise a phone parked overnight at
home would go `unknown` every night. Proposed default `CASA_HA_STALE_SEC =
3600`. It has to be longer than the collector's quietest normal gap. Measure
that from `location_points` plus the envelope log before choosing (task T2).

**Pause only works if no other tracker can still report.** HA's person picks
from all its trackers. While `device_tracker.devons_iphone` (companion app) is
still on the person, pausing Casa just makes the person fall back to the
companion app, and HA still has the live position. So the end state (§6 step 5)
is: Casa tracker is the **only** tracker on each person, and companion-app
location reporting is **turned off on the phone** (Companion App → Settings →
Location: off). That keeps notifications working. That's a choice Devon makes
on each phone (Q1).

### 4.4 Rate and load

- Publish on every **stored** point (existing throttle) and **always** on a
  place change (stored or not).
- Coalesce bursts: at most one publish per person per 5 s. The latest wins.
- QoS 1 for availability, QoS 0 for state/attributes (the next fix supersedes).
- Expected: ~230 state rows/day/person in HA's recorder. Fine.

### 4.5 Auth and configuration (CT117 `.env` only)

```
CASA_HA_PRESENCE=off|shadow|live      # off = today; shadow = publish but nobody uses it
CASA_HA_MQTT_URL=mqtt://192.168.12.180:1883
CASA_HA_MQTT_USER=casa
CASA_HA_MQTT_PASSWORD=…               # Devon creates; never committed, never printed
CASA_HA_STALE_SEC=3600
CASA_HA_PRESENCE_PEOPLE=devon         # who is published; vida added at her onboarding
```

The existing `CASA_HA_TOKEN` is not needed for this path. `device_tracker.see`
and `CASA_LOCATION_PUSH_HA` get deleted along with `pushToHa()`, so there is
only one write path.

---

## 5. Zone mapping: one source of place definitions

Today's state: HA `zone.home` 100 m vs Casa `home` 150 m (+50 m exit margin);
four Casa places don't exist in HA.

**Recommendation: Casa owns place definitions. HA zones become a display copy.**

1. With §4.2, HA's person **state** comes from Casa's resolver, so the HA
   geometry no longer decides presence. After the zone→state trigger change no
   automation reads HA zone geometry at all.
2. Keep `zone.home` matching Casa's Home so the HA map and `zone.home`'s person
   count look right. Devon sets HA's home radius to 150 m once (Settings →
   System → General, or Casa does it later through `config/core/update`, which
   needs an admin token, so not by default). Casa then checks for **drift** on
   every start/state update. If `zone.home` and Casa's Home differ by more than
   10 m in centre or radius, Casa shows that visibly on the People page and in
   its health output. It never silently "fixes" it.
3. Optional, later (T10): Casa mirrors its other places into HA as storage
   zones (`zone/create|update|delete` over websocket, ids `casa_<place>`,
   `passive: true` so they never affect state). Purely for the HA map. Skip it
   unless Devon wants Casa places on HA's map.
4. Remove the old reverse flow: `seedPlaces()` stays as a one-time cold-start
   import, but the `ha_zone` lock on deleting/editing Home stops meaning "HA
   owns it". Casa owns it, and drift is reported.
5. Published state names: `home` for Casa's Home place, and the Casa place name
   for other places (e.g. `Work`). HA shows any non-zone string as-is. Note:
   automations compare only `home`/`not_home`, so a place name counts as
   "not `not_home`" for `lights_off`/`locks_lock` (someone at Work is not
   `not_home`!). **So publish `not_home` for every non-Home place**, and carry
   the place in the `casa_place` attribute. This is the safe choice. (Q4 lets
   Devon opt into named states later, which would need the automations rewritten
   as `not home`.)

---

## 6. Cut-over plan (safe, reversible)

| Step | What | Who | Rollback |
|---|---|---|---|
| 0 | Devon creates the MQTT login (§8). Manager deploys Casa with `CASA_HA_PRESENCE=shadow`, `PEOPLE=devon` | Devon, then manager | set `off` |
| 1 | **Shadow, ≥ 3 days.** `device_tracker.casa_devon` exists in HA but is **not** on any person. A small Casa job (or HA history query) compares `device_tracker.casa_devon` with `device_tracker.devons_iphone`/`person.devon_swartzentruber`: home/not_home agreement, transition times (Casa should be earlier on arrival), count of `unknown` periods and their causes. Report a daily diff in Casa's Lab/People page | worker builds, manager reviews | n/a |
| 2 | HA automation edits (zone triggers → person state triggers with `from: not_home`; garage → person). Done **before** any person change, and harmless with today's trackers | manager via `ha-config`, Devon OK | restore `automations.yaml.bak-<date>` |
| 3 | Remove the dead nmap tracker `device_tracker.nmap_tracker_ea_04_ac_90_b0_60` from `person.devon_swartzentruber` | manager (person/update over websocket) | re-add |
| 4 | **Add** `device_tracker.casa_devon` to the person **in front of** the companion tracker. Flip `CASA_HA_PRESENCE=live`. For a few more days both GPS trackers feed the person and HA picks the most recently updated. Watch for flapping | manager | remove it from the person |
| 5 | Remove `device_tracker.devons_iphone` from the person. Devon turns off companion-app location (optional, but pause doesn't really work without it, §4.3). Casa's `people.yaml` for Devon keeps reading `casa:ios` directly | manager + Devon | re-add the companion tracker to the person (one websocket call), turn its location back on |
| 6 | Delete `pushToHa()`/`CASA_LOCATION_PUSH_HA` | worker | git revert |

**Rollback at any point**: `person/update` back to
`["device_tracker.devons_iphone"]` (save the exact current list first).
Write the one-liner down in `docs/manager/` when step 4 lands. Casa's tracker
can stay published. It does nothing unless a person uses it.

Exit criteria for step 4→5: ≥ 3 consecutive days with no home/not_home
disagreement longer than 5 min that Casa can't explain by its hysteresis or
earlier arrival, no unexpected `unknown`, and arrival automations firing once
per real arrival.

---

## 7. Vida onboarding

Vida already has `person.vida_wolff` (linked to her HA user) and
`device_tracker.vidas_phone`. Casa reads her through HA today.

1. **Devon**: create Vida's Pocket ID account (open item) and map it to her Casa
   user (`users.yaml`/`policy.yaml` on CT117; backups dated 2026-12-03 suggest
   this is in progress).
2. Manager: set `collector: casa` for `vida` in `config/people.yaml` on CT117,
   and put her Casa source first. `device_tracker.vidas_phone` stays as a second
   tracker in Casa's list during the transition.
3. **Vida**: install CasaHub (TestFlight / App Store), sign in, enable the
   collector, grant **Always** + Precise location (her own step on her own phone).
4. Confirm `casa:ios` points arrive for `vida` (People page / `location_points`).
5. Add `vida` to `CASA_HA_PRESENCE_PEOPLE` → `device_tracker.casa_vida` appears
   (shadow). Run cut-over steps 1, 4 and 5 for her. Step 2 already covers her
   automations.
6. Her companion app stays for `notify.mobile_app_vidas_phone`. Her choice
   whether to turn its location off (pause depends on it, §4.3).
7. Her pause toggle is hers alone. Per-person data stays separate: her topics,
   availability, and stale timer are independent of Devon's.

---

## 8. What Devon must do (credentials and decisions — not done by any agent)

1. **Create an MQTT login for Casa** in the Mosquitto add-on (Settings →
   Add-ons → Mosquitto → Configuration → `logins`: user `casa` with a new
   password), or create a dedicated HA user (Mosquitto accepts HA users).
   Put it into `/opt/casa/.env` on CT117 as `CASA_HA_MQTT_USER` /
   `CASA_HA_MQTT_PASSWORD`, or give it to the manager to put there. No HA
   long-lived token is needed.
2. Set HA's home radius to match Casa (150 m), or tell us which value is
   correct (Q2).
3. Approve the HA automation edits in §4.2 (garage + door locks act on them).
4. Per phone: turn off companion-app location once cut over (Q1).
5. Vida's Pocket ID account (already on the open-items list).

### Questions for Devon

- **Q1 — Pause strength.** For pause to really stop HA from knowing where you
  are, the companion app's location must be off (or its tracker removed from
  your person *and* the tracker entity disabled). OK to turn companion location
  off once Casa has run cleanly for a few days? Notifications keep working.
- **Q2 — Home radius.** HA says 100 m, Casa 150 m (+50 m exit margin). Which is
  right? The plan makes Casa's value the only one.
- **Q3 — Paused/unknown and the "house empty" automations.** Proposed: a paused
  or unknown person does **not** count as away, so the doors don't auto-lock and
  lights don't turn off until both people are positively `not_home`. Or should
  paused count as away?
- **Q4 — State names.** Proposed: HA only ever sees `home` / `not_home` (place
  name in an attribute). Do you want HA to show `Work`/`YMCA` etc. as the state
  instead? That would need the empty-house automations rewritten.
- **Q5 — Stale threshold.** Proposed 60 min without any contact from the phone
  → `unknown`. Shorter is more honest, but more likely to blank you overnight if
  iOS stops waking the app.
- **Q6 — MQTT vs custom integration.** MQTT (no HA code, broker already there)
  is recommended. Any objection to Casa holding an MQTT login?

---

## 9. Implementation tasks and effort

| # | Task | Area | Effort |
|---|---|---|---|
| T1 | `src/ha-presence.ts`: MQTT client (`mqtt` npm), LWT, discovery, per-person availability/state/attributes, HA birth re-publish, coalescing, `off/shadow/live` modes, status surfaced on People/health. Unit tests with an in-process broker (`aedes`) covering pause, stale, LWT, HA restart, no-republish-of-stale | Casa | 1.5–2 d |
| T2 | Measure the collector's real quiet gaps (last-contact, not last-move) to set `CASA_HA_STALE_SEC`. Make sure `last contact` is tracked per person (envelope timestamps already exist in memory; persist the last one or rebuild it from the latest point on boot) | Casa | 0.5 d |
| T3 | Wire the **pause** feature (being built separately) to `HaPresencePublisher.pause(key)/resume(key)`. Contract: pause → availability offline at once, and no fix published while paused, even a queued one | Casa | 0.25 d (after pause lands) |
| T4 | Remove `pushToHa()` / `device_tracker.see` / `CASA_LOCATION_PUSH_HA` (only one write path) | Casa | 0.25 d |
| T5 | Zone drift check: compare Casa Home with `zone.home` (centre and radius), report visibly; stop treating `ha_zone` as HA-owned | Casa | 0.5 d |
| T6 | Shadow comparison report (casa_devon vs companion/person: agreement, transition lead, unknown periods), daily on the People or Lab page | Casa | 1 d |
| T7 | HA automation edits §4.2 (3 zone triggers → person state with `from: not_home`; garage → person; `from: not_home` on wax melt/tree). Back up first, config API, verify traces | HA (manager) | 0.5 d |
| T8 | Person changes (remove nmap tracker; add casa tracker; later remove companion) with recorded rollback commands | HA (manager) | 0.25 d + observation days |
| T9 | Vida onboarding §7 | Casa/HA + Devon/Vida | 0.5 d of agent time |
| T10 | (Optional) mirror Casa places as passive HA storage zones for the HA map | Casa | 0.5 d |
| T11 | Docs: runbook in `docs/manager/` (topics, modes, rollback one-liners, how to read the status) | docs | 0.25 d |

Total agent work ≈ 5–6 days, plus ≥ 3 days shadow and ≥ 3 days parallel
observation per person.

---

## 10. Risks

- **Physical security acts on Casa now.** A Casa bug that publishes a wrong
  `home` can unlock the doors and open the garage. Mitigations are in the
  design: `from: not_home` on arrival triggers, Casa's hysteresis/dwell, shadow
  then parallel phases, and never republishing an old fix.
- **iOS background limits.** If iOS stops waking CasaHub, Devon goes `unknown`
  rather than wrong. That's the intended direction, and it shows up in Casa.
- **Broker as a new dependency.** Mosquitto is already used by 39 HA entities,
  so it's not new to the house. Its failure shows as `unavailable`.
- **Two trackers during step 4** can flap if their clocks/latencies differ. HA
  picks the most recently *updated* GPS tracker. Watch it in the shadow report.
  Keep step 4 short.

---

## 11. Implementation (2026-12-03, branch `casa/1a03c930-pause-sharing-ha-mqtt-pu`)

Built: T1 (publisher), T3 (pause wiring), part of T5 (drift report + one-time
align), and Pause sharing itself. Devon's decisions applied: MQTT; HA's 100 m
is the single home radius; paused/stale/unknown → `unavailable`, never a
made-up `home`/`not_home`; HA sees only `home`/`not_home` (place in the `place`
attribute); stale = 60 min of no contact.

- **Env** (differs from §4.5): `CASA_HA_MQTT=on|off` (default off; there is no
  shadow/live switch — "shadow" is simply "on, with the tracker not yet on any
  person"), `CASA_HA_MQTT_URL`, `_USER`, `_PASSWORD`, `CASA_HA_STALE_SEC`
  (3600), optional `CASA_HA_MQTT_PEOPLE` (default: `ha_person` set AND
  `collector: casa` → Devon today).
- **Topics** exactly as §4.1. Discovery uses `default_entity_id:
  device_tracker.casa_<key>` (full entity id, per the HA MQTT device_tracker
  docs) and `unique_id: casa_<key>_location`. Explicit state on `state_topic`
  overrides HA's zone maths from the attributes (documented HA behaviour).
- **Pause** (`location_pauses` table in casa.db): `POST /api/v1/people/:key/pause
  {"for":"1h"|"morning"|"resume"}`, `DELETE` to resume; yourself or admin;
  audited; expiry audited as `people.pause_expired`. `People.ingest()` refuses
  any fix while paused or taken during a pause (reason `paused`, routine — not
  an amber fault). `People.isPaused(key)` is the hook other modules use.
- **Resume** never republishes the pre-pause fix: HA stays unavailable until a
  fix taken after the resume (the first such fix bypasses the throttle).
- **Health**: `/api/v1/health` → `ha_presence` (connected, last publish, last
  error, paused, per-person reason) and `people.home_drift`. The Map fault bar
  shows a broken MQTT link or Home/zone.home drift.
- **Not done** (still Devon/manager steps): MQTT login in `/opt/casa/.env`;
  adding `device_tracker.casa_devon` to the person; HA automation edits (§4.2);
  companion-app location off; deleting `pushToHa()` (T4).

## 12. Cutover fixes (2026-12-04): independence, restarts, held at a place

Three defects the HA manager found in HA before the cutover, plus the
"icons go grey at home" report. Code: `src/ha-mqtt.ts` (rules 6–8 and
"Restarts" in its header), `src/people.ts` (`HELD_MAX_MS`, `presence(key,
source)`, `exitedSince`), `src/server.ts` (client id, shutdown deadline).

### 12.1 Only `casa:ios` is published

`device_tracker.casa_devon` carried `source: ha:device_tracker.devons_iphone`:
`presence()` returned the newest stored fix of ANY source, and `ingest()`
counted an HA fix as "contact" (that is how it came back at 23:01:15Z with a
1.5-hour-old HA fix). Now the publisher asks for the newest `casa:ios` fix
only, and contact is noted only for `casa:*` fixes and collector POSTs. No
fresh casa:ios fix → `unavailable`, never HA's fix. The open visit is used for
home/place only if the casa:ios fix was taken inside it (a visit opened after
it was opened by HA); otherwise the fix's own resolved place.
The Casa map is unchanged: it still draws the newest fix of any source.

### 12.2 The ~11 s `unavailable` blips: root cause

Not MQTT instability. Mosquitto's log (14:45–18:18 local) shows the casa
client's only disconnects at the exact second of a casa-api container SIGTERM
(dockerd `stopping restart-manager` on CT117 at 22:44:34, 23:19:19, 23:41:35,
00:09:43Z — deploys and force-recreates), each followed 10 s later by
`Container failed to exit within 10s of signal 15 - using the force` and a new
connection under a new random client id at +11 s. 22:12:10Z was the first
enable (entity created). Zero keepalive timeouts, zero `already connected`
take-overs, the Will never fired: Casa's own graceful stop published
`casa/status offline`.

Fix: MQTT 5 with a Will Delay (`WILL_DELAY_SEC` 60), `clean: false`, session
expiry 3600 s, and a client id that is stable per install (minted once into
`<data>/ha-mqtt-client-id`, override `CASA_HA_MQTT_CLIENT_ID`). Shutdown drops
the socket without DISCONNECT and publishes nothing; the restarted process
resumes the session with the same id, which cancels the pending Will. Proven
against Mosquitto 2.0.21 (the opt-in test in `test/ha-mqtt.test.mjs`, run with
`CASA_TEST_MOSQUITTO=<binary>`): a restart inside the delay never shows
`offline`; a different client id, or a graceful DISCONNECT, does. Shutdown
also has a 4 s hard deadline so a deploy is no longer a 10 s SIGKILL.

**Honest limit:** HA has no delay on availability topics. A Casa outage longer
than 60 s reads `unavailable` (as it should: Casa is down), and coming back
from that is a state change, so HA bumps `last_updated` once.

### 12.3 No needless republish

HA bumps `last_updated` only when state or attributes change, and `person.*`
follows the GPS tracker with the newest `last_updated`. Attributes are a pure
function of the fix (no publish-time field). A reconnect of our own client
re-asserts `casa/status online` first, then per-person availability, and
resends state only if it differs from what was last sent. Discovery (retained)
goes once per process and on HA's birth. HA's birth still republishes
everything, because HA lost the non-retained state.

### 12.4 Held at a saved place

A phone at rest sends nothing, so "no fix for 45 min" greyed Devon's icon at
home and "no contact for 60 min" made his tracker `unavailable`. Devon's real
data (casa:ios points + collector events, 7 days to 2026-12-04): inside a place,
722 gaps between reports, 20 over 45 min, longest 9.6 h, 7.0 h, 6.9 h and 6.2 h
(nights at home) and 3.6 h (work). Outside a place: 946 gaps, 1 over 45 min.

Rule: open visit at a named place (not a gap row), and no collector `edge`
`exit`/`departure_exit` for that place since the last fix → **held**: the
map's `stale` and HA's availability run on `HELD_MAX_MS` = 12 h
(`CASA_HA_HELD_SEC`) instead of 45/60 min. Past 12 h → stale / unavailable
("phone hasn't reported"); the browser's 24 h `SILENT_MS` bar stays the next
fuse. Outside a place, nothing changed. The browser needed no change:
`isRecent` already reads the server's `stale`. Person rows carry `held`.

### 12.5 Periodic "ask" at a place, and wifi: assessed, not built

- **Server-initiated ask.** The map's Ask is HA's companion-app
  `request_location_update`. It produces an `ha:*` fix, which by 12.1 can never
  feed the Casa tracker or its contact. CasaHub has no remote-notification
  handler (`didReceiveRemoteNotification` appears nowhere in `ios/`). A
  periodic ask therefore needs a native change: the `remote-notification`
  background mode, a handler that calls `CLLocationManager.requestLocation()`
  and POSTs the fix with `trigger: 'push'`, and `push.ts` sending
  `apns-push-type: background`, `content-available: 1`, priority 5. iOS
  throttles background pushes (a few per hour at best) and drops them after a
  force-quit. Held-at-place (12.4) removes the need for it in the cases seen in
  the data.
- **Wifi.** On the phone, `NEHotspotNetwork.fetchCurrent` needs the
  Access WiFi Information entitlement plus location permission, and gives
  only a read while the app is already awake: iOS cannot wake an app on
  joining a network. Server side (router/AdGuard/HA LAN presence) depends on
  the phone's MAC, which iOS rotates per network unless "Private Wi-Fi
  Address" is off (or "Fixed") for the home network; with it fixed, LAN
  presence is a usable second opinion. Recommendation: worth adding only as
  corroboration for "still home" while held (e.g. extend the 12 h hold, or
  show it on the map), never as the sole proof of `home`. Phones sleep off
  wifi, and a car hotspot is not home.
