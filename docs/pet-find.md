# Map: low battery, Miley's fence, Find Miley, time together

Server-side pieces from `docs/map-review.md` items A10, A12, B4, B5, B7.

## Environment (only on the box, `/opt/casa/.env`)

| Variable | Meaning | Real value (VM101, read-only check 2026-12-04) |
|---|---|---|
| `CASA_TRACTIVE_LIVE_ENTITY` | HA switch that turns on Tractive live tracking | `switch.tracker_myxphexp_live_tracking` |
| `CASA_TRACTIVE_BUZZER_ENTITY` | HA switch for the collar buzzer | `switch.tracker_myxphexp_buzzer` |
| `CASA_TRACTIVE_LED_ENTITY` | HA switch for the collar LED | `switch.tracker_myxphexp_led` |
| `CASA_TRACTIVE_PET` | person key of the collar (default `miley`) | `miley` |

Unset = the feature reports "Find Miley is not set up on this server (CASA_TRACTIVE_LIVE_ENTITY is not set)" on the card and the API answers 503 `Not configured: …`. A missing buzzer or LED variable only hides that button. Entities must be `switch.*` (nothing else is ever called). Add the names to `.env.example` when convenient.

All three switches belong to the HA `tractive` integration (device `tracker_myxphexp`, unique ids `<tracker>_live_tracking`, `_buzzer`, `_led`).

## A10 low battery (`low_batt`)

Opt-in per viewer per person (`PUT /api/v1/smart-alerts {person, kind:"low_batt", on, opt:"10"|"15"|"20"}`, default 15). Phone or collar. Fires on a **fresh** fix (45 min fuse) whose battery is at or under the threshold and not charging/full. Wording: "Vida's phone is at 15%, not charging 🪫" (if the phone reports no charging state the text omits "not charging"; the collar says "Miley's collar is at 9%"). Once per discharge cycle (a cycle ends on a fresh charging/full or ≥30% reading, only after a low one was seen). **Quiet hours defer** it: nothing is marked, so it is told after quiet hours if still true on a fresh, non-charging reading. Paused = nothing.

## B5 Miley fence (`pet_left`, `pet_alone_out`, push `pet_unsure`)

Switches on the collar's person (`kind: "pet_left"`, `"pet_alone_out"`), own switch only.
- **left Home**: collar's newest fix clearly outside Home (fix error counted), a fix inside Home earlier (≤ 45 min before), two outside fixes ≥ 1 min apart, within 20 min of the departure.
- **left Home without Devon or Vida**: same departure, every phone fresh, not paused, accurate and farther than 75 m (plus both fixes' error); held 3 min before it is said; once per departure. Any phone within 75 m = "with her", no alert.
- **Fail closed, and say so**: a collar last seen outside that goes stale (>45 min), or a paused/rough phone while nobody fresh is near her, sends "Can't tell where Miley is: collar last seen 1 h 25 min ago 📡" (once per episode, under the without-anybody switch). Collar stale and last seen inside Home: silence. A silent (stale) PHONE is never pushed (Devon, 2027-01-01): if that is all that stands in the way, nothing is sent; the reason stays in the fence verdict.
- `fenceOf()` in `src/smart-pet.ts` is the pure verdict; `cantTell()` gives the sentence a UI can show.

## B4 Find Miley (`src/pet-find.ts`)

`GET /api/v1/pets/miley/find` status; `POST` `{thing:"live"|"buzzer"|"led", on:bool, minutes?}`. Live default 5 min, max 10; buzzer 1 min (max 2); LED 10 min. Each switch-on arms an off timer in sqlite (survives restart); a refused switch-off stays on the status as `off_error` and is retried every 10 s. Failures come back as `{error:"Couldn't start live mode: Home Assistant answered 400: …"}`. While live is on, `People.boost` stores every fix (2 s / 3 m instead of 60 s / 25 m), the status carries `points`, and the card (`web/assets/pet-find.js`) polls every 3 s and draws the trail.

### Verifying live (do NOT do this during development)
1. Set the three env vars, `deploy.sh`.
2. As admin: `curl -H … /api/v1/pets/miley/find` shows `configured:true`, `live.entity:"off"`.
3. Tap "Find Miley now": expect the HA switch to read `on` within seconds (`live.entity:"on"`), new points every few seconds, and after 5 min the switch back to `off`. Check the Tractive app agrees.
4. Test a refusal: stop the HA Tractive integration, tap again: card must say "Couldn't start live mode: …".
5. Buzzer: expect the collar to beep and `switch…_buzzer` to turn itself off (or casa to after a minute).

## B7 together / apart

`GET /api/v1/fun/recap` gains `together: {together_h, home_h, out_h, evenings_out, known_h, line}` ("3 evenings out together, 41 h together at home") when exactly two people are in the recap (paused-now and hide-stats people are not). Derived on read at 5-minute steps; paused time of either person is excluded; unknown positions are never counted as together (a silent phone is believed 12 h at a saved place, 15 min elsewhere). `GET /api/v1/people` gains `couple: {keys, distance_m, lat, lon, since_ms}` or null: exactly two people (not the collar), both fresh, accurate, unpaused and within 100 m. The map may draw one marker at `lat/lon` (UI not wired yet).

## A12 shared recap wording

`recapPush()` in `src/fun-text.ts` now says "Together this week: 263 miles, 3 evenings out together, …" and names no winner. The recap card still carries superlatives data for the (separately redesigned) UI.

## Silent collar (2026-12-05)

Incident: Miley's Tractive collar stopped reporting 2026-12-03 ~14:47 (battery sensor frozen at 44%) but HA's `device_tracker` entity keeps being rewritten every ~30 min with the SAME position and a new `last_updated`. Casa stored each as a fix, so the 45-minute stale rule never fired and she read "Home" on 12-04.

Rules now (constants in `src/people.ts`: `COLLAR_POSITION_OLD_MS` 2 h, `COLLAR_SILENT_MS` 12 h, `COLLAR_HEARTBEAT_SLACK_MS` 2 min):
- **A collar's fix is only as new as its device's report.** `People.reportMs()` = newest `last_reported`/`last_updated` of the person's `battery`, `charging` and optional `status` sensors (people.yaml; add `status: sensor.tracker_<id>_status` for the collar). `live()` caps `last_ms` to it and exposes `report_ms` and `silent`. A phone, or a collar with none of those sensors configured, is judged as before.
- **Heartbeats are not stored.** A tracker update with coordinates identical to the last stored fix and no sensor report within 2 min of it is dropped (it teaches nothing). A real report moves the sensors too and is stored.
- **> 2 h** without a device report: `stale`, never "held" at Home; the map says "Miley's collar hasn't reported since Thu 2:47 PM" (not Home). **> 12 h**: `silent`, `state: "unknown"`.
- **Watchdog** (`silentSince()`, SmartAlerts): silent ≥ 12 h, even last seen at Home, sends once "Can't tell where Miley is: the collar hasn't reported since Thu 2:47 PM 📡" under the Miley "without anybody" switch (`pet_alone_out`). Episode = the last real report, so it re-arms when she reports and goes quiet again. Low battery for a collar uses the same 12 h window (an idle collar reports every 8-12 h), once per discharge cycle, threshold set per viewer (10/15/20%).
- **Card**: `GET /api/v1/pets/miley/find` gains `collar: {state: ok|old|silent|unknown, report_ms, battery, charging}`; the Find Miley card shows "Battery 44% · last update Thu 2:47 PM" and, when quiet, the plain-words line.
- Assumption to verify live: the Tractive battery sensor's `last_reported` moves on each real hardware report (it did not move after 12-03 14:45).

## Power-saving zone at Home (not a fault)

At Home, Tractive puts the collar in its power-saving zone (HA `binary_sensor.tracker_<id>_power_saving` = on). HA then marks the live-tracking/buzzer/LED switches `unavailable` by design, and the battery sensor can sit unchanged at 100%. Optional people.yaml key on the collar: `power_saving: binary_sensor.tracker_<id>_power_saving` (not a report-time sensor, it never makes a collar look fresh).

- `People.live()` gains `power_saving`: true only when that sensor is `on` AND the tracker's HA state is `home`. Then the 2 h "hasn't reported" rule is waived (`stale` waits for the 12 h `COLLAR_SILENT_MS`); the 12 h silent rule and watchdog are unchanged. Sensor off/missing, or tracker not home: ordinary stale rules. The heartbeat rule (tracker rewrites never count as a report) is untouched.
- Find card: unavailable switches while `power_saving` say "Miley is at Home and her collar is saving power, so live mode and the buzzer aren't available until she leaves Home" (buttons greyed, same line on the card); otherwise "the collar is unavailable in Home Assistant". Map hero: "At Home, collar saving power".
- `collar.power_saving` is on the find status. Set the key in `/opt/casa/config/people.yaml` for Miley (not in git).
